import {tool, type Tool, type ToolsProviderController} from "@lmstudio/sdk";
import {z} from "zod";
import {resetFileCache} from "./promptPreprocessor";

export async function toolsProvider(_ctl: ToolsProviderController): Promise<Tool[]> {
  const tools: Tool[] = [];

  const invalidateCacheTool = tool({
    name: "invalidate_confluence_cache",
    description: "Invalidate local Confluence markdown cache for the configured Confluence space.",
    parameters: {},
    implementation: async () => {
      resetFileCache();
      return "Confluence cache invalidated.";
    },
  });

  tools.push(invalidateCacheTool);

  return tools;
}

