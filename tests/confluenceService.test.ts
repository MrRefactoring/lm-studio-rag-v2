import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfluenceService } from "../src/services/confluenceService";

const createdDirs: string[] = [];

async function createTempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "confluence-rag-test-"));
  createdDirs.push(dir);
  return dir;
}

function createPage(id: string, title: string, html: string, ancestors: Array<{ title: string }> = []) {
  return {
    id,
    title,
    body: {
      storage: {
        value: html,
      },
    },
    ancestors,
    _links: {
      webui: `/spaces/SPACE/pages/${id}`,
    },
    version: {
      when: "2026-03-18T10:00:00.000Z",
    },
  };
}

function createContentSearchResult(id: string, title: string, html: string, ancestors: Array<{ title: string }> = []) {
  return {
    entityType: "content",
    title,
    content: createPage(id, title, html, ancestors),
    excerpt: html,
    url: `/display/${title}`,
  };
}

afterEach(async () => {
  await Promise.all(createdDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe("ConfluenceService", () => {
  it("fetchAllPages returns all pages across start-based pagination", async () => {
    const searchContentByCQL = vi
      .fn()
      .mockResolvedValueOnce({
        results: [createContentSearchResult("1", "First", "<p>A</p>")],
        size: 1,
        start: 0,
        limit: 1,
        totalSize: 2,
      })
      .mockResolvedValueOnce({
        results: [
          createContentSearchResult("1", "First", "<p>A</p>"),
          createContentSearchResult("2", "Second", "<p>B</p>"),
        ],
        size: 2,
        start: 0,
        limit: 200,
        totalSize: 2,
      });
    const getContentById = vi.fn().mockImplementation((id: string) =>
      Promise.resolve(
        id === "1" ? createPage("1", "First", "<p>A</p>") : createPage("2", "Second", "<p>B</p>"),
      ),
    );

    const service = new ConfluenceService({
      email: "user@example.com",
      apiToken: "token",
      baseUrl: "https://example.atlassian.net",
      client: {
        content: {
          searchContentByCQL,
          getContentById,
        },
      },
    });

    const pages = await service.fetchAllPages("SPACE");

    expect(pages.map(page => page.id)).toEqual(["1", "2"]);
    expect(searchContentByCQL).toHaveBeenCalledTimes(2);
    expect(searchContentByCQL).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        cql: expect.stringContaining('space = "SPACE"'),
        start: 0,
        expand: ["ancestors", "version"],
      }),
    );
    expect(searchContentByCQL).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        start: 0,
        limit: 200,
      }),
    );
    expect(getContentById).toHaveBeenCalledWith("1");
    expect(getContentById).toHaveBeenCalledWith("2");
  });

  it("fetchUpdatedPages returns matching pages from server cql search", async () => {
    const searchContentByCQL = vi
      .fn()
      .mockResolvedValueOnce({
        results: [createContentSearchResult("5", "Updated", "<p>U</p>")],
        size: 1,
        start: 0,
        limit: 1,
        totalSize: 1,
      })
      .mockResolvedValueOnce({
        results: [createContentSearchResult("5", "Updated", "<p>U</p>")],
        size: 1,
        start: 0,
        limit: 200,
        totalSize: 1,
      });
    const getContentById = vi.fn().mockResolvedValue(createPage("5", "Updated", "<p>U</p>"));

    const service = new ConfluenceService({
      email: "user@example.com",
      apiToken: "token",
      baseUrl: "https://example.atlassian.net",
      client: {
        content: {
          searchContentByCQL,
          getContentById,
        },
      },
    });

    const pages = await service.fetchUpdatedPages("SPACE", new Date("2026-03-18T10:30:00.000Z"));

    expect(pages.map(page => page.id)).toEqual(["5"]);
    expect(searchContentByCQL).toHaveBeenCalledWith(
      expect.objectContaining({
        cql: expect.stringContaining('lastModified > "2026-03-18 10:30"'),
      }),
    );
  });

  it("fetchUpdatedPages paginates with start only", async () => {
    const searchContentByCQL = vi
      .fn()
      .mockResolvedValueOnce({
        results: [createContentSearchResult("8", "One", "<p>1</p>")],
        size: 1,
        start: 0,
        limit: 1,
        totalSize: 2,
      })
      .mockResolvedValueOnce({
        results: [
          createContentSearchResult("8", "One", "<p>1</p>"),
          createContentSearchResult("9", "Two", "<p>2</p>"),
        ],
        size: 2,
        start: 0,
        limit: 200,
        totalSize: 2,
      });
    const getContentById = vi.fn().mockImplementation((id: string) =>
      Promise.resolve(id === "8" ? createPage("8", "One", "<p>1</p>") : createPage("9", "Two", "<p>2</p>")),
    );

    const service = new ConfluenceService({
      email: "user@example.com",
      apiToken: "token",
      baseUrl: "https://example.atlassian.net",
      client: {
        content: {
          searchContentByCQL,
          getContentById,
        },
      },
    });

    const pages = await service.fetchUpdatedPages("SPACE", new Date("2026-03-18T10:30:00.000Z"));

    expect(pages.map(page => page.id)).toEqual(["8", "9"]);
    expect(searchContentByCQL).toHaveBeenNthCalledWith(1, expect.objectContaining({ start: 0 }));
    expect(searchContentByCQL).toHaveBeenNthCalledWith(2, expect.objectContaining({ start: 0, limit: 200 }));
  });

  it("reproduces runtime failure when searchContentByCQL rejects with string error", async () => {
    const searchContentByCQL = vi.fn().mockRejectedValue("server returned plain text error");

    const service = new ConfluenceService({
      email: "user@example.com",
      apiToken: "token",
      baseUrl: "https://example.atlassian.net",
      client: {
        content: {
          searchContentByCQL,
        },
      },
    });

    await expect(service.fetchAllPages("SPACE")).rejects.toThrow("server returned plain text error");
    expect(searchContentByCQL).toHaveBeenCalledTimes(3);
  });

  it("fetchAllPages sends exact request params to confluence search api", async () => {
    const searchContentByCQL = vi
      .fn()
      .mockResolvedValueOnce({
        results: [createContentSearchResult("1", "First", "<p>A</p>")],
        size: 1,
        start: 0,
        limit: 1,
        totalSize: 1,
      })
      .mockResolvedValueOnce({
        results: [createContentSearchResult("1", "First", "<p>A</p>")],
        size: 1,
        start: 0,
        limit: 200,
        totalSize: 1,
      });
    const getContentById = vi.fn().mockResolvedValue(createPage("1", "First", "<p>A</p>"));

    const service = new ConfluenceService({
      email: "user@example.com",
      apiToken: "token",
      baseUrl: "https://example.atlassian.net",
      client: {
        content: {
          searchContentByCQL,
          getContentById,
        },
      },
    });

    await service.fetchAllPages("SPACE");

    const firstCall = searchContentByCQL.mock.calls[0]?.[0];
    expect(firstCall).toEqual({
      cql: 'space = "SPACE" and type = "page"',
      limit: 1,
      start: 0,
      expand: ["ancestors", "version"],
    });
  });

  it("fetchUpdatedPages sends exact request params to confluence search api", async () => {
    const searchContentByCQL = vi
      .fn()
      .mockResolvedValueOnce({
        results: [createContentSearchResult("5", "Updated", "<p>U</p>")],
        size: 1,
        start: 0,
        limit: 1,
        totalSize: 1,
      })
      .mockResolvedValueOnce({
        results: [createContentSearchResult("5", "Updated", "<p>U</p>")],
        size: 1,
        start: 0,
        limit: 200,
        totalSize: 1,
      });
    const getContentById = vi.fn().mockResolvedValue(createPage("5", "Updated", "<p>U</p>"));

    const service = new ConfluenceService({
      email: "user@example.com",
      apiToken: "token",
      baseUrl: "https://example.atlassian.net",
      client: {
        content: {
          searchContentByCQL,
          getContentById,
        },
      },
    });

    await service.fetchUpdatedPages("SPACE", new Date("2026-03-18T10:30:00.000Z"));

    const firstCall = searchContentByCQL.mock.calls[0]?.[0];
    expect(firstCall).toEqual({
      cql: 'space = "SPACE" and type = "page" and lastModified > "2026-03-18 10:30"',
      limit: 1,
      start: 0,
      expand: ["ancestors", "version"],
    });
  });

  it("convertToMarkdown removes scripts and keeps table content", () => {
    const service = new ConfluenceService({
      email: "user@example.com",
      apiToken: "token",
      baseUrl: "https://example.atlassian.net",
      client: {},
    });

    const markdown = service.convertToMarkdown(
      `<h1>Title</h1><script>alert(1)</script><table><tr><th>Key</th><td>Value</td></tr></table>`,
    );

    expect(markdown).toContain("# Title");
    expect(markdown).toContain("Key");
    expect(markdown).toContain("Value");
    expect(markdown).not.toContain("alert(1)");
  });

  it("savePage returns null and creates no file when page has no downloadable body", async () => {
    const outputRoot = await createTempDir();
    const logs: Array<{ pageId?: string; message: string }> = [];
    const service = new ConfluenceService({
      email: "user@example.com",
      apiToken: "token",
      baseUrl: "https://example.atlassian.net",
      outputRoot,
      client: {},
      onSyncLog: entry => {
        logs.push({ pageId: entry.pageId, message: entry.message });
      },
    });

    const page = {
      id: "77",
      title: "EmptyBody",
      ancestors: [{ title: "Root" }],
      version: { when: "2026-03-18T10:00:00.000Z" },
      _links: { webui: "/x/77" },
    };
    const result = await service.savePage(page, "SPACE");

    expect(result).toBeNull();
    expect(logs.some(l => l.pageId === "77" && l.message.includes("no body"))).toBe(true);
    const nested = await readdir(path.join(outputRoot, "SPACE", "Root"), { withFileTypes: true }).catch(() => []);
    expect(nested.some(e => e.name.includes("77-"))).toBe(false);
  });

  it("fetchAllPages omits pages when getContentById returns null and logs error", async () => {
    const logs: Array<{ pageId?: string; message: string }> = [];
    const searchContentByCQL = vi
      .fn()
      .mockResolvedValueOnce({
        results: [createContentSearchResult("1", "Ok", "<p>a</p>")],
        size: 1,
        start: 0,
        limit: 1,
        totalSize: 2,
      })
      .mockResolvedValueOnce({
        results: [
          createContentSearchResult("1", "Ok", "<p>a</p>"),
          createContentSearchResult("2", "Missing", "<p>b</p>"),
        ],
        size: 2,
        start: 0,
        limit: 200,
        totalSize: 2,
      });
    const getContentById = vi.fn().mockImplementation((id: string) =>
      id === "1" ? Promise.resolve(createPage("1", "Ok", "<p>ok</p>")) : Promise.resolve(null),
    );
    const service = new ConfluenceService({
      email: "user@example.com",
      apiToken: "token",
      baseUrl: "https://example.atlassian.net",
      client: {
        content: {
          searchContentByCQL,
          getContentById,
        },
      },
      onSyncLog: entry => {
        logs.push({ pageId: entry.pageId, message: entry.message });
      },
    });

    const pages = await service.fetchAllPages("SPACE");

    expect(pages.map(p => p.id)).toEqual(["1"]);
    expect(logs.some(l => l.pageId === "2")).toBe(true);
  });

  it("syncUpdates does not delete index entry when page body fetch fails but page still exists in space", async () => {
    const outputRoot = await createTempDir();
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(path.join(outputRoot, "SPACE"), { recursive: true });
    const existingPath = path.join(outputRoot, "SPACE", "99-good.md");
    await writeFile(existingPath, "# x\n", "utf-8");
    await writeFile(
      path.join(outputRoot, "SPACE", "page-index.json"),
      JSON.stringify({ "99": existingPath, "100": path.join(outputRoot, "SPACE", "100.md") }),
      "utf-8",
    );

    const searchContentByCQL = vi.fn().mockImplementation((args: { cql: string; start?: number }) => {
      if (args.cql.includes("lastModified")) {
        return Promise.resolve({ results: [], size: 0, start: 0, totalSize: 0 });
      }
      return Promise.resolve({
        results: [
          createContentSearchResult("99", "P99", "<p>x</p>"),
          createContentSearchResult("100", "P100", "<p>y</p>"),
        ],
        size: 2,
        start: 0,
        limit: 200,
        totalSize: 2,
      });
    });
    const getContentById = vi.fn().mockImplementation((id: string) =>
      id === "99" ? Promise.resolve(null) : Promise.resolve(createPage("100", "P100", "<p>y</p>")),
    );

    const service = new ConfluenceService({
      email: "user@example.com",
      apiToken: "token",
      baseUrl: "https://example.atlassian.net",
      outputRoot,
      client: {
        content: {
          searchContentByCQL,
          getContentById,
        },
      },
    });

    await service.syncUpdates("SPACE", new Date("2020-01-01T00:00:00.000Z"));

    const index = JSON.parse(
      await readFile(path.join(outputRoot, "SPACE", "page-index.json"), "utf-8"),
    ) as Record<string, string>;
    expect(index["99"]).toBe(existingPath);
    await readFile(existingPath, "utf-8");
  });

  it("savePage writes markdown with metadata frontmatter and sanitized filename", async () => {
    const outputRoot = await createTempDir();
    const service = new ConfluenceService({
      email: "user@example.com",
      apiToken: "token",
      baseUrl: "https://example.atlassian.net",
      outputRoot,
      client: {},
    });

    const savedPath = await service.savePage(createPage("15", "A/B:C*D?", "<p>Hello</p>", [{ title: "Root" }]), "SPACE");
    const content = await readFile(savedPath, "utf-8");

    expect(savedPath).toContain("Root");
    expect(path.basename(savedPath)).toBe("15-A-B-C-D-.md");
    expect(content).toContain('pageId: "15"');
    expect(content).toContain("space: SPACE");
    expect(content).toContain("path: Root > A/B:C*D?");
    expect(content).toContain("# A/B:C*D?");
    expect(content).toContain("Hello");
  });

  it("ingestSpace reports progress and skips failed page saves", async () => {
    const outputRoot = await createTempDir();
    const searchContentByCQL = vi
      .fn()
      .mockResolvedValueOnce({
        results: [createContentSearchResult("1", "Good", "<p>ok</p>")],
        size: 1,
        start: 0,
        limit: 1,
        totalSize: 2,
      })
      .mockResolvedValueOnce({
        results: [
          createContentSearchResult("1", "Good", "<p>ok</p>"),
          createContentSearchResult("2", "Bad", "<p>bad</p>"),
        ],
        size: 2,
        start: 0,
        limit: 200,
        totalSize: 2,
      });
    const getContentById = vi.fn().mockImplementation((id: string) =>
      Promise.resolve(id === "1" ? createPage("1", "Good", "<p>ok</p>") : createPage("2", "Bad", "<p>bad</p>")),
    );
    const service = new ConfluenceService({
      email: "user@example.com",
      apiToken: "token",
      baseUrl: "https://example.atlassian.net",
      outputRoot,
      client: {
        content: {
          searchContentByCQL,
          getContentById,
        },
      },
    });

    const saveSpy = vi.spyOn(service, "savePage").mockImplementation(async page => {
      if (page.id === "2") {
        throw new Error("save failed");
      }
      return path.join(outputRoot, `${page.id}.md`);
    });

    const progressCalls: Array<{ current: number; total: number; phase: string }> = [];

    await service.ingestSpace("SPACE", {
      onStatus: vi.fn(),
      onProgress: (current, total, phase) => {
        progressCalls.push({ current, total, phase });
      },
    });

    expect(saveSpy).toHaveBeenCalledTimes(2);
    expect(progressCalls.some(call => call.phase === "save" && call.current === 2 && call.total === 2)).toBe(true);
  });

  it("fetchAllPages maps only content entity results from Confluence search payload", async () => {
    const searchContentByCQL = vi
      .fn()
      .mockResolvedValueOnce({
        results: [
          {
            entityType: "space",
            title: "Example space",
            space: { id: 11, key: "TST", name: "Example space" },
          },
          createContentSearchResult("1234", "Example Content title", "<p><h1>Example</h1>Some example content body</p>"),
          {
            entityType: "user",
            title: "Example User",
            user: { username: "euser" },
          },
        ],
        start: 0,
        limit: 1,
        size: 3,
        totalSize: 1,
      })
      .mockResolvedValueOnce({
        results: [
          createContentSearchResult("1234", "Example Content title", "<p><h1>Example</h1>Some example content body</p>"),
        ],
        start: 0,
        limit: 200,
        size: 1,
        totalSize: 1,
      });
    const getContentById = vi.fn().mockResolvedValue(
      createPage("1234", "Example Content title", "<p><h1>Example</h1>Some example content body</p>"),
    );

    const service = new ConfluenceService({
      email: "user@example.com",
      apiToken: "token",
      baseUrl: "https://example.atlassian.net",
      client: {
        content: {
          searchContentByCQL,
          getContentById,
        },
      },
    });

    const pages = await service.fetchAllPages("SPACE");

    expect(pages).toHaveLength(1);
    expect(pages[0]?.id).toBe("1234");
    expect(pages[0]?.title).toBe("Example Content title");
  });

  it("fetchAllPages paginates with start offset using totalSize", async () => {
    const searchContentByCQL = vi
      .fn()
      .mockResolvedValueOnce({
        results: [createContentSearchResult("1", "One", "<p>1</p>")],
        start: 0,
        limit: 1,
        size: 1,
        totalSize: 5,
      })
      .mockResolvedValueOnce({
        results: [
          createContentSearchResult("1", "One", "<p>1</p>"),
          createContentSearchResult("2", "Two", "<p>2</p>"),
        ],
        start: 0,
        limit: 200,
        size: 2,
        totalSize: 5,
      })
      .mockResolvedValueOnce({
        results: [
          createContentSearchResult("3", "Three", "<p>3</p>"),
          createContentSearchResult("4", "Four", "<p>4</p>"),
          createContentSearchResult("5", "Five", "<p>5</p>"),
        ],
        start: 2,
        limit: 200,
        size: 3,
        totalSize: 5,
      });
    const getContentById = vi.fn().mockImplementation((id: string) => {
      const map: Record<string, { id: string; title: string; html: string }> = {
        "1": { id: "1", title: "One", html: "<p>1</p>" },
        "2": { id: "2", title: "Two", html: "<p>2</p>" },
        "3": { id: "3", title: "Three", html: "<p>3</p>" },
        "4": { id: "4", title: "Four", html: "<p>4</p>" },
        "5": { id: "5", title: "Five", html: "<p>5</p>" },
      };
      const p = map[id];
      return Promise.resolve(p ? createPage(p.id, p.title, p.html) : null);
    });

    const service = new ConfluenceService({
      email: "user@example.com",
      apiToken: "token",
      baseUrl: "https://example.atlassian.net",
      client: {
        content: {
          searchContentByCQL,
          getContentById,
        },
      },
    });

    const pages = await service.fetchAllPages("SPACE");
    const firstCall = searchContentByCQL.mock.calls[0]?.[0] as Record<string, unknown>;
    const secondCall = searchContentByCQL.mock.calls[1]?.[0] as Record<string, unknown>;
    const thirdCall = searchContentByCQL.mock.calls[2]?.[0] as Record<string, unknown>;

    expect(pages.map(page => page.id)).toEqual(["1", "2", "3", "4", "5"]);
    expect(searchContentByCQL).toHaveBeenCalledTimes(3);
    expect(firstCall.start).toBe(0);
    expect(secondCall.start).toBe(0);
    expect(thirdCall.start).toBe(2);
  });

  it("listMarkdownFiles returns absolute paths including nested directories", async () => {
    const outputRoot = await createTempDir();
    const nestedDir = path.join(outputRoot, "SPC", "A", "B");
    await mkdir(nestedDir, { recursive: true });
    const expectedPath = path.resolve(path.join(nestedDir, "9-Hello.md"));
    await writeFile(expectedPath, "# hi\n", "utf-8");
    const service = new ConfluenceService({
      email: "u@e.com",
      apiToken: "t",
      baseUrl: "https://c.com",
      outputRoot,
      client: {},
    });
    const files = await service.listMarkdownFiles("SPC");
    expect(files).toHaveLength(1);
    expect(path.isAbsolute(files[0]!)).toBe(true);
    expect(path.normalize(files[0]!)).toBe(path.normalize(expectedPath));
  });
});
