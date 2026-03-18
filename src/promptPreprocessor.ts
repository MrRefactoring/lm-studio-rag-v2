import {
  type Chat,
  type ChatMessage,
  type EmbeddingDynamicHandle,
  type FileHandle,
  type LLMDynamicHandle,
  type PredictionProcessStatusController,
  type PromptPreprocessorController,
  type RetrievalOpts,
  type RetrievalResultEntry,
} from "@lmstudio/sdk";
import os from "node:os";
import path from "node:path";
import { configSchematics } from "./config";
import { ConfluenceService, type ProgressReporter } from "./services/confluenceService";
import { SyncManager } from "./services/syncManager";

type DocumentContextInjectionStrategy = "none" | "inject-full-content" | "retrieval";

type ConfluenceRuntimeConfig = {
  email: string;
  apiToken: string;
  baseUrl: string;
  spaceName: string;
  syncIntervalMinutes: number;
};

let currentService: ConfluenceService | null = null;
let currentSyncManager: SyncManager | null = null;
let runtimeConfigKey = "";
let cachedSpaceName = "";
const cachedFileHandles = new Map<string, FileHandle>();

export function resetFileCache() {
  cachedFileHandles.clear();
}

export function getEmbeddingsDatabasePath(spaceName: string) {
  return path.join(os.homedir(), ".confluence-rag", spaceName, ".embeddings.db");
}

export function buildRetrievalOptions(input: {
  retrievalLimit: number;
  chunkSize: number;
  chunkOverlap: number;
  databasePath: string;
  embeddingModel: EmbeddingDynamicHandle;
  signal: AbortSignal | undefined;
  onFileProcessList?: RetrievalOpts["onFileProcessList"];
  onFileProcessingStart?: RetrievalOpts["onFileProcessingStart"];
  onFileProcessingEnd?: RetrievalOpts["onFileProcessingEnd"];
  onFileProcessingStepProgress?: RetrievalOpts["onFileProcessingStepProgress"];
}): RetrievalOpts {
  return {
    embeddingModel: input.embeddingModel,
    limit: input.retrievalLimit,
    signal: input.signal,
    databasePath: input.databasePath,
    chunkingMethod: {
      type: "recursive-v1",
      chunkSize: input.chunkSize,
      chunkOverlap: input.chunkOverlap,
    },
    onFileProcessList: input.onFileProcessList,
    onFileProcessingStart: input.onFileProcessingStart,
    onFileProcessingEnd: input.onFileProcessingEnd,
    onFileProcessingStepProgress: input.onFileProcessingStepProgress,
  };
}

export function formatCitationsText(entries: Array<Pick<RetrievalResultEntry, "content" | "source">>) {
  return entries
    .map((entry, index) => `Citation ${index + 1} [Source: ${entry.source.name}]: "${entry.content}"`)
    .join("\n\n");
}

export function formatRetrievalInjectionPrompt(
  userQuery: string,
  filteredEntries: Array<Pick<RetrievalResultEntry, "content" | "source">>,
): string {
  if (filteredEntries.length === 0) {
    return `Important: No citations were found in the user files for the user query.\n\nUser Query:\n\n${userQuery}`;
  }
  return [
    "The following citations were found in the files provided by the user:",
    "",
    formatCitationsText(filteredEntries),
    "",
    "Use the citations above to respond to the user query only if they are relevant.",
    "",
    `User Query:\n\n${userQuery}`,
  ].join("\n");
}

function toRuntimeConfig(ctl: PromptPreprocessorController): ConfluenceRuntimeConfig {
  const pluginConfig = ctl.getPluginConfig(configSchematics);
  return {
    email: String(pluginConfig.get("email") ?? "").trim(),
    apiToken: String(pluginConfig.get("password") ?? "").trim(),
    baseUrl: String(pluginConfig.get("confluenceBaseUrl") ?? "").trim(),
    spaceName: String(pluginConfig.get("spaceName") ?? "").trim(),
    syncIntervalMinutes: Number(pluginConfig.get("syncIntervalMinutes") ?? 5),
  };
}

function getRuntimeConfigKey(config: ConfluenceRuntimeConfig) {
  return `${config.email}|${config.apiToken}|${config.baseUrl}|${config.spaceName}|${config.syncIntervalMinutes}`;
}

function createCtlProgressReporter(ctl: PromptPreprocessorController): ProgressReporter {
  const status = ctl.createStatus({ status: "loading", text: "Confluence sync starting..." });
  return {
    onStatus: text => {
      status.setState({ status: "loading", text });
      console.log(`[confluence-rag] ${text}`);
    },
    onProgress: (current, total, phase) => {
      status.setState({
        status: "loading",
        text: `${phase}: ${current}/${total}`,
      });
      console.log(`[confluence-rag] ${phase}: ${current}/${total}`);
    },
  };
}

async function ensureConfluenceRuntime(ctl: PromptPreprocessorController) {
  const runtimeConfig = toRuntimeConfig(ctl);
  if (!runtimeConfig.email || !runtimeConfig.apiToken || !runtimeConfig.baseUrl || !runtimeConfig.spaceName) {
    return runtimeConfig;
  }
  const key = getRuntimeConfigKey(runtimeConfig);
  if (runtimeConfigKey === key && currentService && currentSyncManager) {
    return runtimeConfig;
  }
  currentSyncManager?.stop();
  runtimeConfigKey = key;
  cachedSpaceName = runtimeConfig.spaceName;
  resetFileCache();
  const pluginConfig = ctl.getPluginConfig(configSchematics);
  const cacheDir = String(pluginConfig.get("cacheDirectory") ?? "").trim();
  const outputRoot =
    cacheDir.length > 0 ? path.resolve(cacheDir) : path.join(os.homedir(), ".confluence-rag");
  currentService = new ConfluenceService({
    email: runtimeConfig.email,
    apiToken: runtimeConfig.apiToken,
    baseUrl: runtimeConfig.baseUrl,
    outputRoot,
  });
  currentSyncManager = new SyncManager({
    service: currentService,
    spaceName: runtimeConfig.spaceName,
    outputRoot,
    onInvalidateCache: resetFileCache,
  });
  await currentSyncManager.start(runtimeConfig.syncIntervalMinutes, createCtlProgressReporter(ctl));
  return runtimeConfig;
}

async function attachConfluenceFiles(ctl: PromptPreprocessorController, userMessage: ChatMessage, spaceName: string) {
  if (!currentService) {
    return;
  }
  if (cachedSpaceName !== spaceName) {
    cachedSpaceName = spaceName;
    resetFileCache();
  }
  if (cachedFileHandles.size === 0) {
    const status = ctl.createStatus({ status: "loading", text: `Attaching files from ${spaceName}...` });
    const filePaths = await currentService.listMarkdownFiles(spaceName);
    let done = 0;
    const batchSize = 20;
    for (let index = 0; index < filePaths.length; index += batchSize) {
      const batch = filePaths.slice(index, index + batchSize);
      const prepared = await Promise.all(batch.map(filePath => ctl.client.files.prepareFile(filePath)));
      for (let itemIndex = 0; itemIndex < prepared.length; itemIndex += 1) {
        const fileHandle = prepared[itemIndex];
        const filePath = batch[itemIndex];
        cachedFileHandles.set(filePath, fileHandle);
        done += 1;
        status.setState({ status: "loading", text: `Attaching ${done}/${filePaths.length} files from ${spaceName}` });
      }
    }
    status.setState({ status: "done", text: `Attached ${cachedFileHandles.size} files from ${spaceName}` });
  }
  for (const fileHandle of cachedFileHandles.values()) {
    userMessage.appendFile(fileHandle);
  }
}

export async function preprocess(ctl: PromptPreprocessorController, userMessage: ChatMessage) {
  const runtimeConfig = await ensureConfluenceRuntime(ctl);
  if (runtimeConfig.spaceName) {
    await attachConfluenceFiles(ctl, userMessage, runtimeConfig.spaceName);
  }
  const userPrompt = userMessage.getText();
  const history = await ctl.pullHistory();
  const newFiles = userMessage.getFiles(ctl.client).filter(file => file.type !== "image");
  const files = history.getAllFiles(ctl.client).filter(file => file.type !== "image");
  if (newFiles.length > 0) {
    const strategy = await chooseContextInjectionStrategy(ctl, userPrompt, newFiles);
    if (strategy === "inject-full-content") {
      return prepareDocumentContextInjection(ctl, userMessage);
    }
    if (strategy === "retrieval") {
      return prepareRetrievalResultsContextInjection(ctl, userPrompt, files, runtimeConfig.spaceName);
    }
  } else if (files.length > 0) {
    return prepareRetrievalResultsContextInjection(ctl, userPrompt, files, runtimeConfig.spaceName);
  }
  return userMessage;
}

async function prepareRetrievalResultsContextInjection(
  ctl: PromptPreprocessorController,
  originalUserPrompt: string,
  files: FileHandle[],
  spaceName: string,
): Promise<string> {
  const pluginConfig = ctl.getPluginConfig(configSchematics);
  const retrievalLimit = Number(pluginConfig.get("retrievalLimit") ?? 5);
  const retrievalAffinityThreshold = Number(pluginConfig.get("retrievalAffinityThreshold") ?? 0.5);
  const chunkSize = Number(pluginConfig.get("chunkSize") ?? 1024);
  const chunkOverlap = Number(pluginConfig.get("chunkOverlap") ?? 200);
  const modelId = String(pluginConfig.get("model") || "nomic-ai/nomic-embed-text-v1.5-GGUF");
  const statusSteps = new Map<FileHandle, PredictionProcessStatusController>();
  const retrievingStatus = ctl.createStatus({
    status: "loading",
    text: "Loading embedding model...",
  });
  const model = await ctl.client.embedding.model(modelId, { signal: ctl.abortSignal });
  retrievingStatus.setState({ status: "loading", text: "Retrieving citations..." });
  const retrievalOptions = buildRetrievalOptions({
    retrievalLimit,
    chunkSize,
    chunkOverlap,
    databasePath: getEmbeddingsDatabasePath(spaceName || "default"),
    embeddingModel: model,
    signal: ctl.abortSignal,
    onFileProcessList: filesToProcess => {
      for (const file of filesToProcess) {
        statusSteps.set(
          file,
          retrievingStatus.addSubStatus({
            status: "waiting",
            text: `Process ${file.name}`,
          }),
        );
      }
    },
    onFileProcessingStart: file => {
      statusSteps.get(file)?.setState({ status: "loading", text: `Processing ${file.name}` });
    },
    onFileProcessingEnd: file => {
      statusSteps.get(file)?.setState({ status: "done", text: `Processed ${file.name}` });
    },
    onFileProcessingStepProgress: (file, step, progressInStep) => {
      const verb = step === "loading" ? "Loading" : step === "chunking" ? "Chunking" : "Embedding";
      statusSteps.get(file)?.setState({
        status: "loading",
        text: `${verb} ${file.name} (${(progressInStep * 100).toFixed(1)}%)`,
      });
    },
  });
  const result = await ctl.client.files.retrieve(originalUserPrompt, files, retrievalOptions);
  const filtered = result.entries.filter(entry => entry.score > retrievalAffinityThreshold);
  if (filtered.length > 0) {
    retrievingStatus.setState({
      status: "done",
      text: `Retrieved ${filtered.length} citations`,
    });
    await ctl.addCitations({ ...result, entries: filtered });
    return formatRetrievalInjectionPrompt(originalUserPrompt, filtered);
  }
  retrievingStatus.setState({
    status: "canceled",
    text: "No relevant citations found",
  });
  return formatRetrievalInjectionPrompt(originalUserPrompt, []);
}

function extractHierarchyFromContent(content: string) {
  const match = content.match(/\npath:\s*"?([^\n"]+)"?/i);
  if (!match) {
    return "unknown";
  }
  return match[1].trim();
}

async function prepareDocumentContextInjection(
  ctl: PromptPreprocessorController,
  input: ChatMessage,
): Promise<ChatMessage> {
  const snippets = new Map<FileHandle, { content: string; hierarchy: string }>();
  const files = input.consumeFiles(ctl.client, file => file.type !== "image");
  for (const file of files) {
    const parsed = await ctl.client.files.parseDocument(file, { signal: ctl.abortSignal });
    snippets.set(file, { content: parsed.content, hierarchy: extractHierarchyFromContent(parsed.content) });
  }
  const pluginConfig = ctl.getPluginConfig(configSchematics);
  const headerTemplate = String(pluginConfig.get("injectFullContentHeader") || "");
  const fileTemplate = String(pluginConfig.get("injectFullContentFileTemplate") || "");
  const footerTemplate = String(pluginConfig.get("injectFullContentFooter") || "");
  let formatted = headerTemplate.replace("{filesCount}", String(snippets.size));
  for (const [fileHandle, snippet] of snippets) {
    formatted += fileTemplate
      .replace(/{fileName}/g, fileHandle.name)
      .replace(/{hierarchy}/g, snippet.hierarchy)
      .replace("{content}", snippet.content);
  }
  formatted += footerTemplate.replace("{userQuery}", input.getText());
  input.replaceText(formatted);
  return input;
}

async function measureContextWindow(ctx: Chat, model: LLMDynamicHandle) {
  const currentContextFormatted = await model.applyPromptTemplate(ctx);
  const totalTokensInContext = await model.countTokens(currentContextFormatted);
  const modelContextLength = await model.getContextLength();
  const modelRemainingContextLength = modelContextLength - totalTokensInContext;
  const contextOccupiedPercent = (totalTokensInContext / modelContextLength) * 100;
  return {
    totalTokensInContext,
    modelContextLength,
    modelRemainingContextLength,
    contextOccupiedPercent,
  };
}

async function chooseContextInjectionStrategy(
  ctl: PromptPreprocessorController,
  originalUserPrompt: string,
  files: FileHandle[],
): Promise<DocumentContextInjectionStrategy> {
  const status = ctl.createStatus({
    status: "loading",
    text: "Deciding context strategy...",
  });
  const model = await ctl.client.llm.model();
  const ctx = await ctl.pullHistory();
  const windowMetrics = await measureContextWindow(ctx, model);
  let totalFileTokenCount = 0;
  for (const file of files) {
    const loadingStatus = status.addSubStatus({
      status: "loading",
      text: `Parsing ${file.name}`,
    });
    const parsed = await ctl.client.files.parseDocument(file, {
      signal: ctl.abortSignal,
    });
    loadingStatus.remove();
    totalFileTokenCount += await model.countTokens(parsed.content);
    if (totalFileTokenCount > windowMetrics.modelRemainingContextLength) {
      break;
    }
  }
  const userPromptTokenCount = (await model.tokenize(originalUserPrompt)).length;
  const totalFilePlusPromptTokenCount = totalFileTokenCount + userPromptTokenCount;
  const contextOccupiedFraction = windowMetrics.contextOccupiedPercent / 100;
  const targetContextUsage = 0.7 * (1 - contextOccupiedFraction);
  const availableContextTokens = Math.floor(windowMetrics.modelRemainingContextLength * targetContextUsage);
  if (totalFilePlusPromptTokenCount > availableContextTokens) {
    status.setState({
      status: "done",
      text: "Chosen strategy: retrieval",
    });
    return "retrieval";
  }
  status.setState({
    status: "done",
    text: "Chosen strategy: inject-full-content",
  });
  return "inject-full-content";
}
