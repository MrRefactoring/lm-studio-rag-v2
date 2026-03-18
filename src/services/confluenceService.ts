import {mkdir, readFile, readdir, rm, writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {ConfluenceClient} from "confluence.js";
import TurndownService from "turndown";

type ConfluencePage = {
    id: string;
    title: string;
    body?: {
        storage?: {
            value?: string;
        };
        view?: {
            value?: string;
        };
    };
    ancestors?: Array<{ title?: string }>;
    version?: {
        when?: string;
    };
    _links?: {
        webui?: string;
    };
};

type SearchContentResult = {
    entityType?: "content";
    content?: ConfluencePage;
};

type SearchSpaceResult = {
    entityType?: "space";
    space?: unknown;
};

type SearchUserResult = {
    entityType?: "user";
    user?: unknown;
};

type SearchResultItem = SearchContentResult | SearchSpaceResult | SearchUserResult | ConfluencePage;

type ContentSearchResponse = {
    results?: SearchResultItem[];
    size?: number;
    limit?: number;
    start?: number;
    totalSize?: number;
    next?: string;
    _links?: {
        next?: string;
    };
};

type ContentApiLike = {
    searchContentByCQL?: (...args: unknown[]) => Promise<unknown>;
    getContentById?: (id: string) => Promise<ConfluencePage | null>;
};

type ConfluenceClientLike = {
    content?: ContentApiLike;
};

export interface ProgressReporter {
    onStatus?: (text: string) => void;
    onProgress?: (current: number, total: number, phase: string) => void;
}

export interface SyncLogEntry {
    level: "error" | "warn";
    phase: string;
    pageId?: string;
    title?: string;
    message: string;
    details: Record<string, unknown>;
}

export interface ConfluenceServiceOptions {
    email: string;
    apiToken: string;
    baseUrl: string;
    authLogin?: string;
    outputRoot?: string;
    client?: unknown;
    onSyncLog?: (entry: SyncLogEntry) => void;
}

function delay(ms: number) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function toStringValue(value: unknown) {
    return typeof value === "string" ? value : "";
}

function toNumberValue(value: unknown) {
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function pageHasDownloadedBody(page: ConfluencePage) {
    const v = page.body?.storage?.value;
    return typeof v === "string" && v.trim().length > 0;
}

function serializeSyncErrorDetail(error: unknown): Record<string, unknown> {
    if (error instanceof Error) {
        const base: Record<string, unknown> = {
            name: error.name,
            message: error.message,
            stack: error.stack,
        };
        const resp = error as Error & {
            response?: { status?: number; statusText?: string; data?: unknown };
        };
        if (resp.response) {
            base.httpStatus = resp.response.status;
            base.httpStatusText = resp.response.statusText;
            try {
                base.responseData =
                    typeof resp.response.data === "object"
                        ? JSON.stringify(resp.response.data).slice(0, 8000)
                        : String(resp.response.data ?? "").slice(0, 8000);
            } catch {
                base.responseData = "[unserializable]";
            }
        }
        return base;
    }
    if (error && typeof error === "object") {
        try {
            return { raw: JSON.stringify(error).slice(0, 8000) };
        } catch {
            return { raw: String(error) };
        }
    }
    return { raw: String(error) };
}

function normalizePageBody(page: ConfluencePage): ConfluencePage {
    const storageValue = page.body?.storage?.value;
    if (typeof storageValue === "string" && storageValue.length > 0) {
        return page;
    }
    const viewValue = page.body?.view?.value;
    if (typeof viewValue !== "string" || viewValue.length === 0) {
        return page;
    }
    return {
        ...page,
        body: {
            ...page.body,
            storage: {
                value: viewValue,
            },
        },
    };
}

function mapSearchResults(response: ContentSearchResponse): ConfluencePage[] {
    if (!Array.isArray(response.results)) {
        return [];
    }
    return response.results.flatMap(result => {
        if (!result || typeof result !== "object") {
            return [];
        }
        const typedResult = result as SearchResultItem;
        if ("entityType" in typedResult) {
            if (typedResult.entityType !== "content" || !typedResult.content) {
                return [];
            }
            return [normalizePageBody(typedResult.content)];
        }
        if ("id" in typedResult && "title" in typedResult) {
            return [normalizePageBody(typedResult as ConfluencePage)];
        }
        return [];
    });
}

function sanitizeTitle(value: string) {
    const sanitized = value.replace(/[\/\\:*?"<>|]/g, "-").replace(/\s+/g, " ").trim();
    const truncated = sanitized.slice(0, 200).trim();
    return truncated.length > 0 ? truncated : "untitled";
}

function escapeFrontmatter(value: string) {
    return value.replace(/"/g, '\\"');
}

function toHierarchyTitles(page: ConfluencePage) {
    return (page.ancestors ?? [])
        .map(ancestor => toStringValue(ancestor.title))
        .filter(title => title.length > 0);
}

function normalizeForMarkdown(html: string) {
    return html
        .replace(/<script[\s\S]*?<\/script>/gi, "")
        .replace(/<style[\s\S]*?<\/style>/gi, "")
        .replace(/<ac:[^>]*>/gi, "")
        .replace(/<\/ac:[^>]*>/gi, "");
}

async function writeJson(filePath: string, value: unknown) {
    await writeFile(filePath, JSON.stringify(value, null, 2), "utf-8");
}

async function readJson<T>(filePath: string, fallbackValue: T): Promise<T> {
    try {
        const content = await readFile(filePath, "utf-8");
        return JSON.parse(content) as T;
    } catch {
        return fallbackValue;
    }
}

async function mapWithConcurrency<T, R>(values: T[], concurrency: number, worker: (value: T, index: number) => Promise<R>) {
    const results: R[] = new Array(values.length);
    let index = 0;

    async function runWorker() {
        while (index < values.length) {
            const current = index;
            index += 1;
            results[current] = await worker(values[current], current);
        }
    }

    const workers = Array.from({length: Math.min(concurrency, Math.max(values.length, 1))}, () => runWorker());
    await Promise.all(workers);
    return results;
}

export class ConfluenceService {
    private readonly client: ConfluenceClient;
    private readonly turndown: TurndownService;
    private readonly baseUrl: string;
    private readonly outputRoot: string;
    private readonly authHeader: string;
    private readonly onSyncLog: (entry: SyncLogEntry) => void;

    public constructor(options: ConfluenceServiceOptions) {
        this.baseUrl = options.baseUrl.replace(/\/$/, "");
        this.outputRoot = options.outputRoot ?? path.join(os.homedir(), ".confluence-rag");
        const authLogin = (options.authLogin ?? options.email).trim();
        const authSecret = options.apiToken.trim();
        this.authHeader =
            "Basic " + Buffer.from(`${authLogin}:${authSecret}`, "utf-8").toString("base64");

        this.client =
            (options.client as ConfluenceClient | undefined) ??
            new ConfluenceClient({
                host: this.baseUrl,
                apiPrefix: "/rest",
                authentication: {
                    basic: {
                        email: authLogin,
                        apiToken: authSecret,
                    }
                }
            });
        this.turndown = new TurndownService({
            headingStyle: "atx",
            codeBlockStyle: "fenced",
            bulletListMarker: "-",
        });
        this.turndown.remove(["script", "style"]);
        this.turndown.keep(["table", "thead", "tbody", "tr", "th", "td"]);
        this.turndown.addRule("confluenceMacro", {
            filter: node => node.nodeName.toLowerCase().startsWith("ac:"),
            replacement: (_content, node) => node.textContent ?? "",
        });
        this.onSyncLog =
            options.onSyncLog ??
            (entry => {
                console.error(
                    JSON.stringify({
                        ts: new Date().toISOString(),
                        source: "confluence-rag",
                        ...entry,
                    }),
                );
            });
    }

    private emitSyncLog(entry: SyncLogEntry) {
        this.onSyncLog(entry);
    }

    private isRateLimitError(error: unknown) {
        const msg =
            error instanceof Error
                ? error.message
                : typeof error === "string"
                  ? error
                  : "";
        if (/rate\s*limit/i.test(msg)) {
            return true;
        }
        const o = error as { response?: { status?: number }; details?: { httpStatus?: number } };
        return o?.response?.status === 429 || o?.details?.httpStatus === 429;
    }

    private isRetryableBodyFetchError(error: unknown) {
        if (this.isRateLimitError(error)) {
            return true;
        }
        const d = (error as Error & { details?: { httpStatus?: number } }).details;
        const s = d?.httpStatus;
        if (s === 500 || s === 502 || s === 503 || s === 504) {
            return true;
        }
        const msg = error instanceof Error ? error.message : String(error);
        if (/ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket|network/i.test(msg)) {
            return true;
        }
        return false;
    }

    private async withRetry<T>(operation: () => Promise<T>, maxAttempts = 3): Promise<T> {
        let attempt = 0;
        let lastError: unknown = undefined;
        while (attempt < maxAttempts) {
            attempt += 1;
            try {
                return await operation();
            } catch (error) {
                lastError = error;
                const status = typeof error === "object" && error && "response" in error
                    ? Number((error as { response?: { status?: unknown } }).response?.status)
                    : NaN;
                if (attempt >= maxAttempts) {
                    break;
                }
                if (status === 429 || this.isRateLimitError(error)) {
                    await delay(Math.min(60_000, 3000 * 2 ** (attempt - 1)));
                } else {
                    await delay(500 * (2 ** (attempt - 1)));
                }
            }
        }
        if (lastError instanceof Error) {
            throw lastError;
        }
        if (typeof lastError === "string") {
            throw new Error(lastError);
        }
        if (typeof lastError === "object" && lastError && "message" in lastError && typeof lastError.message === "string") {
            throw new Error(lastError.message);
        }
        throw new Error(`Confluence API error: ${JSON.stringify(lastError)}`);
    }

    private async withRetryPageBody<T>(operation: () => Promise<T>): Promise<T> {
        const maxAttempts = 15;
        let lastError: unknown;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            try {
                return await operation();
            } catch (error) {
                lastError = error;
                if (!this.isRetryableBodyFetchError(error)) {
                    throw error;
                }
                if (attempt >= maxAttempts) {
                    break;
                }
                if (this.isRateLimitError(error)) {
                    const waitSec = Math.min(120, 8 * 2 ** Math.min(attempt - 1, 5));
                    await delay(waitSec * 1000 + Math.floor(Math.random() * 4000));
                } else {
                    await delay(800 * 2 ** Math.min(attempt - 1, 6));
                }
            }
        }
        if (lastError instanceof Error) {
            throw lastError;
        }
        if (typeof lastError === "string") {
            throw new Error(lastError);
        }
        if (
            typeof lastError === "object" &&
            lastError &&
            "message" in lastError &&
            typeof (lastError as Error).message === "string"
        ) {
            throw new Error((lastError as Error).message);
        }
        throw new Error(`Confluence API error: ${JSON.stringify(lastError)}`);
    }

    private spaceDir(spaceName: string) {
        return path.join(this.outputRoot, spaceName);
    }

    private pageIndexPath(spaceName: string) {
        return path.join(this.spaceDir(spaceName), "page-index.json");
    }

    private async loadPageBodyOrThrow(pageId: string, titleHint?: string): Promise<ConfluencePage> {
        const url = `${this.baseUrl}/rest/api/content/${pageId}?expand=body.storage,body.view,ancestors,version`;
        let res: Response | null = null;
        let fetchNetworkError: unknown;
        try {
            res = await fetch(url, {
                headers: { Authorization: this.authHeader, Accept: "application/json" },
            });
        } catch (error) {
            fetchNetworkError = error;
        }
        let restParsed: ConfluencePage | undefined;
        if (res?.ok) {
            const text = await res.text();
            try {
                restParsed = JSON.parse(text) as ConfluencePage;
            } catch {
            }
            if (restParsed) {
                const normalized = normalizePageBody(restParsed);
                if (pageHasDownloadedBody(normalized)) {
                    return normalized;
                }
            }
        }
        const contentClient = this.client as unknown as ConfluenceClientLike;
        const content = contentClient.content;
        if (content?.getContentById) {
            const raw = (await content.getContentById.call(content, pageId)) as ConfluencePage | null;
            if (raw && typeof raw === "object") {
                const normalized = normalizePageBody(raw);
                if (pageHasDownloadedBody(normalized)) {
                    return normalized;
                }
            }
        }
        if (res && !res.ok) {
            const text = await res.text().catch(() => "");
            if (res.status === 429 || /rate\s*limit/i.test(text)) {
                const err = new Error("Rate limit exceeded.");
                (err as Error & { details: Record<string, unknown> }).details = {
                    pageId,
                    title: titleHint,
                    url,
                    httpStatus: 429,
                    httpStatusText: res.statusText,
                    responseBodyPreview: text.slice(0, 2000),
                };
                throw err;
            }
            const err = new Error(`Confluence REST ${res.status} when loading page body`);
            (err as Error & { details: Record<string, unknown> }).details = {
                pageId,
                title: titleHint,
                url,
                httpStatus: res.status,
                httpStatusText: res.statusText,
                responseBodyPreview: text.slice(0, 8000),
            };
            throw err;
        }
        if (res?.ok && restParsed) {
            const err = new Error("page body empty after REST expand (no storage or view HTML)");
            (err as Error & { details: Record<string, unknown> }).details = {
                pageId,
                title: titleHint ?? restParsed.title,
                url,
                bodyKeys:
                    restParsed.body && typeof restParsed.body === "object"
                        ? Object.keys(restParsed.body)
                        : [],
            };
            throw err;
        }
        if (fetchNetworkError) {
            const err =
                fetchNetworkError instanceof Error
                    ? fetchNetworkError
                    : new Error(String(fetchNetworkError));
            (err as Error & { details: Record<string, unknown> }).details = { pageId, url };
            throw err;
        }
        const err = new Error("could not load page body via REST or client");
        (err as Error & { details: Record<string, unknown> }).details = { pageId, title: titleHint, url };
        throw err;
    }

    private async paginateCqlSearchStubs(
        cql: string,
        phase: string,
        reporter?: ProgressReporter,
    ): Promise<ConfluencePage[]> {
        const contentClient = this.client as unknown as ConfluenceClientLike;
        const contentApi = contentClient.content?.searchContentByCQL?.bind(contentClient.content);
        if (!contentApi) {
            this.emitSyncLog({
                level: "error",
                phase,
                message: "searchContentByCQL is not available on client",
                details: {},
            });
            return [];
        }
        const expandNoBody = ["ancestors", "version"];
        const limit = 200;
        const probeResponse = await this.withRetry<unknown>(() =>
            contentApi({ cql, limit: 1, start: 0, expand: expandNoBody }),
        );
        const probeTyped = probeResponse as ContentSearchResponse;
        const reportedTotal = toNumberValue(probeTyped.totalSize);
        const idPages: ConfluencePage[] =
            reportedTotal === undefined || reportedTotal <= 0 ? [...mapSearchResults(probeTyped)] : [];
        let start = reportedTotal !== undefined && reportedTotal > 0 ? 0 : idPages.length;
        let lastBatchLength = 0;
        const totalForProgress = reportedTotal !== undefined && reportedTotal > 0 ? reportedTotal : undefined;
        if (reportedTotal !== undefined && reportedTotal > 0) {
            while (start < reportedTotal) {
                const response = await this.withRetry<unknown>(() =>
                    contentApi({ cql, limit, start, expand: expandNoBody }),
                );
                const typedResponse = response as ContentSearchResponse;
                const results = mapSearchResults(typedResponse);
                lastBatchLength = results.length;
                const responseSize = toNumberValue(typedResponse.size) ?? results.length;
                if (responseSize <= 0 || results.length === 0) {
                    this.emitSyncLog({
                        level: "warn",
                        phase: `${phase}-pagination`,
                        message: "CQL search returned empty batch before reported totalSize",
                        details: { cql, start, reportedTotal, responseSize },
                    });
                    break;
                }
                idPages.push(...results);
                reporter?.onProgress?.(idPages.length, reportedTotal, phase);
                start += responseSize;
                if (start >= reportedTotal) {
                    break;
                }
            }
            if (lastBatchLength === limit && idPages.length <= reportedTotal && start >= reportedTotal) {
                let extendedStart = idPages.length;
                while (true) {
                    const response = await this.withRetry<unknown>(() =>
                        contentApi({ cql, limit, start: extendedStart, expand: expandNoBody }),
                    );
                    const typedResponse = response as ContentSearchResponse;
                    const results = mapSearchResults(typedResponse);
                    if (results.length === 0) {
                        break;
                    }
                    idPages.push(...results);
                    reporter?.onProgress?.(
                        idPages.length,
                        idPages.length,
                        `${phase}-pagination-extra`,
                    );
                    extendedStart += results.length;
                    if (results.length < limit) {
                        break;
                    }
                }
            }
        } else if (idPages.length > 0) {
            let extendedStart = idPages.length;
            while (true) {
                const response = await this.withRetry<unknown>(() =>
                    contentApi({ cql, limit, start: extendedStart, expand: expandNoBody }),
                );
                const typedResponse = response as ContentSearchResponse;
                const results = mapSearchResults(typedResponse);
                if (results.length === 0) {
                    break;
                }
                idPages.push(...results);
                reporter?.onProgress?.(idPages.length, idPages.length, phase);
                extendedStart += results.length;
                if (results.length < limit) {
                    break;
                }
            }
        }
        const byId = new Map<string, ConfluencePage>();
        for (const p of idPages) {
            byId.set(p.id, p);
        }
        return [...byId.values()];
    }

    public async listPageIdsInSpace(spaceName: string, reporter?: ProgressReporter): Promise<string[]> {
        const cql = `space = "${spaceName}" and type = "page"`;
        const stubs = await this.paginateCqlSearchStubs(cql, "list-ids", reporter);
        return stubs.map(p => p.id);
    }

    private async searchPagesByCql(cql: string, phase: string, reporter?: ProgressReporter): Promise<ConfluencePage[]> {
        const stubs = await this.paginateCqlSearchStubs(cql, phase, reporter);
        const bodyFetchConcurrency = 2;
        const slots: Array<ConfluencePage | null> = new Array(stubs.length).fill(null);
        await mapWithConcurrency(stubs, bodyFetchConcurrency, async (page, i) => {
            try {
                const full = await this.withRetryPageBody(() => this.loadPageBodyOrThrow(page.id, page.title));
                slots[i] = full;
            } catch (error) {
                const fromErr = (error as Error & { details?: Record<string, unknown> }).details;
                this.emitSyncLog({
                    level: "error",
                    phase: `${phase}-body`,
                    pageId: page.id,
                    title: page.title,
                    message: "could not download page body after retries",
                    details: {
                        ...serializeSyncErrorDetail(error),
                        ...(fromErr && typeof fromErr === "object" ? fromErr : {}),
                    },
                });
            }
            reporter?.onProgress?.(i + 1, stubs.length, `${phase}-body`);
        });
        return slots.filter((p): p is ConfluencePage => p != null);
    }

    public async fetchAllPages(spaceName: string, reporter?: ProgressReporter): Promise<ConfluencePage[]> {
        reporter?.onStatus?.(`Fetching Confluence pages for ${spaceName}`);
        const cql = `space = "${spaceName}" and type = "page"`;
        return this.searchPagesByCql(cql, "fetch", reporter);
    }

    public async fetchUpdatedPages(spaceName: string, since: Date, reporter?: ProgressReporter): Promise<ConfluencePage[]> {
        const formattedDate = since.toISOString().slice(0, 16).replace("T", " ");
        const cql = `space = "${spaceName}" and type = "page" and lastModified > "${formattedDate}"`;
        reporter?.onStatus?.(`Checking Confluence updates for ${spaceName}`);
        return this.searchPagesByCql(cql, "fetch-updates", reporter);
    }

    public convertToMarkdown(html: string): string {
        return this.turndown.turndown(normalizeForMarkdown(html ?? ""));
    }

    public async savePage(page: ConfluencePage, spaceName: string): Promise<string | null> {
        const normalized = normalizePageBody(page);
        if (!pageHasDownloadedBody(normalized)) {
            this.emitSyncLog({
                level: "error",
                phase: "savePage",
                pageId: page.id,
                title: page.title,
                message: "skipped save: page has no body to persist",
                details: { spaceName },
            });
            return null;
        }
        const hierarchyTitles = toHierarchyTitles(normalized);
        const hierarchyPath = hierarchyTitles.map(sanitizeTitle);
        const targetDir = path.join(this.spaceDir(spaceName), ...hierarchyPath);
        await mkdir(targetDir, {recursive: true});
        const title = toStringValue(normalized.title);
        const fileName = `${normalized.id}-${sanitizeTitle(title)}.md`;
        const pagePath = path.join(targetDir, fileName);
        const markdownBody = this.convertToMarkdown(toStringValue(normalized.body?.storage?.value));
        const pathValue = [...hierarchyTitles, title].filter(Boolean).join(" > ");
        const webUrl = normalized._links?.webui ? `${this.baseUrl}${normalized._links.webui}` : "";
        const frontmatter = [
            "---",
            `title: "${escapeFrontmatter(title)}"`,
            `space: ${spaceName}`,
            `path: ${escapeFrontmatter(pathValue)}`,
            `url: "${escapeFrontmatter(webUrl)}"`,
            `pageId: "${escapeFrontmatter(normalized.id)}"`,
            `lastModified: "${escapeFrontmatter(toStringValue(normalized.version?.when))}"`,
            "---",
            "",
            `# ${title}`,
            "",
        ].join("\n");
        await writeFile(pagePath, `${frontmatter}${markdownBody}\n`, "utf-8");
        return pagePath;
    }

    public async ingestSpace(spaceName: string, reporter?: ProgressReporter): Promise<string> {
        const startedAt = Date.now();
        const baseDir = this.spaceDir(spaceName);
        await rm(baseDir, {recursive: true, force: true});
        await mkdir(baseDir, {recursive: true});
        let pages: ConfluencePage[] = [];
        try {
            pages = await this.fetchAllPages(spaceName, reporter);
        } catch (error) {
            this.emitSyncLog({
                level: "error",
                phase: "ingestSpace",
                message: "fetchAllPages failed",
                details: { spaceName, ...serializeSyncErrorDetail(error) },
            });
            throw error;
        }
        const index: Record<string, string> = {};
        let done = 0;
        const saveConcurrency = 3;
        await mapWithConcurrency(pages, saveConcurrency, async page => {
            try {
                const savedPath = await this.savePage(page, spaceName);
                if (savedPath) {
                    index[page.id] = savedPath;
                }
            } catch (error) {
                this.emitSyncLog({
                    level: "error",
                    phase: "ingestSpace-save",
                    pageId: page.id,
                    title: page.title,
                    message: "savePage threw",
                    details: { spaceName, ...serializeSyncErrorDetail(error) },
                });
            } finally {
                done += 1;
                reporter?.onProgress?.(done, pages.length, "save");
            }
            return undefined;
        });
        await writeJson(this.pageIndexPath(spaceName), index);
        reporter?.onStatus?.(
            `Ingestion complete for ${spaceName}: ${Object.keys(index).length} files in ${(
                (Date.now() - startedAt) /
                1000
            ).toFixed(1)}s → ${path.resolve(baseDir)}`,
        );
        return baseDir;
    }

    public async syncUpdates(
        spaceName: string,
        since: Date,
        reporter?: ProgressReporter,
    ): Promise<{ updatedCount: number; deletedCount: number }> {
        const updatedPages = await this.fetchUpdatedPages(spaceName, since, reporter);
        const indexPath = this.pageIndexPath(spaceName);
        const index = await readJson<Record<string, string>>(indexPath, {});
        let updatedCount = 0;
        await mapWithConcurrency(updatedPages, 3, async page => {
            try {
                const savedPath = await this.savePage(page, spaceName);
                if (savedPath) {
                    index[page.id] = savedPath;
                    updatedCount += 1;
                }
            } catch (error) {
                this.emitSyncLog({
                    level: "error",
                    phase: "syncUpdates-save",
                    pageId: page.id,
                    title: page.title,
                    message: "savePage threw during incremental sync",
                    details: { spaceName, ...serializeSyncErrorDetail(error) },
                });
            }
            return undefined;
        });
        let liveIds: Set<string>;
        try {
            liveIds = new Set(await this.listPageIdsInSpace(spaceName, reporter));
        } catch (error) {
            this.emitSyncLog({
                level: "error",
                phase: "syncUpdates",
                message: "listPageIdsInSpace failed; skipping deletions for this run",
                details: { spaceName, ...serializeSyncErrorDetail(error) },
            });
            await writeJson(indexPath, index);
            reporter?.onStatus?.(`Sync partial for ${spaceName}: ${updatedCount} updated, deletions skipped`);
            return {updatedCount, deletedCount: 0};
        }
        let deletedCount = 0;
        const existingIds = Object.keys(index);
        for (const pageId of existingIds) {
            if (liveIds.has(pageId)) {
                continue;
            }
            const filePath = index[pageId];
            await rm(filePath, {force: true});
            delete index[pageId];
            deletedCount += 1;
        }
        await writeJson(indexPath, index);
        reporter?.onStatus?.(`Sync complete for ${spaceName}: ${updatedCount} updated, ${deletedCount} deleted`);
        return {updatedCount, deletedCount};
    }

    private async collectMarkdownPathsUnderDir(dir: string): Promise<string[]> {
        let entries: Awaited<ReturnType<typeof readdir>>;
        try {
            entries = await readdir(dir, {withFileTypes: true});
        } catch {
            return [];
        }
        const out: string[] = [];
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                out.push(...(await this.collectMarkdownPathsUnderDir(full)));
            } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
                out.push(path.resolve(full));
            }
        }
        return out;
    }

    public async listMarkdownFiles(spaceName: string): Promise<string[]> {
        const root = path.resolve(this.spaceDir(spaceName));
        await mkdir(root, {recursive: true});
        return this.collectMarkdownPathsUnderDir(root);
    }
}

export type {ConfluencePage};
