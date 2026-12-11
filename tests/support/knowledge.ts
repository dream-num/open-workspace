import { expect, type Page } from "@playwright/test";
import type { KnowledgePassage, KnowledgeSearchPage } from "@open-workspace/core/knowledge";

// Product writes commit before the indexing worker publishes their passages.
export async function indexedPassage(page: Page, origin: string, module: string, query: string) {
  let hit: KnowledgePassage | undefined;
  await expect.poll(async () => {
    const response = await page.request.post(origin + "/workspace-api/capabilities/knowledge.search", {
      headers: { origin }, data: { module, query, ranking: "keyword" },
    });
    expect(response.ok()).toBe(true);
    const result: KnowledgeSearchPage = await response.json();
    hit = result.passages[0];
    return hit?.resource.id;
  }, { timeout: 20_000 }).toBeTruthy();
  return hit!;
}
