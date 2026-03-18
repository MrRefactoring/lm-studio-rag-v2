import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SyncManager } from "../src/services/syncManager";

const createdDirs: string[] = [];

async function createTempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sync-manager-test-"));
  createdDirs.push(dir);
  return dir;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(createdDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe("SyncManager", () => {
  it("runs full ingestion on first start when no last sync file exists", async () => {
    const outputRoot = await createTempDir();
    const service = {
      ingestSpace: vi.fn().mockResolvedValue(undefined),
      syncUpdates: vi.fn().mockResolvedValue({ updatedCount: 0, deletedCount: 0 }),
    };
    const invalidateCache = vi.fn();
    const manager = new SyncManager({
      service,
      spaceName: "SPACE",
      outputRoot,
      onInvalidateCache: invalidateCache,
      logger: vi.fn(),
    });

    await manager.start(5);

    expect(service.ingestSpace).toHaveBeenCalledTimes(1);
    expect(service.ingestSpace).toHaveBeenCalledWith("SPACE", expect.any(Object));
  });

  it("tick updates timestamp and invalidates file cache", async () => {
    const outputRoot = await createTempDir();
    const service = {
      ingestSpace: vi.fn().mockResolvedValue(undefined),
      syncUpdates: vi.fn().mockResolvedValue({ updatedCount: 3, deletedCount: 1 }),
    };
    const invalidateCache = vi.fn();
    const manager = new SyncManager({
      service,
      spaceName: "SPACE",
      outputRoot,
      onInvalidateCache: invalidateCache,
      logger: vi.fn(),
    });

    await manager.start(5);
    await manager.tick();

    expect(service.syncUpdates).toHaveBeenCalledTimes(1);
    expect(invalidateCache).toHaveBeenCalledTimes(1);

    const lastSyncContent = await readFile(path.join(outputRoot, "SPACE", ".last-sync"), "utf-8");
    expect(lastSyncContent.length).toBeGreaterThan(10);
  });

  it("does not run overlapping sync ticks", async () => {
    const outputRoot = await createTempDir();
    let resolveSync: (() => void) | undefined;
    const syncPromise = new Promise<void>(resolve => {
      resolveSync = resolve;
    });
    const service = {
      ingestSpace: vi.fn().mockResolvedValue(undefined),
      syncUpdates: vi.fn().mockImplementation(async () => {
        await syncPromise;
        return { updatedCount: 0, deletedCount: 0 };
      }),
    };
    const manager = new SyncManager({
      service,
      spaceName: "SPACE",
      outputRoot,
      onInvalidateCache: vi.fn(),
      logger: vi.fn(),
    });

    await manager.start(5);
    const firstTick = manager.tick();
    const secondTick = manager.tick();
    resolveSync?.();
    await firstTick;
    await secondTick;

    expect(service.syncUpdates).toHaveBeenCalledTimes(1);
  });
});
