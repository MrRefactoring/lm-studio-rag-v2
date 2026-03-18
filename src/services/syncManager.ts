import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ProgressReporter } from "./confluenceService";

type SyncService = {
  ingestSpace: (spaceName: string, reporter?: ProgressReporter) => Promise<unknown>;
  syncUpdates: (
    spaceName: string,
    since: Date,
    reporter?: ProgressReporter,
  ) => Promise<{ updatedCount: number; deletedCount: number }>;
};

export interface SyncManagerOptions {
  service: SyncService;
  spaceName: string;
  outputRoot: string;
  onInvalidateCache: () => void;
  logger?: (message: string) => void;
}

export class SyncManager {
  private readonly service: SyncService;
  private readonly spaceName: string;
  private readonly outputRoot: string;
  private readonly onInvalidateCache: () => void;
  private readonly logger: (message: string) => void;
  private intervalHandle: NodeJS.Timeout | null = null;
  private lastSyncTimestamp: Date = new Date(0);
  private syncing = false;

  public constructor(options: SyncManagerOptions) {
    this.service = options.service;
    this.spaceName = options.spaceName;
    this.outputRoot = options.outputRoot;
    this.onInvalidateCache = options.onInvalidateCache;
    this.logger = options.logger ?? (message => console.log(message));
  }

  private spaceDir() {
    return path.join(this.outputRoot, this.spaceName);
  }

  private lastSyncPath() {
    return path.join(this.spaceDir(), ".last-sync");
  }

  private async loadLastSync() {
    try {
      const value = await readFile(this.lastSyncPath(), "utf-8");
      const date = new Date(value.trim());
      if (!Number.isNaN(date.getTime())) {
        this.lastSyncTimestamp = date;
      }
    } catch {
      this.lastSyncTimestamp = new Date(0);
    }
  }

  private async writeLastSync(date: Date) {
    await mkdir(this.spaceDir(), { recursive: true });
    await writeFile(this.lastSyncPath(), date.toISOString(), "utf-8");
  }

  public async start(intervalMinutes: number, reporter?: ProgressReporter): Promise<void> {
    await mkdir(this.spaceDir(), { recursive: true });
    await this.loadLastSync();
    if (this.lastSyncTimestamp.getTime() === 0) {
      this.logger(`[confluence-rag] Starting full ingestion for space "${this.spaceName}"`);
      await this.service.ingestSpace(this.spaceName, reporter ?? {});
      this.lastSyncTimestamp = new Date();
      await this.writeLastSync(this.lastSyncTimestamp);
    }
    const intervalMs = Math.max(1, intervalMinutes) * 60_000;
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
    }
    this.intervalHandle = setInterval(() => {
      void this.tick();
    }, intervalMs);
  }

  public async tick(reporter?: ProgressReporter): Promise<void> {
    if (this.syncing) {
      return;
    }
    this.syncing = true;
    const start = Date.now();
    try {
      const result = await this.service.syncUpdates(this.spaceName, this.lastSyncTimestamp, reporter);
      this.lastSyncTimestamp = new Date();
      await this.writeLastSync(this.lastSyncTimestamp);
      this.onInvalidateCache();
      this.logger(
        `[confluence-rag] Sync complete: ${result.updatedCount} updated, ${result.deletedCount} deleted (${(
          (Date.now() - start) /
          1000
        ).toFixed(1)}s)`,
      );
    } finally {
      this.syncing = false;
    }
  }

  public stop() {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
  }

  public getLastSyncTimestamp() {
    return this.lastSyncTimestamp;
  }
}
