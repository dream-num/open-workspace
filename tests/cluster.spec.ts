import { expect, test, type APIRequestContext } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import type { ClusterView } from "@open-workspace/core/cluster";
import { SERVER } from "./support/workspace";

/*
 * Account › Cluster in Admin (N2; docs/design/cluster.md, sections 8 and 9). The person of a workspace of one's own
 * administers the deployment. Its database, object store and bus determine whether a machine that holds them can join.
 * A token can be made for an optional service with either storage configuration.
 * Machines joining, being refused and removed are apps/api/src/cluster.test.ts's, on both databases.
 */

const api = (id: string) => `${SERVER}/workspace-api/capabilities/${id}`;
async function call<T = Record<string, unknown>>(request: APIRequestContext, id: string, input: object = {}): Promise<T> {
  const answer = await request.post(api(id), { data: input });
  expect(answer.ok(), `${id}: ${await answer.text()}`).toBeTruthy();
  return await answer.json() as T;
}
/** No usable token is left behind for the next case. */
async function clean({ request }: { request: APIRequestContext }) {
  for (const token of await call<{ id: string; state: string }[]>(request, "workspace.cluster.token.list", { limit: 200 })) {
    if (token.state === "usable") await call(request, "workspace.cluster.token.revoke", { id: token.id });
  }
}
test.beforeEach(clean);
test.afterEach(clean);

test("an administrator sees the cluster, makes a token for a media machine that is shown once, and revokes it", async ({ page, request }) => {
  const cluster = await call<ClusterView>(request, "workspace.cluster.get");
  const shared = cluster.stores.shared;
  if (shared) expect([cluster.stores.database, cluster.stores.objects]).toEqual(["postgres", "s3"]);
  await page.goto("/#/admin");
  await openAdminPage(page, "Account", "Cluster");
  await expect(page.getByRole("heading", { name: "Cluster", exact: true, level: 1 })).toBeVisible();

  const about = page.getByRole("table", { name: "This cluster" });
  await expect(about.getByRole("row").filter({ has: page.getByRole("rowheader", { name: "Cluster ID", exact: true }) })).toContainText(cluster.id);
  await expect(about.getByRole("row").filter({ has: page.getByRole("rowheader", { name: "Version", exact: true }) })).toContainText(cluster.version);
  await expect(about.getByRole("row").filter({ has: page.getByRole("rowheader", { name: "Authority fingerprint", exact: true }) })).toContainText(cluster.fingerprint);
  const stores = about.getByRole("row").filter({ has: page.getByRole("rowheader", { name: "Database and storage" }) });
  await expect(stores).toContainText(`${cluster.stores.database}, ${cluster.stores.objects}`);
  await expect(stores).toContainText(shared ? "Shared by every machine" : "One machine only");
  await expect(page.getByText("No machine has joined yet.", { exact: false })).toBeVisible();
  await expect(page.getByText("No join tokens yet.")).toBeVisible();

  await page.getByRole("button", { name: "Make a join token" }).click();
  const dialog = page.getByRole("dialog", { name: "Make a join token" });
  const storeRoles = ["api", "collab", "worker", "search", "live"];
  for (const role of storeRoles) await expect(dialog.getByRole("checkbox", { name: role, exact: true })).toBeEnabled({ enabled: shared });
  await expect(dialog.getByText("Requires shared PostgreSQL, object storage and Redis")).toHaveCount(shared ? 0 : storeRoles.length);
  await expect(dialog.getByRole("button", { name: "Make token" })).toBeDisabled();
  await dialog.getByRole("checkbox", { name: "media", exact: true }).check();
  await dialog.getByRole("textbox", { name: "Note" }).fill("The media machine");
  await dialog.getByRole("button", { name: "Make token" }).click();
  const command = dialog.getByRole("textbox", { name: "Command to join" });
  await expect(command).toHaveValue(new RegExp(`^ows join \\S+ --token owj_${cluster.id}\\.[A-Za-z0-9_-]+\\.${cluster.fingerprint} --roles media$`));
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toBeHidden();

  const tokens = page.getByRole("table", { name: "Join tokens" });
  const row = tokens.getByRole("row").filter({ hasText: "The media machine" });
  await expect(row).toContainText("media");
  await expect(row).toContainText("Usable");
  // The token itself is not shown again.
  await expect(page.getByText(/owj_/)).toHaveCount(0);
  await row.getByRole("button", { name: "Revoke the token for media" }).click();
  await expect(row).toContainText("Revoked");
  await expect(row.getByRole("button", { name: "Revoke the token for media" })).toHaveCount(0);
  await row.locator(".pc-trigger").hover();
  await expect(row.locator(".pc-popup")).toBeInViewport();
});

test("the cluster page fits a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/admin/p/console.cluster");
  await expect(page.getByRole("heading", { name: "Cluster", exact: true, level: 1 })).toBeVisible();
  await expect(page.getByRole("button", { name: "Make a join token" })).toBeVisible();
  // Wide tables scroll inside their section rather than widening the page.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
});
