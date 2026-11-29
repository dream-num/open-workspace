import { expect, test, type Page } from "@playwright/test";
import { firstDayInbox } from "../../support/first-day-inbox.ts";
import { freshServer, makeAdministrator, WITH_AI } from "../../support/first-run.ts";

const size = 10_000;
const alice = "alice@openworkspace.test", bob = "bob@openworkspace.test";
const core = "urn:ietf:params:jmap:core", mail = "urn:ietf:params:jmap:mail";

/** Populate only the disposable test instance, through the provider's own protocol. */
async function fillInbox(provider: { url: string; secret: string }, address: string) {
  const headers = { authorization: "Basic " + Buffer.from(address + "%admin:" + provider.secret).toString("base64"), "content-type": "application/json" };
  const session = await fetch(provider.url + "/.well-known/jmap", { headers });
  expect(session.status).toBe(200);
  const { primaryAccounts, capabilities, apiUrl } = await session.json();
  const accountId = primaryAccounts[mail];
  async function method(name: string, input: object) {
    const response = await fetch(provider.url + new URL(apiUrl).pathname, {
      method: "POST", headers, body: JSON.stringify({ using: [core, mail], methodCalls: [[name, { accountId, ...input }, "result"]] }),
    });
    expect(response.status).toBe(200);
    const { methodResponses: [[returned, result]] } = await response.json();
    expect(returned, JSON.stringify(result.type)).toBe(name);
    return result;
  }
  const { list } = await method("Mailbox/get", { ids: null, properties: ["id", "role", "totalEmails"] });
  const inbox = list.find((folder: { role?: string }) => folder.role === "inbox");
  // Installation can already have delivered its demonstration message.
  expect(inbox.totalEmails).toBeLessThan(size);
  const batch = Math.min(200, capabilities[core].maxObjectsInSet);
  expect(batch).toBeGreaterThan(0);
  for (let start = inbox.totalEmails; start < size; start += batch) {
    const create = Object.fromEntries(Array.from({ length: Math.min(size - start, batch) }, (_, index) => {
      const id = start + index + 1;
      return ["message" + id, {
        mailboxIds: { [inbox.id]: true }, keywords: {}, messageId: [id + "." + address],
        from: [{ email: "postmaster@openworkspace.test" }], to: [{ email: address }], subject: address + " message " + id,
        textBody: [{ partId: "text", type: "text/plain" }], bodyValues: { text: { value: "Synthetic mailbox performance sample " + id } },
      }];
    }));
    const { created, notCreated } = await method("Email/set", { create });
    expect(notCreated ?? {}).toEqual({});
    expect(Object.keys(created)).toHaveLength(Object.keys(create).length);
  }
  const query = await method("Email/query", { filter: { inMailbox: inbox.id }, calculateTotal: true, limit: 1 });
  expect(query.total).toBe(size);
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
    resolve(Math.round(performance.now() - selected));
  }))));
}

test("MAIL-090: opening and switching 10,000-message inboxes each show the new first page within one second", async ({ page, browser }, info) => {
  test.setTimeout(600_000);
  expect(process.env.WORKSPACE_TEST_STALWART).toBe("1");
  const site = await freshServer(WITH_AI, "embedded");
  let provider: Awaited<ReturnType<typeof firstDayInbox>> | undefined;
  try {
    await page.goto(site.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();
    provider = await firstDayInbox();
    for (const [key, value] of [["mail.stalwart.mode", "test"], ["mail.stalwart.url", provider.url], ["mail.stalwart.secret", provider.secret]]) {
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
