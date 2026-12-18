import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { api, call, closeAccounts, PAGE, prepareAccounts, remove, visit } from "./support/accounts";
import { turnOff, turnOnWithDefaults } from "./support/features";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { SERVER } from "./support/workspace";

/*
 * "Agent changes need review" (AP5; AGP-050 to AGP-053), on the server with accounts, as a document's owner sees it
 * in File › Agent changes: the entry disabled with the reason until the organization offers worktrees, the review of a
 * submitted worktree with the document as merging would leave it in a read-only editor beside what merging changes,
 * at 1440×900 and 390×844, disabled with the reason for an editor who may not review it, Open disabled with the reason
 * for a reader who may not edit, and the page a browser agent works in with its app's token. A Copilot run, the person's
 * own agent, goes through the same review on the server without accounts. What programs see, every kind of document
 * included, is tested with the server (apps/api/src/agent-review.test.ts, agent-review-copilot.test.ts).
 */

const OFFERED = "features.worktree.enabled";
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const A3 = { x: 76, y: 81 };
interface Listed { key: string; own?: { version: number } }
interface Worktree { id: string; state: string; written: { by: { kind: string; name: string } }; pendingChangeId?: string }

let accounts: Page[];
test.beforeAll(async ({ browser }) => { accounts = await prepareAccounts(browser, "Grace Hopper"); });
test.afterAll(async () => { await closeAccounts(accounts ?? []); });

/** File › Agent changes, from the menu bar on a desktop and from More actions on a phone. */
async function reviewEntry(page: Page) {
  if ((page.viewportSize()?.width ?? DESKTOP.width) < 600) {
    await page.getByRole("button", { name: "More actions", exact: true }).click();
    return page.getByRole("button", { name: "Agent changes", exact: true });
  }
  await page.getByRole("menubar").getByRole("menuitem", { name: "File", exact: true }).click();
  return page.getByRole("menuitem", { name: "Agent changes", exact: true });
}
async function openReview(page: Page) {
  await (await reviewEntry(page)).click();
  const dialog = page.getByRole("dialog", { name: "Agent changes" });
  await expect(dialog.getByLabel("Agent changes need review", { exact: true })).toBeVisible();
  return dialog;
}
/** Offers worktrees in the organization for the time of `work`, then puts the switch back to what it inherits. */
async function offering(change: (id: string, input: object) => Promise<unknown>, work: () => Promise<void>) {
  const version = ((await change("admin.setting.list", { scope: "organization" })) as Listed[]).find((setting) => setting.key === OFFERED)?.own?.version ?? 0;
  await change("admin.setting.change", { key: OFFERED, value: true, expectedVersion: version });
  try { await work(); } finally { await change("admin.setting.change", { key: OFFERED, expectedVersion: version + 1 }); }
}
const asHedy = (hedy: Page) => (id: string, input: object) => call(hedy, id, input);

/** A service account Hedy lets edit `file`, and its token: the organization's agent. */
async function serviceAgent(hedy: Page, file: string, name: string) {
  const issued = await call<{ account: { id: string }; credential: { secret: string } }>(hedy, "identity.serviceaccount.create",
    { name, purpose: "Keeps the prices of the quotes up to date", responsible: (await (await hedy.request.get(api("session"))).json()).principal.user.id });
  await call(hedy, "drive.access.grant", { id: file, subject: { kind: "user", id: issued.account.id }, role: "editor" });
  const { access_token: token } = await (await hedy.request.post(api("oauth/token"), {
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    data: new URLSearchParams({ grant_type: "client_credentials", client_id: issued.account.id, client_secret: issued.credential.secret }).toString(),
  })).json() as { access_token: string };
  const as = (id: string, input: object) => hedy.request.post(api(`capabilities/${id}`), { data: input, headers: { Authorization: `Bearer ${token}`, Cookie: "" } });
  return { token, as };
}

/** The review's measured styles, for docs/ui/editor.md, attached to the run. */
async function measure(page: Page, name: string) {
  const measured = await page.locator(".office-merge").evaluate((dialog) => {
    const box = (element: Element | null) => element && (({ x, y, width, height }) => ({ x, y, width, height }))(element.getBoundingClientRect());
    const style = getComputedStyle(dialog);
    return {
      dialog: box(dialog), padding: style.padding, radius: style.borderRadius, background: style.backgroundColor,
      editor: box(dialog.querySelector(".office-merge-editor")), side: box(dialog.querySelector(".office-merge-side")),
      title: getComputedStyle(dialog.querySelector("h2")!).font, list: getComputedStyle(dialog.querySelector(".office-merge-side")!).font,
    };
  });
  await test.info().attach(`${name}.json`, { contentType: "application/json", body: JSON.stringify(measured, null, 2) });
  // Also in the run's log, where the measures are read when the report cannot be fetched.
  console.log(`MEASURED ${name} ${JSON.stringify(measured)}`);
  await test.info().attach(`${name}.png`, { contentType: "image/png", body: await page.screenshot() });
  return measured;
}

test("File › Agent changes is disabled with the reason until the organization offers worktrees (AGP-050)", async () => {
  test.setTimeout(120_000);
  const [hedy] = accounts;
  const quote = (await call<{ id: string }>(hedy, "office.document.create", { kind: "sheet", name: `Quote ${Date.now()}`, rows: [["Item", "Price"], ["Desk", 100]] })).id;
  try {
    await hedy.setViewportSize(DESKTOP);
    await visit(hedy, `#/file/${quote}`);
    // Until the organization offers worktrees, the entry says so where it stands.
    await expect(hedy.locator(".univer-host canvas").first()).toBeVisible({ timeout: 30_000 });
    await expect(async () => {
      const entry = await reviewEntry(hedy);
      try {
        await expect(entry).toBeDisabled({ timeout: 1_000 });
        await expect(entry).toHaveAttribute("title", /Your organization does not offer this/, { timeout: 1_000 });
      } finally { await hedy.keyboard.press("Escape"); }
    }).toPass({ timeout: 20_000 });

    await offering(asHedy(hedy), async () => {
      // Offered, the entry opens the setting, which the owner may turn on; a PDF says why it cannot have it.
      await visit(hedy, `#/file/${quote}`);
      const dialog = await openReview(hedy);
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

for (const [form, size] of [["desktop", DESKTOP], ["phone", PHONE]] as const) {
  test(`on a ${form}, the reviewer sees the document as merging would leave it, beside what it changes, and merges it (AGP-AT-04)`, async () => {
    test.setTimeout(180_000);
    const [hedy, grace] = accounts;
    const stamp = Date.now();
    const quote = (await call<{ id: string }>(hedy, "office.document.create", { kind: "sheet", name: `Quote ${stamp}`, rows: [["Item", "Price"], ["Desk", 100]] })).id;
    const values = async () => JSON.stringify((await call<{ values: unknown[][] }>(hedy, "office.sheet.read", { id: quote })).values);
    try {
      const agent = await serviceAgent(hedy, quote, `Pricing ${stamp}`);
      await offering(asHedy(hedy), async () => {
        await call(hedy, "office.review.update", { id: quote, expectedVersion: 0, enabled: true });

        // The agent's change is kept apart; Hedy goes on writing the quote, and the agent submits.
        expect((await agent.as("office.sheet.write", { id: quote, cell: "A3", rows: [["Lamp", 40]] })).ok()).toBe(true);
        await call(hedy, "office.sheet.write", { id: quote, cell: "A4", rows: [["Chair", 70]] });
        expect(await values()).not.toContain("Lamp");
        const [worktree] = await call<Worktree[]>(hedy, "office.worktree.list", { id: quote });
        const graceId: string = (await (await grace.request.get(api("session"))).json()).principal.user.id;
        if (form === "desktop") {
          // Grace may only read the quote: she sees that the agent is writing a worktree, not what it holds, and is
          // told why she cannot open it (the owner, 2026-11-28).
          await call(hedy, "drive.access.grant", { id: quote, subject: { kind: "user", id: graceId }, role: "viewer" });
          await grace.setViewportSize(DESKTOP);
          await visit(grace, `#/file/${quote}`);
          const writing = (await openReview(grace)).getByRole("row", { name: /Being written/ });
          const closed = writing.getByRole("button", { name: "Open", exact: true });
          await expect(closed).toBeDisabled();
          await expect(closed).toHaveAccessibleDescription(/^Only those who may edit the document, its reviewers and the agent that wrote it open a worktree/);
          await visit(grace, "#/files");
        }
        expect((await agent.as("office.worktree.submit", { id: quote, worktree: worktree.id })).ok()).toBe(true);
        expect((await agent.as("office.worktree.merge", { id: quote, worktree: worktree.id })).status()).toBe(403);

        if (form === "desktop") {
          // Grace may edit the quote and is not among its reviewers: she sees that the agent's changes wait for review,
          // not what merging them would make, and is told why (the owner, 2026-11-28).
          await call(hedy, "drive.access.grant", { id: quote, subject: { kind: "user", id: graceId }, role: "editor" });
          await grace.setViewportSize(DESKTOP);
          await visit(grace, `#/file/${quote}`);
          const waiting = (await openReview(grace)).getByRole("row", { name: /Submitted for review/ });
          const hidden = waiting.getByRole("button", { name: "Review changes", exact: true });
          await expect(hidden).toBeDisabled();
          await expect(hidden).toHaveAccessibleDescription(/^Only the document's owner, whoever manages it and its reviewers/);
          await expect(waiting).toContainText("since it holds changes nobody has merged yet");
          await visit(grace, "#/files");
        }

        await hedy.setViewportSize(size);
        await visit(hedy, `#/file/${quote}`);
        const list = await openReview(hedy);
        const row = list.getByRole("row", { name: /Submitted for review/ });
        await expect(row).toContainText(`Pricing ${stamp}`);
        await row.getByRole("button", { name: "Review changes", exact: true }).click();

        // The review: the SDK's merge of the agent's lamp over Hedy's chair, in a read-only editor, and the list of
        // what merging changes beside it, with nothing changed yet.
        const review = hedy.getByRole("dialog", { name: "Review agent changes" });
        await expect(review.getByText(/changes are applied over what people wrote meanwhile/)).toBeVisible({ timeout: 30_000 });
        // The canvas that draws the sheet: an editor also holds hidden ones, such as its cell editor's.
        await expect(review.locator(".office-merge-editor canvas:visible").first()).toBeVisible();
        if (form === "desktop") {
          await review.locator('canvas[id^="univer-sheet-main-canvas_"]').click({ position: A3 });
          await hedy.keyboard.press("X");
          await hedy.keyboard.press("ArrowRight");
          await expect(review.locator('[data-u-comp="defined-name"] input')).toHaveValue("B3");
          await expect(hedy.getByRole("dialog").filter({ hasText: "you do not have edit permission" })).toHaveCount(0);
        }
        const changes = review.getByRole("table", { name: "What merging changes" });
        const lamp = changes.getByRole("row", { name: /A3/ });
        await expect(lamp).toContainText("Lamp");
        await lamp.scrollIntoViewIfNeeded();
        await expect(lamp).toBeInViewport({ ratio: 0.6 });
        await expect(changes.getByRole("row", { name: /B3/ })).toContainText("40");
        await expect(changes.getByRole("row", { name: /A4/ })).toHaveCount(0);
        expect(await values()).not.toContain("Lamp");
        const measured = await measure(hedy, `agent-review-${form}`);
        expect(measured.dialog!.width).toBeLessThanOrEqual(size.width);
        expect(measured.dialog!.x).toBeGreaterThanOrEqual(0);

        // Merged from the review: the list shows who merged it, and the quote has both lines.
        await review.getByRole("button", { name: "Merge", exact: true }).click();
        const back = hedy.getByRole("dialog", { name: "Agent changes" });
        await expect(back.getByRole("row", { name: /^Merged\b/ })).toContainText("Hedy Lamarr");
        expect(await values()).toContain("Lamp");
        expect(await values()).toContain("Chair");
      });
    } finally {
      await hedy.setViewportSize(DESKTOP);
      await remove(hedy, quote);
    }
  });
}

test("a browser agent's page asks for its session with the app's token: what it types lands in the agent's worktree, not in the document (AGP-053)", async () => {
  test.setTimeout(180_000);
  const [hedy] = accounts;
  const stamp = Date.now();
  const quote = (await call<{ id: string }>(hedy, "office.document.create", { kind: "sheet", name: `Quote ${stamp}`, rows: [["Item", "Price"], ["Desk", 100]] })).id;
  try {
    const agent = await serviceAgent(hedy, quote, `Browser agent ${stamp}`);
    await call(hedy, "office.part.protect", { file: quote, range: "A1:B1", name: "Headings" });
    await offering(asHedy(hedy), async () => {
      await call(hedy, "office.review.update", { id: quote, expectedVersion: 0, enabled: true });
      // The agent asks where to send its browser, and opens that page in Hedy's browser with its own token.
      const opened = await (await agent.as("office.worktree.open", { id: quote })).json() as { id: string; page: string };
      expect(opened.page).toBe(`#/file/${quote}/agent`);
      await hedy.setViewportSize(DESKTOP);
      // It moves there from a page of the workspace without loading another: the token leaves the address before the
      // shell reads it, so neither the address, nor its history entry, nor a copied link holds it.
      await visit(hedy, "#/files");
      await expect(hedy.getByRole("button", { name: /^Account: Hedy Lamarr/ })).toBeVisible();
      await hedy.evaluate((hash) => { window.location.hash = hash; }, `${opened.page}?token=${encodeURIComponent(agent.token)}`);
      await expect.poll(() => hedy.url()).toBe(`${PAGE}/${opened.page}`);
      expect(await hedy.evaluate(() => window.location.href)).not.toContain(agent.token);
      const canvas = hedy.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]');
      await expect(canvas).toBeVisible({ timeout: 30_000 });
      // The page says whom it works as, and leaves the person's own actions to the person.
      await expect(hedy.getByRole("status").filter({ hasText: `Working as Browser agent ${stamp}` })).toBeVisible();
      await hedy.getByRole("menubar").getByRole("menuitem", { name: "File", exact: true }).click();
      for (const name of ["Agent changes", "Settings"]) {
        const entry = hedy.getByRole("menuitem", { name, exact: true });
        await expect(entry).toBeDisabled();
        await expect(entry).toHaveAttribute("title", /This page works for an app/);
      }
      await hedy.keyboard.press("Escape");
      expect(hedy.url()).not.toContain(agent.token);
      // Proposing a change to a protected heading must not interrupt editing the draft.
      await canvas.click({ position: { x: 76, y: 35 } });
      await hedy.keyboard.press("X");
      await hedy.keyboard.press("ArrowDown");
      await expect(hedy.locator('.univer-host [data-u-comp="defined-name"] input')).toHaveValue("A2");
      await expect(hedy.getByRole("dialog")).toHaveCount(0);
      await canvas.click({ position: A3 });
      await hedy.keyboard.type("Vase");
      await hedy.keyboard.press("Enter");

      // The draft can hold proposals. The main document keeps its protected heading and original rows.
      await expect.poll(async () => (await (await agent.as("office.sheet.read", { id: quote, range: "A3" })).json()).values,
        { timeout: 30_000 }).toEqual([["Vase"]]);
      const main = await call<{ values: unknown[][] }>(hedy, "office.sheet.read", { id: quote });
      expect(main.values).toEqual([["Item", "Price"], ["Desk", 100]]);
      const listed = await call<Worktree[]>(hedy, "office.worktree.list", { id: quote });
      expect(listed.map((entry) => [entry.id, entry.written.by.kind, entry.state])).toEqual([[opened.id, "service", "written"]]);
    });
  } finally {
    await remove(hedy, quote);
  }
});

/* Copilot, the person's own Workspace Agent, on the server without accounts. */

async function local(request: APIRequestContext, id: string, input: object = {}) {
  const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input, timeout: 45_000 });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json();
}

test("a Copilot run's edit lands in its agent's worktree, and the person merges it from the review (AGP-AT-04)", async ({ page, request }) => {
  test.setTimeout(180_000);
  const stub = await startModelStub();
  const script = (responses: object[]) =>
    fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "gpt-4.1", responses }) });
  const made = await local(request, "models.connection.create", { preset: "openai-compatible", name: "Review stand-in", address: stub.url, key: STUB_KEY });
  const quote = (await local(request, "office.document.create", { kind: "sheet", name: `Quote ${Date.now()}`, rows: [["Item", "Price"], ["Desk", 100]] })).id as string;
  const values = async () => JSON.stringify((await local(request, "office.sheet.read", { id: quote })).values);
  try {
    await local(request, "models.connection.test", { id: made.id });
    await local(request, "models.default.set", { kind: "chat", model: { connection: made.id, model: "gpt-4.1" } });
    await turnOnWithDefaults((id, input) => local(request, id, input), ["copilot.assistant"]);
    await offering((id, input) => local(request, id, input), async () => {
      const sheet = { schemaVersion: 1, contextId: `quote-${Date.now()}`, workspaceId: "default", moduleId: "office", surfaceId: `sheet:${quote}`, capturedAt: Date.now(),
        providerId: "office.sheet", resources: [{ workspace: "default", type: "drive.file", id: quote }] };
      const ran = async (prompt: string) => {
        const started = await local(request, "copilot.run.start", { prompt, context: sheet });
        let run: { state: string; steps: { capability: string; outcome: string }[] } | undefined;
        await expect.poll(async () => {
          run = (await local(request, "copilot.run.read", { id: started.id })).run;
          return run!.state;
        }, { timeout: 60_000 }).toMatch(/^(done|failed|cancelled)$/);
        return run!;
      };
      // Direct edits are compared at the attributed pair even after someone else edits the file.
      await script([
        { toolCalls: [{ name: "office_sheet_write", arguments: { id: quote, cell: "B2", rows: [[125]] } }] },
        { text: "Updated the price." },
      ]);
      expect((await ran("Update the desk price to 125.")).state).toBe("done");
      await page.goto("/#/agent");
      const edit = page.locator("[data-direct-edit-id]").filter({ hasText: "Quote " }).first();
      const compare = edit.getByRole("button", { name: "Compare changes" });
      await expect(compare).toBeVisible({ timeout: 20000 });
      await local(request, "office.sheet.write", { id: quote, cell: "B2", rows: [[130]] });
      await compare.click();
      const direct = page.getByRole("dialog", { name: "Compare versions" });
      await expect(direct.getByTestId("readonly-workbook-view")).toHaveCount(2, { timeout: 30000 });
      await expect(direct.getByRole("combobox", { name: "Compare with" })).toHaveCount(0);
      await expect(direct.getByRole("button", { name: /Confirm merge|Reject|Ask for changes/ })).toHaveCount(0);
      await direct.getByRole("button", { name: /^B2\b/ }).click();
      await expect(direct.getByTestId("base-workbook-diff-fx-text")).toHaveText("100");
      await expect(direct.getByTestId("target-workbook-diff-fx-text")).toHaveText("125");
      await direct.getByRole("button", { name: "Close", exact: true }).click();
      expect(await values()).toContain("130");

      await local(request, "office.review.update", { id: quote, expectedVersion: 0, enabled: true });
      await script([
        { toolCalls: [{ name: "office_sheet_write", arguments: { id: quote, cell: "A3", rows: [["Lamp", 40, "=B3*2"]] } }] },
        { text: "Added, for your review." },
      ]);
      expect((await ran("Add a lamp at 40.")).steps.map((step) => step.outcome)).toEqual(["done"]);
      expect(await values()).not.toContain("Lamp");
      const [worktree] = await local(request, "office.worktree.list", { id: quote }) as Worktree[];
      await script([
        { toolCalls: [{ name: "office_worktree_submit", arguments: { id: quote, worktree: worktree.id } }] },
        { toolCalls: [{ name: "office_worktree_merge", arguments: { id: quote, worktree: worktree.id } }] },
        { text: "Submitted." },
      ]);
      expect((await ran("Submit it, then merge it.")).steps.map((step) => [step.capability, step.outcome]))
        .toEqual([["office.worktree.submit", "done"], ["office.worktree.merge", "failed"]]);

      // A stale edited confirmation must not rewrite the submitted draft before refusing the merge.
      const preview = async () => (await local(request, "copilot.pendingchange.get", {
        id: worktree.pendingChangeId, includePreview: true,
      })).preview;
      const before = await preview();
      const stale = await request.post(`${SERVER}/workspace-api/capabilities/copilot.pendingchange.confirm`, {
        data: { id: worktree.pendingChangeId, editedSnapshot: before.beforeSnapshot, expectedRevision: before.revision + 1 },
      });
      expect(stale.status()).toBe(409);
      expect((await preview()).afterSnapshot).toEqual(before.afterSnapshot);

      await page.setViewportSize(DESKTOP);
      await page.goto(`/#/file/${quote}`);
      const list = await openReview(page);
      await list.getByRole("row", { name: /Submitted for review/ }).getByRole("button", { name: "Review changes", exact: true }).click();
      const review = page.getByRole("dialog", { name: "Review agent changes" });
      await expect(review.getByText(/These changes fit the document/)).toBeVisible({ timeout: 30_000 });
      await expect(review.getByRole("table", { name: "What merging changes" }).getByRole("row", { name: /A3/ })).toContainText("Lamp");
      await review.getByRole("button", { name: /Reject change at .*B3/ }).click();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await review.getByRole("button", { name: "Compare versions" }).click();
      const comparison = page.getByRole("dialog", { name: "Compare versions" });
      await expect(comparison.getByTestId("readonly-workbook-view")).toHaveCount(2, { timeout: 30000 });
      await expect(comparison.getByRole("button", { name: /Value.*40/ })).toHaveCount(0);
      await expect(comparison.getByText("Excluded changes · 1")).toBeVisible();
      const formulas = comparison.getByRole("button", { name: "Show formulas" });
      await expect(formulas).toBeDisabled();
      await expect(formulas).toHaveAttribute("aria-pressed", "true");
      await comparison.getByRole("button", { name: /Formula.*=B3\*2/ }).first().click();
      await expect(comparison.getByTestId("target-workbook-diff-fx-text")).toContainText("=B3*2");
      await comparison.getByRole("button", { name: /Value.*Lamp/ }).click();
      await expect(comparison.getByTestId("target-workbook-diff-fx-text")).toHaveText("Lamp");
      await comparison.getByRole("button", { name: "Reject", exact: true }).click();
      await expect(comparison.getByRole("button", { name: "Discard", exact: true })).toBeVisible();
      await comparison.getByRole("button", { name: "Cancel" }).click();
      await comparison.getByRole("button", { name: "Ask for changes" }).click();
      await expect(comparison.getByRole("button", { name: "Send feedback" })).toBeDisabled();
      const feedback = comparison.getByRole("textbox", { name: "Revision instructions" });
      await feedback.fill("Recheck the price");
      for (const size of [PHONE, DESKTOP]) {
        await page.setViewportSize(size);
        await expect(page.locator("html")).toHaveAttribute("data-form-factor", size === PHONE ? "mobile" : "desktop");
        await expect(feedback).toHaveValue("Recheck the price");
        await expect(feedback).toBeFocused();
        await expect(comparison.getByRole("button", { name: /Value.*40/ })).toHaveCount(0);
        await expect(comparison.getByTestId("target-workbook-diff-fx-text")).toHaveText("Lamp");
      }
      await expect(comparison.getByRole("button", { name: "Send feedback" })).toBeEnabled();
      await comparison.getByRole("button", { name: "Cancel" }).click();
      await expect(comparison.getByText("Excluded changes · 1")).toBeVisible();
      expect(await values()).not.toContain("Lamp");
      await comparison.getByRole("button", { name: "Confirm merge" }).click();
      await expect(page.getByRole("dialog", { name: "Agent changes" }).getByRole("row", { name: /^Merged\b/ })).toBeVisible();
      expect(await values()).toContain("Lamp");
      expect(await values()).not.toContain("40");

      // Returning a later draft for revision and discarding it must leave the merged file alone.
      await page.goto("about:blank");
      await script([
        { toolCalls: [{ name: "office_sheet_write", arguments: { id: quote, cell: "B3", rows: [[55]] } }] },
        { text: "Proposed a price." },
      ]);
      expect((await ran("Propose a lamp price of 55.")).state).toBe("done");
      await page.goto(`/#/file/${quote}`);
      await openReview(page);
      const submit = async () => {
        await list.getByRole("button", { name: "Submit for review" }).click();
        await list.getByRole("button", { name: "Review changes", exact: true }).click();
        await review.getByRole("button", { name: "Compare versions" }).click();
        await expect(comparison.getByRole("button", { name: /Value.*55/ })).toBeVisible({ timeout: 30000 });
      };
      await submit();
      await comparison.getByRole("button", { name: "Ask for changes" }).click();
      const instructions = comparison.getByRole("textbox", { name: "Revision instructions" });
      await expect(instructions).toBeFocused();
      for (const pane of await comparison.getByTestId("readonly-workbook-view").all()) {
        await expect(pane.locator("canvas:visible").first()).toBeVisible({ timeout: 15000 });
      }
      await expect(instructions).toBeFocused();
      await page.keyboard.insertText("Look up the catalog price.");
      await expect(instructions).toHaveValue("Look up the catalog price.");
      await comparison.getByRole("button", { name: "Send feedback" }).click();
      await expect(list.getByText("Being written")).toBeVisible();
      await submit();
      await comparison.getByRole("button", { name: "Reject", exact: true }).click();
      await page.setViewportSize(PHONE);
      await expect(page.locator("html")).toHaveAttribute("data-form-factor", "mobile");
      await comparison.getByRole("button", { name: "Discard", exact: true }).click();
      await expect(list.getByText("Discarded", { exact: true })).toBeVisible();
      await list.getByRole("button", { name: "Close", exact: true }).last().click();
      await expect(page.getByRole("button", { name: "More actions", exact: true })).toBeVisible({ timeout: 30000 });
      expect(await values()).not.toContain("55");
      expect(errors).toEqual([]);
    });
  } finally {
    await turnOff((id, input) => local(request, id, input), ["copilot.assistant"]);
    await request.post(`${SERVER}/workspace-api/capabilities/models.connection.remove`, { data: { id: made.id } });
    await stub.close();
  }
});

test("BP60 Part N: pending changes panel one-click confirm, high-impact detail gate (desktop & phone), and Admin pending safety tab", async () => {
  test.setTimeout(180_000);
  const [hedy] = accounts;
  const stamp = Date.now();
  const quote = (await call<{ id: string }>(hedy, "office.document.create", {
    kind: "sheet",
    name: `PartN ${stamp}`,
    rows: [["Item", "Price"], ["Desk", 100]],
  })).id;
  const values = async () => JSON.stringify((await call<{ values: unknown[][] }>(hedy, "office.sheet.read", { id: quote })).values);
  try {
    const agent = await serviceAgent(hedy, quote, `Autobot ${stamp}`);
    await offering(asHedy(hedy), async () => {
      // Strict doc setting stays OFF: under Part N defaults, autonomous/service-account edits still go to a worktree & Pending Changes!
      expect((await agent.as("office.sheet.write", { id: quote, cell: "A3", rows: [["Lamp", 40]] })).ok()).toBe(true);
      expect(await values()).not.toContain("Lamp");

      // Desktop (1440×900): PendingChangesPanel on #/agent shows computed facts and lets one-click Confirm merge cleanly.
      await hedy.setViewportSize(DESKTOP);
      await visit(hedy, "#/agent");
      const pendingSection = hedy.getByRole("region", { name: "Pending changes" });
      await expect(pendingSection).toBeVisible({ timeout: 30_000 });
      const card = pendingSection.locator(".cp-pending-card").filter({ hasText: `PartN ${stamp}` }).first();
      await expect(card).toBeVisible({ timeout: 20_000 });
      await expect(card).toContainText("P1");
      await expect(card).toContainText(/cells? added/i);
      const confirmBtn = card.getByRole("button", { name: "Confirm", exact: true });
      await expect(confirmBtn).toBeEnabled();
      await confirmBtn.click();
      await expect.poll(values, { timeout: 20_000 }).toContain("Lamp");

      // High-impact change (deleting a sheet) on Phone (390×844): Confirm is disabled until View details is clicked!
      await call(hedy, "office.sheet.reshape", { id: quote, change: "add_sheet", name: "Archive" });
      expect((await agent.as("office.sheet.reshape", { id: quote, change: "delete_sheet", sheet: "Archive" })).ok()).toBe(true);
      await hedy.setViewportSize(PHONE);
      await visit(hedy, "#/agent");
      const highCard = hedy.getByRole("region", { name: "Pending changes" }).locator(".cp-pending-card").filter({ hasText: `PartN ${stamp}` }).first();
      await expect(highCard).toBeVisible({ timeout: 20_000 });
      await expect(highCard).toContainText(/1 sheet removed/i);
      await expect(highCard).toContainText("High-impact change: open View details before confirming.");
      const highConfirm = highCard.getByRole("button", { name: "Confirm", exact: true });
      await expect(highConfirm).toHaveCount(0);
      await highCard.getByRole("button", { name: "View details", exact: true }).click();
      await expect(highConfirm).toBeVisible({ timeout: 15_000 });
      await expect(highConfirm).toBeEnabled();
      await highConfirm.click();
      await expect(highCard).toBeHidden({ timeout: 20_000 });

      // Admin › Apps › Workspace Agent › Pending changes & safety tab renders settings, worktree storage, and prompt-injection flags.
      const stubConn = await call<{ id: string }>(hedy, "models.connection.create", {
        preset: "self-hosted",
        name: "Agent Review Stub",
        address: "http://127.0.0.1:1/v1",
        models: ["stub-chat"],
        private: true,
      });
      try {
        await hedy.setViewportSize(DESKTOP);
        await visit(hedy, "#/admin/p/copilot.agents/pending");
        await expect(hedy.getByRole("tab", { name: "Pending changes & safety", selected: true })).toBeVisible({ timeout: 20_000 });
        await expect(hedy.getByRole("heading", { name: "Initiation defaults & detail-review thresholds" })).toBeVisible();
        await expect(hedy.getByRole("heading", { name: "Worktree storage & staleness sweep" })).toBeVisible();
        await expect(hedy.getByRole("button", { name: "Run staleness sweep now", exact: true })).toBeVisible();
        await expect(hedy.getByRole("heading", { name: "Prompt-injection flags" })).toBeVisible();
      } finally {
        await call(hedy, "models.connection.remove", { id: stubConn.id }).catch(() => undefined);
      }
    });
  } finally {
    await hedy.setViewportSize(DESKTOP);
    await remove(hedy, quote);
  }
});
