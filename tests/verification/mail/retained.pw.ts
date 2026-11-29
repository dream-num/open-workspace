import { expect, test, type Page } from "@playwright/test";
import { stalwartClient } from "../../../modules/mail/server/providers/stalwart.ts";
import { firstDayInbox } from "../../support/first-day-inbox.ts";
import { freshServer, makeAdministrator, WITH_AI } from "../../support/first-run.ts";

const address = "bob@openworkspace.test", via = "alice@openworkspace.test";
const core = "urn:ietf:params:jmap:core", mail = "urn:ietf:params:jmap:mail", management = "urn:stalwart:jmap";

test("MAT-20: a successor opens the original account and its files read-only after the operator grants access", async ({ browser, page }, info) => {
  test.setTimeout(180_000);
  expect(process.env.WORKSPACE_TEST_STALWART).toBe("1");
  const site = await freshServer(WITH_AI, "embedded");
  let provider: Awaited<ReturnType<typeof firstDayInbox>> | undefined;
  const former = await browser.newPage(), successor = await browser.newPage();
  try {
    await page.goto(site.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: /A model that works|Your workspace is ready/ })).toBeVisible();
    const invoke = (who: Page, id: string, data: object = {}) => who.request.post(site.origin + "/workspace-api/capabilities/" + id, { data });
    async function call(who: Page, id: string, data: object = {}) {
      const response = await invoke(who, id, data);
      expect(response.status(), id).toBe(200);
      return response.json();
    }
    async function enroll(who: Page, name: string, email: string) {
      const { link } = await call(page, "organization.invitation.create", { email, link: true });
      await who.goto(link);
      await who.getByLabel("Your name").fill(name);
      const password = who.getByRole("button", { name: "Use a password instead" });
      if (await password.isVisible()) await password.click();
      await who.getByLabel("Create a password").fill("local rehearsal garden meadow");
      await who.getByLabel("Confirm", { exact: true }).fill("local rehearsal garden meadow");
      await who.getByRole("button", { name: "Create account" }).click();
      const session = async () => (await (await who.request.get(site.origin + "/workspace-api/session")).json()).principal?.user;
      await expect.poll(async () => (await session())?.name).toBe(name);
      return (await session()).id as string;
    }
    const owner = await enroll(former, "Former Reader", "former@example.test");
    const reader = await enroll(successor, "Next Reader", "next@example.test");
    provider = await firstDayInbox();
    const host = provider;
    for (const [key, value] of [["mail.stalwart.mode", "test"], ["mail.stalwart.url", host.url], ["mail.stalwart.secret", host.secret]]) {
      await call(page, "admin.setting.change", { key, value, expectedVersion: 0 });
    }
    for (const [user, mailbox] of [[owner, address], [reader, via]]) await call(page, "mail.admin.binding.set", { user, address: mailbox, bound: true });
    const input = { former: owner, successor: reader, address, via };
    expect((await invoke(page, "mail.admin.mailbox.retain", input)).status()).toBe(412);
    expect((await invoke(successor, "mail.admin.mailbox.retain", input)).status()).toBe(403);

    async function native(name: string, input: object, using = mail) {
      const response = await fetch(host.url + "/jmap/", { method: "POST",
        headers: { authorization: "Basic " + Buffer.from("admin:" + host.secret).toString("base64"), "content-type": "application/json" },
        body: JSON.stringify({ using: [core, using], methodCalls: [[name, input, "r"]] }),
      });
      expect(response.status).toBe(200);
      const { methodResponses: [[method, result]] } = await response.json();
      expect(method).toBe(name);
      expect(result.notUpdated ?? {}).toEqual({});
      return result;
    }
    const client = stalwartClient({ url: host.url, user: "admin", secret: host.secret });
    const users = await client.accounts();
    const account = users.find(user => user.address === address)!.id;
    const readerAccount = users.find(user => user.address === via)!.id;
    const subject = "Retained project history";
    await client.send(via, { send: "retained-attachment", messageId: "retained-attachment@openworkspace.test", from: via, to: [address], subject, text: "Read the original file.",
      attachments: [{ name: "original.txt", type: "text/plain", bytes: Buffer.from("Preserved original bytes") }] });
    async function find(who: Page) {
      return (await call(who, "mail.message.search", { mailbox: address, subject })).messages[0];
    }
    await expect.poll(async () => (await find(former))?.subject).toBe(subject);
    const original = await find(former);
    await call(page, "organization.member.update", { userId: owner, state: "suspended" });
    expect((await invoke(page, "mail.admin.mailbox.retain", input)).status()).toBe(412);
    await native("x:Account/set", { update: { [account]: { permissions: { "@type": "Merge", enabledPermissions: {}, disabledPermissions: { authenticate: true, emailSend: true } } } } }, management);
    const { list } = await native("Mailbox/get", { accountId: account, ids: null, properties: ["id", "role"] });
    const folders = list as { id: string; role: string }[];
    const share = (readable: typeof folders, rights: object) => native("Mailbox/set", { accountId: account,
      update: Object.fromEntries(readable.map(folder => [folder.id, { ["shareWith/" + readerAccount]: rights }])) });
    await share(folders.filter(folder => folder.role === "inbox"), { mayReadItems: true });
    expect((await invoke(page, "mail.admin.mailbox.retain", input)).status()).toBe(412);
    await share(folders, { mayReadItems: true, maySetSeen: true });
    expect((await invoke(page, "mail.admin.mailbox.retain", input)).status()).toBe(412);
    await share(folders, { mayReadItems: true });

    await page.goto(site.origin + "/#/admin/p/mail.settings");
    await page.locator("summary", { hasText: "Retain a mailbox" }).click();
    await page.getByLabel("Former member’s mailbox").selectOption({ label: "Former Reader (" + address + ")" });
    await page.getByLabel("Successor’s mailbox").selectOption({ label: "Next Reader (" + via + ")" });
    const button = page.getByRole("button", { name: "Retain a mailbox" });
    const form = await button.boundingBox();
    await info.attach("administrator-retention", { body: await button.locator("xpath=ancestor::details").screenshot(), contentType: "image/png" });
    await button.click();
    await expect(page.getByRole("status").filter({ hasText: "The successor can open" })).toBeVisible();
    expect(await call(page, "mail.admin.mailbox.retain", input)).toMatchObject({ account, readOnly: true, sessionDrain: "operator" });
    const audit = await call(page, "admin.audit.list", { capability: "mail.admin.mailbox.retain" });
    expect(audit.some((entry: { outcome: string }) => entry.outcome === "done")).toBe(true);
    await successor.goto(site.origin + "/#/mail");
    await successor.getByRole("button", { name: "Mailbox: " + via }).click();
    const item = successor.getByRole("menuitemradio", { name: /bob@openworkspace.test.*Retained mailbox/ });
    const row = await item.boundingBox();
    console.log("Retention UI", JSON.stringify({ button: form && [form.width, form.height], row: row && [row.width, row.height] }));
    await info.attach("successor-mailboxes", { body: await successor.getByRole("menu", { name: "Mailboxes" }).screenshot(), contentType: "image/png" });
    await item.click();
    await successor.getByRole("link", { name: new RegExp(subject) }).click();
    await expect(successor.getByRole("heading", { name: subject })).toBeVisible();
    await expect(successor.getByRole("button", { name: "Mark as unread" })).toBeDisabled();
    await expect(successor.getByRole("button", { name: "Reply", exact: true })).toBeDisabled();
    const kept = await find(successor);
    expect(kept.id).toBe(original.id);
    expect(kept.unread).toBe(original.unread);
    const thread = await call(successor, "mail.thread.get", { mailbox: address, message: original.id });
    const file = thread.messages[0].attachments[0];
    const attachment = await call(successor, "mail.attachment.get", { mailbox: address, message: original.id, attachment: file.blobId });
    expect(Buffer.from(attachment.content, "base64").toString()).toBe("Preserved original bytes");
    for (const [id, data] of [
      ["mail.message.mark", { messages: [original.id], seen: true }], ["mail.message.move", { messages: [original.id], to: "trash" }],
      ["mail.message.send", { to: [via], text: "Not sent", subject: "Read-only check" }],
    ] as const) expect((await invoke(successor, id, { mailbox: address, ...data })).status(), id).toBe(403);
  } finally {
    await former.close(); await successor.close();
    try { await provider?.stop(); } finally { await site.stop(); }
  }
});
