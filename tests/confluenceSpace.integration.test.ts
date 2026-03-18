import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfluenceService } from "../src/services/confluenceService";

const email = process.env.CONFLUENCE_EMAIL ?? "";
const apiToken = process.env.CONFLUENCE_API_TOKEN ?? "";
const baseUrl = process.env.CONFLUENCE_BASE_URL ?? "";
const spaceName = process.env.CONFLUENCE_SPACE_NAME ?? "";
const authLogin = process.env.CONFLUENCE_AUTH_LOGIN ?? "";

const missingEnvVars = [email, apiToken, baseUrl, spaceName].some(value => value.trim().length === 0);

describe("ConfluenceService integration", () => {
  if (missingEnvVars) {
    it.skip("downloads pages from configured Confluence space when .env variables are provided", async () => {});
    return;
  }

  it(
    "downloads pages from configured Confluence space",
    { timeout: 300000 },
    async () => {
      const service = new ConfluenceService({
        email,
        apiToken,
        baseUrl,
        authLogin: authLogin || undefined,
      });

      let pages: Awaited<ReturnType<ConfluenceService["fetchAllPages"]>>;
      try {
        pages = await service.fetchAllPages(spaceName);
      } catch (error) {
        throw error;
      }

      expect(Array.isArray(pages)).toBe(true);
      expect(pages.length).toBeGreaterThan(0);
    },
  );

  it(
    "fetches updated pages from configured Confluence space",
    { timeout: 300000 },
    async () => {
      const service = new ConfluenceService({
        email,
        apiToken,
        baseUrl,
        authLogin: authLogin || undefined,
      });

      const pages = await service.fetchUpdatedPages(spaceName, new Date("1970-01-01T00:00:00.000Z"));

      expect(Array.isArray(pages)).toBe(true);
      expect(pages.length).toBeGreaterThan(0);
    },
  );

  it(
    "runs ingest and sync cycle for configured Confluence space",
    { timeout: 600000 },
    async () => {
      const outputRoot = await mkdtemp(path.join(os.tmpdir(), "confluence-rag-integration-"));
      try {
        const service = new ConfluenceService({
          email,
          apiToken,
          baseUrl,
          authLogin: authLogin || undefined,
          outputRoot,
        });

        await service.ingestSpace(spaceName);
        const markdownFiles = await service.listMarkdownFiles(spaceName);
        expect(markdownFiles.length).toBeGreaterThan(0);
        let hasBodyContent = false;
        for (const markdownFile of markdownFiles.slice(0, 25)) {
          const content = await readFile(markdownFile, "utf-8");
          const firstBodyLine = content
            .split("\n")
            .find(line => !line.startsWith("---") && !line.startsWith("title:") && !line.startsWith("space:") && !line.startsWith("path:") && !line.startsWith("url:") && !line.startsWith("pageId:") && !line.startsWith("lastModified:") && !line.startsWith("#") && line.trim().length > 0);
          if (firstBodyLine) {
            hasBodyContent = true;
            break;
          }
        }
        expect(hasBodyContent).toBe(true);
        const result = await service.syncUpdates(spaceName, new Date("1970-01-01T00:00:00.000Z"));

        expect(result.updatedCount).toBeGreaterThanOrEqual(0);
        expect(result.deletedCount).toBeGreaterThanOrEqual(0);
      } finally {
        await rm(outputRoot, { recursive: true, force: true });
      }
    },
  );
});
