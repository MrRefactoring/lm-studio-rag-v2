import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildRetrievalOptions,
  formatCitationsText,
  formatRetrievalInjectionPrompt,
  getEmbeddingsDatabasePath,
  resetFileCache,
} from "../src/promptPreprocessor";

describe("promptPreprocessor helpers", () => {
  it("buildRetrievalOptions includes chunking method from config", () => {
    const options = buildRetrievalOptions({
      chunkSize: 1024,
      chunkOverlap: 200,
      retrievalLimit: 7,
      databasePath: "/tmp/db.sqlite",
      embeddingModel: { id: "mock" } as never,
      signal: undefined,
    });

    expect(options.limit).toBe(7);
    expect(options.chunkingMethod).toEqual({
      type: "recursive-v1",
      chunkSize: 1024,
      chunkOverlap: 200,
    });
    expect(options.databasePath).toBe("/tmp/db.sqlite");
  });

  it("formatCitationsText adds source file names", () => {
    const text = formatCitationsText([
      {
        content: "alpha",
        score: 0.9,
        source: {
          name: "doc-a.md",
        },
      },
      {
        content: "beta",
        score: 0.8,
        source: {
          name: "doc-b.md",
        },
      },
    ]);

    expect(text).toContain('Citation 1 [Source: doc-a.md]: "alpha"');
    expect(text).toContain('Citation 2 [Source: doc-b.md]: "beta"');
  });

  it("getEmbeddingsDatabasePath resolves to confluence-rag directory", () => {
    const dbPath = getEmbeddingsDatabasePath("TEAM");

    expect(dbPath).toBe(path.join(os.homedir(), ".confluence-rag", "TEAM", ".embeddings.db"));
  });

  it("resetFileCache can be called as cache invalidation primitive", () => {
    expect(() => resetFileCache()).not.toThrow();
  });

  it("query l10n surfaces L10n markdown file in retrieval context when that chunk is returned", () => {
    const userQuery = "l10n";
    const out = formatRetrievalInjectionPrompt(userQuery, [
      {
        content: "Use weblate for game strings.",
        source: { name: "2512360272-L10n.md" },
      },
    ]);

    expect(out).toMatch(/Source:\s*2512360272-L10n\.md/i);
    expect(out).toContain(userQuery);
    expect(out).toContain("weblate");
  });

  it("query L10N surfaces same L10n file when retrieval ranks that document", () => {
    const out = formatRetrievalInjectionPrompt("L10N", [
      {
        content: "L10n scope covers UI and quests.",
        source: { name: "2512360272-L10n.md" },
      },
    ]);

    expect(out).toMatch(/2512360272-L10n\.md/);
  });

  it("does not surface L10n file when score is below affinity and entry is filtered out before format", () => {
    const out = formatRetrievalInjectionPrompt("l10n", []);

    expect(out).toContain("No citations were found");
    expect(out).not.toMatch(/L10n\.md/);
  });

  it("after affinity filter only high-score L10n chunk appears in prompt for l10n query", () => {
    const raw = [
      {
        score: 0.35,
        content: "noise",
        source: { name: "other.md" },
      },
      {
        score: 0.91,
        content: "L10n checklist",
        source: { name: "2512360272-L10n.md" },
      },
    ];
    const threshold = 0.5;
    const filtered = raw.filter(e => e.score > threshold);
    const out = formatRetrievalInjectionPrompt("l10n", filtered);

    expect(out).toMatch(/2512360272-L10n\.md/);
    expect(out).not.toMatch(/other\.md/);
  });
});
