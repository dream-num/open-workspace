import { expect, test, type Page } from "@playwright/test";
import { firstDayInbox } from "../../support/first-day-inbox.ts";
import { freshServer, makeAdministrator, WITH_AI } from "../../support/first-run.ts";

const size = 10_000;
const alice = "alice@openworkspace.test", bob = "bob@openworkspace.test";

/** Populate only the disposable test instance, through the native mail internal API. */
async function fillInbox(provider: { url: string; secret: string }, address: string) {
  const base = provider.url.replace(/\/+$/, "");
  const headers = {
    accept: "application/json",
    authorization: `Bearer ${provider.secret}`,
    "content-type": "application/json",
    "x-workspace-id": "default",
  };
  const listed = await fetch(`${base}/internal/v1/mailboxes?workspaceId=default&address=${encodeURIComponent(address)}`, { headers });
  expect(listed.status).toBe(200);
  const { mailboxes } = await listed.json() as { mailboxes: { id: string; status: string }[] };
  const mbx = mailboxes.find((m) => m.status === "active") ?? mailboxes[0];
  expect(mbx).toBeTruthy();

  const foldersRes = await fetch(`${base}/internal/v1/mailboxes/${encodeURIComponent(mbx.id)}/folders`, { headers });
  expect(foldersRes.status).toBe(200);
  const { folders } = await foldersRes.json() as { folders: { role?: string | null; totalCount: number }[] };
  const inbox = folders.find((f) => f.role === "inbox");
  expect(inbox).toBeTruthy();
  // Installation can already have delivered its demonstration message.
  expect(inbox!.totalCount).toBeLessThan(size);

  const batch = 50;
  for (let start = inbox!.totalCount; start < size; start += batch) {
    const count = Math.min(size - start, batch);
    await Promise.all(Array.from({ length: count }, async (_, index) => {
      const id = start + index + 1;
      const raw = [
        "From: postmaster@openworkspace.test",
        `To: ${address}`,
        `Subject: ${address} message ${id}`,
        `Message-ID: <${id}.${address}>`,
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=UTF-8",
        "",
        `Synthetic mailbox performance sample ${id}`,
      ].join("\r\n");
      const imported = await fetch(`${base}/internal/v1/mailboxes/${encodeURIComponent(mbx.id)}/import`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          folderRole: "inbox",
          rawBytesBase64: Buffer.from(raw, "utf8").toString("base64"),
          flags: [],
        }),
      });
      expect(imported.status).toBe(200);
      const receipt = await imported.json() as { duplicate: boolean; imapUid: number };
      expect(receipt.duplicate).toBe(false);
      expect(receipt.imapUid).toBeGreaterThan(0);
    }));
  }
  const query = await fetch(`${base}/internal/v1/mailboxes/${encodeURIComponent(mbx.id)}/search?folder=inbox&limit=1`, { headers });
  expect(query.status).toBe(200);
  const { total } = await query.json() as { total: number };
  expect(total).toBe(size);
}

/** Include rendering time and reject stale rows left on screen by the previous mailbox. */
async function pageTime(page: Page, address: string) {
  const shown = await page.waitForFunction(expected => {
    const rows = document.querySelectorAll('[aria-label="Messages"] li a');
    if (rows.length !== 50 || !Array.from(rows).every(row => row.textContent?.includes(expected + " message "))) return false;
    const first = rows[0].getBoundingClientRect();
    return first.width > 0 && first.height > 0 && first.bottom > 0 && first.top < innerHeight;
  }, address);
  await shown.dispose();
  return page.evaluate(() => new Promise<number>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
    const selected = performance.getEntriesByName("select-mailbox").at(-1)?.startTime ?? 0;
    resolve(performance.now() - selected);
  }))));
}

test("MAIL-090: opening and switching 10,000-message inboxes each show the new first page within one second", async ({ page, browser }, info) => {
  test.setTimeout(600_000);
  expect(process.env.WORKSPACE_TEST_NATIVE_MAIL).toBe("1");
  const site = await freshServer(WITH_AI, "embedded");
  let provider: Awaited<ReturnType<typeof firstDayInbox>> | undefined;
  try {
    await page.goto(site.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();
    provider = await firstDayInbox();
    for (const [key, value] of [["mail.native.mode", "test"], ["mail.native.url", provider.url], ["mail.native.secret", provider.secret]]) {
      const answer = await page.request.post(site.origin + "/workspace-api/capabilities/admin.setting.change", { data: { key, value, expectedVersion: 0 } });
      expect(answer.status()).toBe(200);
    }
    for (const address of [alice, bob]) await fillInbox(provider, address);
    const session = await page.context().storageState();
    const samples: { open: number; switchToBob: number; switchToAlice: number }[] = [];
    for (let run = 0; run < 3; run++) {
      const context = await browser.newContext({ storageState: session, viewport: { width: 1440, height: 900 } });
      try {
        const reader = await context.newPage();
        await reader.goto(site.origin + "/#/mail", { waitUntil: "commit" });
        const open = await pageTime(reader, alice);
        async function select(from: string, to: string) {
          await reader.getByRole("button", { name: "Mailbox: " + from }).click();
          const option = reader.getByRole("menuitemradio", { name: new RegExp(to.replaceAll(".", "\\.")) });
          await option.evaluate(node => node.addEventListener("click", () => performance.mark("select-mailbox"), { capture: true, once: true }));
          await option.click();
          return pageTime(reader, to);
        }
        const switchToBob = await select(alice, bob);
        const switchToAlice = await select(bob, alice);
        samples.push({ open, switchToBob, switchToAlice });
      } finally { await context.close(); }
    }
    const result = { database: process.env.WORKSPACE_DATABASE ?? "sqlite", chrome: browser.version(), messagesPerInbox: size, milliseconds: samples };
    console.log("MAIL-090", JSON.stringify(result));
    await info.attach("mail-inbox-timings", { body: JSON.stringify(result, null, 2), contentType: "application/json" });
    for (const sample of samples) for (const [action, ms] of Object.entries(sample)) expect(ms, action).toBeLessThanOrEqual(1000);
  } finally {
    try { await provider?.stop(); } finally { await site.stop(); }
  }
});
