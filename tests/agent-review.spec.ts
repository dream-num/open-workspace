import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, remove, visit } from "./support/accounts";

/*
 * "Agent changes need review" (AP5; AGP-050 to AGP-053), on the server with accounts, as a document's owner sees it
 * in File › Agent changes. What programs see, every kind of document included, is tested with the server
 * (apps/api/src/agent-review.test.ts).
 */

const OFFERED = "features.worktree.enabled";
interface Listed { key: string; own?: { version: number } }

let accounts: Page[];
test.beforeAll(async ({ browser }) => { accounts = await prepareAccounts(browser); });
test.afterAll(async () => { await closeAccounts(accounts ?? []); });

async function openReview(page: Page) {
  await page.getByRole("menubar").getByRole("menuitem", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: "Agent changes", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Agent changes" });
  await expect(dialog.getByLabel("Agent changes need review", { exact: true })).toBeVisible();
  return dialog;
}
/** Offers worktrees in Hedy's organization for the time of `work`, then puts the switch back to what it inherits. */
async function offering(hedy: Page, work: () => Promise<void>) {
  const version = (await call<Listed[]>(hedy, "admin.setting.list", { scope: "organization" })).find((setting) => setting.key === OFFERED)?.own?.version ?? 0;
  await call(hedy, "admin.setting.change", { key: OFFERED, value: true, expectedVersion: version });
  try { await work(); } finally { await call(hedy, "admin.setting.change", { key: OFFERED, expectedVersion: version + 1 }); }
}

test("File › Agent changes is off with the reason until the organization offers worktrees (AGP-050)", async () => {
  test.setTimeout(120_000);
  const [hedy] = accounts;
  const quote = (await call<{ id: string }>(hedy, "office.document.create", { kind: "sheet", name: `Quote ${Date.now()}`, rows: [["Item", "Price"], ["Desk", 100]] })).id;
  try {
    await hedy.setViewportSize({ width: 1440, height: 900 });
    await visit(hedy, `#/file/${quote}`);
    // Until the organization offers worktrees, the switch says so.
    let dialog = await openReview(hedy);
    const enabled = dialog.getByLabel("Agent changes need review", { exact: true });
    await expect(enabled).not.toBeChecked();
    await expect(enabled).toBeDisabled();
    await expect(enabled).toHaveAccessibleDescription(/your organization does not offer worktrees/);
    await expect(dialog.getByRole("heading", { name: "Worktrees of this document" })).toBeHidden();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();

    await offering(hedy, async () => {
      // Offered, the owner may turn it on; a PDF says why it cannot have it.
      dialog = await openReview(hedy);
      const offered = dialog.getByLabel("Agent changes need review", { exact: true });
      await expect(offered).not.toBeChecked();
      await expect(offered).toBeEnabled();
      await expect(dialog.getByRole("heading", { name: "Worktrees of this document" })).toBeVisible();
      await expect(dialog.getByText("No agent has written a worktree for this document yet.", { exact: true })).toBeVisible();
      await test.info().attach("agent-review", { contentType: "image/png", body: await dialog.screenshot() });
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
      const pdf = await hedy.request.post(api("files"), { data: { kind: "pdf", name: `Scan ${Date.now()}`, parentId: null } });
      const pdfId = (await pdf.json() as { id: string }).id;
      try {
        const setting = await call<{ limit?: { code: string } }>(hedy, "office.review.get", { id: pdfId });
        expect(setting.limit?.code).toBe("kind");
      } finally { await remove(hedy, pdfId); }
    });
  } finally {
    await remove(hedy, quote);
  }
});

test("the owner turns the setting on, an agent's change is not in the document until a reviewer merges it (AGP-AT-04)", async () => {
  test.setTimeout(180_000);
  const [hedy] = accounts;
  const stamp = Date.now();
  const quote = (await call<{ id: string }>(hedy, "office.document.create", { kind: "sheet", name: `Quote ${stamp}`, rows: [["Item", "Price"], ["Desk", 100]] })).id;
  const values = async () => JSON.stringify((await call<{ values: unknown[][] }>(hedy, "office.sheet.read", { id: quote })).values);
  try {
    // The organization's agent: a service account Hedy lets edit the quote.
    const issued = await call<{ account: { id: string }; credential: { secret: string } }>(hedy, "identity.serviceaccount.create",
      { name: `Pricing ${stamp}`, purpose: "Keeps the prices of the quotes up to date", responsible: (await (await hedy.request.get(api("session"))).json()).principal.user.id });
    await call(hedy, "drive.access.grant", { id: quote, subject: { kind: "user", id: issued.account.id }, role: "editor" });
    const token = await (await hedy.request.post(api("oauth/token"), {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      data: new URLSearchParams({ grant_type: "client_credentials", client_id: issued.account.id, client_secret: issued.credential.secret }).toString(),
    })).json() as { access_token: string };
    const asAgent = (id: string, input: object) => hedy.request.post(api(`capabilities/${id}`), { data: input, headers: { Authorization: `Bearer ${token.access_token}`, Cookie: "" } });

    await offering(hedy, async () => {
      await visit(hedy, `#/file/${quote}`);
      let dialog = await openReview(hedy);
      await dialog.getByLabel("Agent changes need review", { exact: true }).check();
      await expect(dialog.getByLabel("Agent changes need review", { exact: true })).toBeChecked();
      await dialog.getByRole("button", { name: "Close", exact: true }).click();

      // The agent's change is kept, and is not in the main document.
      expect((await asAgent("office.sheet.write", { id: quote, cell: "A3", rows: [["Lamp", 40]] })).ok()).toBe(true);
      expect(await values()).not.toContain("Lamp");
      const [worktree] = await call<{ id: string }[]>(hedy, "office.worktree.list", { id: quote });
      expect((await asAgent("office.worktree.submit", { id: quote, worktree: worktree.id })).ok()).toBe(true);
      expect((await asAgent("office.worktree.merge", { id: quote, worktree: worktree.id })).status()).toBe(403);

      // Hedy opens the agent's worktree in the editor beside it, then sees who wrote it and merges; now the document shows it.
      dialog = await openReview(hedy);
      await expect(dialog.getByRole("row", { name: /Submitted for review/ })).toBeVisible();
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
      dialog = await openReview(hedy);
      const row = dialog.getByRole("row", { name: /Submitted for review/ });
      await expect(row).toContainText(`Pricing ${stamp}`);
      await row.getByRole("button", { name: "Merge", exact: true }).click();
      // The header's "Merged by" column is not the worktree's state: the row is the one that starts with it.
      await expect(dialog.getByRole("row", { name: /^Merged\b/ })).toContainText("Hedy Lamarr");
      expect(await values()).toContain("Lamp");
    });
  } finally {
    await remove(hedy, quote);
  }
});
