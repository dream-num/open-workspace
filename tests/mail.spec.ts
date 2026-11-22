import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { closeAccounts, prepareAccounts, visit, PAGE as ACCOUNTS } from "./support/accounts";
import { startMailStandin } from "./support/imap-standin.mjs";
import { SERVER, tool } from "./support/workspace";

/*
 * Mail (E1 to E4, E8): Admin › Apps › Mail, the local test, Web Mail following Gmail, sending once, delivery, search,
 * remote content, file cards and attached messages, shared mailboxes between people, mailboxes bound at Gmail, Microsoft
 * 365 and an IMAP server, and old mail brought in. The local test runs the stand-in for Stalwart
 * (support/stalwart-standin.mjs) in place of the release, and Google and Microsoft are support/mail-apis-standin.mjs, as
 * playwright.config.ts says; nothing reaches a real mail server or provider. Subjects carry this run's mark, since the
 * servers keep their mail between runs.
 */

const run = Date.now().toString(36);
type Mailbox = { id: string; address: string; kind: string };

async function capability(request: APIRequestContext, id: string, input: object = {}, server = SERVER) {
  const response = await request.post(`${server}/workspace-api/capabilities/${id}`, { data: input });
  return { status: response.status(), body: await response.json() };
}
async function finished(request: APIRequestContext, task: string, server = SERVER) {
  await expect.poll(async () => (await capability(request, "workspace.task.get", { id: task }, server)).body.state, { timeout: 60_000 }).toBe("done");
}
/** The local test, running, with Alice's and Bob's mailboxes; started if it is not. */
async function localTest(request: APIRequestContext, server = SERVER) {
  const instance = (await capability(request, "mail.instance.get", {}, server)).body;
  if (instance.mode !== "test" || !instance.health?.ok) await finished(request, (await capability(request, "mail.test.start", {}, server)).body.id, server);
  const mailboxes = (await capability(request, "mail.mailbox.list", {}, server)).body as Mailbox[];
  const address = (await capability(request, "mail.instance.get", {}, server)).body.address as string;
  return { alice: mailboxes.find((entry) => entry.address === "alice@openworkspace.test")!, bob: mailboxes.find((entry) => entry.address === "bob@openworkspace.test")!, address };
}
const stub = (address: string, path: string, input?: object) => fetch(`${address}/stub/${path}`, {
  method: input ? "POST" : "GET", headers: { "Content-Type": "application/json" }, body: input ? JSON.stringify(input) : undefined,
}).then((answer) => answer.json());

const mailboxButton = (page: Page) => page.getByRole("button", { name: /^Mailboxes: / });
async function switchTo(page: Page, address: string) {
  await mailboxButton(page).click();
  await page.getByRole("menuitemradio", { name: new RegExp(address) }).click();
  await expect(mailboxButton(page)).toHaveAccessibleName(`Mailboxes: ${address}`);
}
const row = (page: Page, subject: string) => page.getByRole("row", { name: new RegExp(subject) });
async function compose(page: Page, to: string, subject: string, body: string) {
  await page.getByRole("button", { name: "Compose" }).click();
  const window = page.getByRole("dialog", { name: "New Message" });
  await window.getByLabel("To", { exact: true }).fill(to);
  await window.getByPlaceholder("Subject").fill(subject);
  await page.getByRole("dialog", { name: subject }).getByLabel("Message Body").fill(body);
  return page.getByRole("dialog", { name: subject });
}

test("MAT-01: Mail in Admin is not configured until the local test starts; Alice and Bob then mail each other, and other domains are refused", async ({ page, request }) => {
  test.setTimeout(120_000);
  await capability(request, "mail.instance.disconnect");
  await page.goto("/#/admin/p/mail.admin");
  await expect(page.getByRole("heading", { name: "Mail", level: 1 })).toBeVisible();
  await expect(page.getByText("Not configured", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Start the local test" }).click();
  await expect(page.getByRole("row", { name: /Test mailboxes/ })).toContainText("alice@openworkspace.test, bob@openworkspace.test", { timeout: 60_000 });
  await expect(page.getByRole("row", { name: /State/ })).toContainText("Connected");
  await expect(page.getByRole("row", { name: /Domains/ })).toContainText("openworkspace.test");

  // Alice's inbox opens first.
  await page.getByRole("link", { name: "Open Mail" }).click();
  await expect(mailboxButton(page)).toHaveAccessibleName("Mailboxes: alice@openworkspace.test");
  await expect(page.getByRole("link", { name: "Inbox" })).toHaveAttribute("aria-current", "page");
  const window = await compose(page, "Bob <bob@openworkspace.test>", `Hello ${run}`, "Lunch on Friday?");
  await expect(window.getByLabel("From")).toHaveText("Alice <alice@openworkspace.test>");
  await window.getByRole("button", { name: "Send", exact: true }).click();
  await expect(window).toBeHidden();

  const outside = await compose(page, "someone@example.com", `Out ${run}`, "Not delivered.");
  await outside.getByRole("button", { name: "Send", exact: true }).click();
  await expect(outside.getByRole("alert")).toContainText("only to addresses at openworkspace.test");
  await outside.getByRole("button", { name: "Discard draft" }).click();

  await switchTo(page, "bob@openworkspace.test");
  await expect(row(page, `Hello ${run}`)).toHaveClass(/unread/);
  await row(page, `Hello ${run}`).click();
  await expect(page.getByRole("heading", { name: `Hello ${run}`, level: 1 })).toBeVisible();
  await expect(page.getByRole("article", { name: "Message from Alice" }).getByText("Lunch on Friday?")).toBeVisible();
  await expect(page.getByRole("button", { name: "Reply", exact: true }).last()).toBeVisible();
});

test("MAT-04: switching mailboxes quickly keeps each one's list, drafts and sending address apart", async ({ page, request }) => {
  const { alice, bob } = await localTest(request);
  await capability(request, "mail.message.send", { mailbox: alice.id, sendId: `apart-${run}`, to: [{ email: "bob@openworkspace.test" }], subject: `Only Alice sent ${run}`, text: "Kept apart." });
  await capability(request, "mail.message.send", { mailbox: bob.id, sendId: `bob-apart-${run}`, to: [{ email: "alice@openworkspace.test" }], subject: `Only Bob sent ${run}`, text: "Kept apart too." });
  await page.goto(`/#/mail/${alice.id}/inbox`);
  const window = await compose(page, "bob@openworkspace.test", `Draft ${run}`, "Started as Alice.");
  await expect(window.getByLabel("From")).toContainText("alice@openworkspace.test");
  await window.getByRole("button", { name: "Save & close" }).click();
  await expect(window).toBeHidden();

  // Back and forth, faster than the answers: each list shows its own mailbox.
  for (const target of [bob, alice, bob]) await page.goto(`/#/mail/${target.id}/sent`);
  await expect(mailboxButton(page)).toHaveAccessibleName("Mailboxes: bob@openworkspace.test");
  await expect(row(page, `Only Bob sent ${run}`)).toBeVisible();
  await expect(row(page, `Only Alice sent ${run}`)).toHaveCount(0);
  await page.getByRole("link", { name: "Drafts" }).click();
  await expect(row(page, `Draft ${run}`)).toHaveCount(0);
  await page.getByRole("button", { name: "Compose" }).click();
  await expect(page.getByRole("dialog", { name: "New Message" }).getByLabel("From")).toContainText("bob@openworkspace.test");
  await page.getByRole("dialog", { name: "New Message" }).getByRole("button", { name: "Discard draft" }).click();

  await switchTo(page, "alice@openworkspace.test");
  await page.getByRole("link", { name: "Drafts" }).click();
  await expect(row(page, `Draft ${run}`)).toBeVisible();
  await page.getByRole("link", { name: "Sent" }).click();
  await expect(row(page, `Only Alice sent ${run}`)).toBeVisible();
});

test("MAIL-027 and MAT-15's search on Stalwart: sender, dates and attachments together, with Gmail's chips and advanced search", async ({ page, request }) => {
  const { alice, bob } = await localTest(request);
  const upload = await request.post(`${SERVER}/workspace-api/mail/mailboxes/${alice.id}/blobs?name=figures.csv&type=text/csv`, { data: Buffer.from("a,b\n1,2\n"), headers: { "Content-Type": "application/octet-stream" } });
  expect(upload.status()).toBe(201);
  await capability(request, "mail.message.send", { mailbox: alice.id, sendId: `report-${run}`, to: [{ email: "bob@openworkspace.test" }], subject: `Report ${run}`, text: "Figures attached.", attachments: [await upload.json()] });
  await capability(request, "mail.message.send", { mailbox: alice.id, sendId: `plain-${run}`, to: [{ email: "bob@openworkspace.test" }], subject: `Report notes ${run}`, text: "No file." });
  await page.goto(`/#/mail/${bob.id}/inbox`);
  await page.getByRole("searchbox", { name: "Search mail" }).fill(`from:alice has:attachment ${run}`);
  await page.getByRole("searchbox", { name: "Search mail" }).press("Enter");
  await expect(row(page, `Report ${run}`)).toBeVisible();
  await expect(row(page, `Report notes ${run}`)).toHaveCount(0);
  await expect(page.getByLabel("Search filters").getByText("Has attachment")).toHaveClass(/on/);

  await page.getByRole("button", { name: "Show search options" }).click();
  const panel = page.getByRole("dialog", { name: "Advanced search" });
  await panel.getByLabel("From").fill("alice");
  await panel.getByLabel("Has the words").fill(run);
  await panel.getByLabel("After").fill(new Date(Date.now() - 86_400_000).toISOString().slice(0, 10));
  await panel.getByLabel("Has attachment").uncheck();
  await panel.getByRole("button", { name: "Search" }).click();
  await expect(row(page, `Report ${run}`)).toBeVisible();
  await expect(row(page, `Report notes ${run}`)).toBeVisible();

  // Switching mailboxes takes the search with it: Bob's results are not Alice's.
  await switchTo(page, "alice@openworkspace.test");
  await expect(page).toHaveURL(new RegExp(`#/mail/${alice.id}/inbox`));
  await expect(row(page, `Report ${run}`)).toHaveCount(0);
});

test("MAT-03: one message to several recipients shows each recipient's delivery in Admin, and a late confirmation sends nothing twice", async ({ page, request }) => {
  test.setTimeout(90_000);
  const { alice, address } = await localTest(request);
  await stub(address, "outcome", { address: "later@openworkspace.test", delivered: "queued", smtpReply: "451 4.7.1 Try again later" });
  await stub(address, "hold", { count: 1, ms: 7_000 });
  await page.goto(`/#/mail/${alice.id}/inbox`);
  const window = await compose(page, "bob@openworkspace.test, nobody@openworkspace.test, later@openworkspace.test", `Late ${run}`, "Once only.");
  await window.getByRole("button", { name: "Send", exact: true }).click();
  await expect(window.getByRole("status").filter({ hasText: "Checking with the mail server" })).toBeVisible({ timeout: 15_000 });
  await expect(window).toBeHidden({ timeout: 30_000 });
  const bobs = await stub(address, "emails?address=bob@openworkspace.test") as { subject: string }[];
  expect(bobs.filter((email) => email.subject === `Late ${run}`)).toHaveLength(1);

  await page.goto("/#/admin/p/mail.admin/delivery");
  await page.getByLabel("Recipient").fill("openworkspace.test");
  await page.getByRole("search", { name: "Search delivery" }).getByRole("button", { name: "Search" }).click();
  const sent = page.getByRole("row", { name: new RegExp(`Late ${run}`) });
  await expect(sent.locator('[data-status="delivered"]')).toContainText("bob@openworkspace.test");
  await expect(sent.locator('[data-status="bounced"]')).toContainText("550 5.1.1");
  await expect(sent.locator('[data-status="retrying"]')).toContainText("451 4.7.1 Try again later");
  await expect(sent).toContainText("as alice@openworkspace.test");
});

test("MAT-10: remote pictures and a tracking pixel stay out until asked, then come through the workspace", async ({ page, request }) => {
  const { bob, address } = await localTest(request);
  const seen: IncomingHttpHeaders[] = [];
  const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
  const sender: Server = createServer((incoming, answer) => { seen.push(incoming.headers); answer.writeHead(200, { "Content-Type": "image/png" }); answer.end(pixel); });
  await new Promise<void>((done) => sender.listen(0, "127.0.0.1", done));
  const port = (sender.address() as { port: number }).port;
  try {
    const raw = [`From: Shop <news@shop.example>`, "To: bob@openworkspace.test", `Subject: Offers ${run}`, `Message-ID: <offers-${run}@shop.example>`, "MIME-Version: 1.0", "Content-Type: text/html; charset=utf-8", "",
      `<p>Our offers</p><img src="http://127.0.0.1:${port}/logo.png" alt="Logo"><img src="http://127.0.0.1:${port}/open.gif?who=bob" width="1" height="1">`].join("\r\n");
    await stub(address, "deliver", { to: "bob@openworkspace.test", raw });
    await page.goto(`/#/mail/${bob.id}/inbox`);
    await row(page, `Offers ${run}`).click();
    await expect(page.getByRole("status").filter({ hasText: "Images are not displayed." })).toBeVisible();
    await expect(page.frameLocator('iframe[title="Message"]').getByText("Our offers")).toBeVisible();
    expect(seen).toHaveLength(0);
    await page.getByRole("button", { name: "Display images below" }).click();
    await expect.poll(() => seen.length).toBe(2);
    // The sender's server sees the workspace's request: no browser, no reader's cookie, no page it came from.
    for (const headers of seen) {
      expect(headers["user-agent"]).toBe("Open Workspace image proxy");
      expect(headers.cookie).toBeUndefined();
      expect(headers.referer).toBeUndefined();
    }
  } finally {
    await new Promise((done) => sender.close(done));
  }
});

test("MAT-04 and MAT-09: a sheet goes as a card with its picture and opens in a new tab; an attached message shows its body and attachments", async ({ page, request }) => {
  const { alice, bob, address } = await localTest(request);
  const book = await tool(request, "office_document_create", { kind: "sheet", name: `Budget ${run}`, rows: [["Item", "Cost"], ["Pens", 15]] }) as { id: string; name: string };
  const upload = await request.post(`${SERVER}/workspace-api/mail/mailboxes/${alice.id}/blobs?name=agenda.txt&type=text/plain`, { data: Buffer.from("1. Budget"), headers: { "Content-Type": "application/octet-stream" } });
  await capability(request, "mail.message.send", { mailbox: alice.id, sendId: `inner-${run}`, to: [{ email: "alice@openworkspace.test" }], subject: `Agenda ${run}`, text: "The agenda is attached.", attachments: [await upload.json()] });
  await page.goto(`/#/mail/${alice.id}/inbox`);
  await row(page, `Agenda ${run}`).click();
  await page.getByRole("article", { name: "Message from Alice" }).getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Forward as attachment" }).click();
  const window = page.getByRole("dialog", { name: `Fwd: Agenda ${run}` });
  await expect(window.getByRole("list", { name: "Attachments" })).toContainText(`Agenda ${run}.eml`);
  await window.getByLabel("To", { exact: true }).fill("bob@openworkspace.test");
  await window.getByRole("button", { name: "Insert files using Drive" }).click();
  await page.getByRole("dialog", { name: "Insert files using Drive" }).getByRole("button", { name: book.name }).click();
  await expect(window.getByRole("list", { name: "Attachments" })).toContainText(book.name);
  await window.getByRole("button", { name: "Send", exact: true }).click();
  await expect(window).toBeHidden();

  // Only the title and the link went: nothing of the sheet is in the message.
  const [kept] = (await stub(address, "emails?address=bob@openworkspace.test&raw") as { subject: string; raw: string }[]).filter((email) => email.subject === `Fwd: Agenda ${run}`);
  expect(kept.raw).toContain(`/d/${book.id}`);
  expect(kept.raw).not.toContain("image/png");

  await page.goto(`/#/mail/${bob.id}/inbox`);
  await row(page, `Fwd: Agenda ${run}`).click();
  const card = page.getByRole("button", { name: `Open ${book.name} in a new tab` });
  await expect(card).toBeVisible();
  const opened = page.waitForEvent("popup");
  await card.click();
  await expect(await opened).toHaveURL(new RegExp(`/d/${book.id}`));
  await page.getByRole("button", { name: "View", exact: true }).click();
  const attached = page.getByLabel("Attached message");
  await expect(attached).toContainText("The agenda is attached.");
  await expect(attached.getByRole("link", { name: "agenda.txt" })).toBeVisible();
});

test("MAT-08: a person adds a mailbox on an allowed IMAP server from the menu of mailboxes, with a password for applications, and reads it", async ({ page, request }) => {
  const server = await startMailStandin();
  try {
    await server.stub("account", { address: `ada-${run}@old.example`, password: "app-password", folders: [{ name: "INBOX", messages: [{ raw: `From: Grace <grace@old.example>\r\nTo: ada@old.example\r\nSubject: Old news ${run}\r\nMessage-ID: <news-${run}@old.example>\r\n\r\nFrom the old server.` }] }] });
    const current = (await capability(request, "mail.provider.list")).body as { provider: string; version: number }[];
    await capability(request, "mail.provider.set", { provider: "imap", enabled: true, servers: ["127.0.0.1"], expectedVersion: current.find((entry) => entry.provider === "imap")!.version });
    const { alice } = await localTest(request);
    await page.goto(`/#/mail/${alice.id}/inbox`);
    await mailboxButton(page).click();
    await page.getByRole("menuitem", { name: "Add another mailbox" }).click();
    const dialog = page.getByRole("dialog", { name: "Add a mailbox" });
    await dialog.getByRole("button", { name: "IMAP and SMTP" }).click();
    await dialog.getByLabel("Email address").fill(`ada-${run}@old.example`);
    await dialog.getByLabel("Password for applications").fill("wrong");
    await dialog.getByLabel("IMAP server").fill("127.0.0.1");
    await dialog.getByLabel("Port").first().fill(String(server.imap));
    await dialog.getByLabel("Security").first().selectOption("none");
    await dialog.getByLabel("SMTP server").fill("127.0.0.1");
    await dialog.getByLabel("Port").last().fill(String(server.smtp));
    await dialog.getByLabel("Security").last().selectOption("none");
    await dialog.getByRole("button", { name: "Add mailbox" }).click();
    await expect(dialog.getByRole("alert")).toContainText("refused the user name or the password");
    await dialog.getByLabel("Password for applications").fill("app-password");
    await dialog.getByRole("button", { name: "Add mailbox" }).click();
    await expect(mailboxButton(page)).toHaveAccessibleName(`Mailboxes: ada-${run}@old.example`);
    await expect(row(page, `Old news ${run}`)).toBeVisible();
    await mailboxButton(page).click();
    await page.getByRole("menuitem", { name: `Remove ada-${run}@old.example` }).click();
    await expect(mailboxButton(page)).not.toHaveAccessibleName(`Mailboxes: ada-${run}@old.example`);
  } finally {
    await server.close();
  }
});

test("MAT-06 and MAT-07 in the page: Gmail and Microsoft 365 are turned on in Admin; a person binds each at its sign-in, sends from Gmail, connects again once access is revoked, and opens a shared mailbox Microsoft gives", async ({ page, request }) => {
  test.setTimeout(90_000);
  // Google's and Microsoft's sign-in and APIs are the stand-in playwright.config.ts starts on this port.
  const apis = "http://127.0.0.1:3031";
  const gmail = `ada-${run}@gmail.test`, grace = `grace-${run}@gmail.test`, office = `ada-${run}@contoso.test`, shared = `support-${run}@contoso.test`;
  await stub(apis, "client", { id: "workspace-app", secret: "app-secret" });
  await stub(apis, "user", { provider: "gmail", email: gmail, name: "Ada" });
  await stub(apis, "user", { provider: "gmail", email: grace, name: "Grace" });
  await stub(apis, "user", { provider: "microsoft", email: office, name: "Ada" });
  await stub(apis, "shared", { address: shared, members: { [office]: { sendAs: true } } });
  const addMailbox = async (choice: string) => {
    await mailboxButton(page).click();
    await page.getByRole("menuitem", { name: "Add another mailbox" }).click();
    const dialog = page.getByRole("dialog", { name: "Add a mailbox" });
    await dialog.getByRole("button", { name: choice, exact: true }).click();
    return dialog;
  };
  try {
    await page.goto("/#/admin/p/mail.admin/providers");
    for (const name of ["Gmail", "Microsoft 365"]) {
      await page.getByRole("button", { name: `Set up ${name}` }).click();
      const dialog = page.getByRole("dialog", { name: `Set up ${name}` });
      await dialog.getByLabel(`Let people bind ${name} mailboxes`).check();
      await dialog.getByLabel("Client ID").fill("workspace-app");
      await dialog.getByLabel("Client secret").fill("app-secret");
      await dialog.getByRole("button", { name: "Save" }).click();
      await expect(dialog).toBeHidden();
      await expect(page.getByRole("row", { name: new RegExp(`^${name}`) }).locator(".ad-status")).toHaveText("On");
    }

    const { alice } = await localTest(request);
    await page.goto(`/#/mail/${alice.id}/inbox`);
    await stub(apis, "consent", { provider: "gmail", email: gmail });
    await addMailbox("Gmail");
    await expect(mailboxButton(page)).toHaveAccessibleName(`Mailboxes: ${gmail}`);
    const window = await compose(page, grace, `From Gmail ${run}`, "Hello from Gmail.");
    await window.getByRole("button", { name: "Send", exact: true }).click();
    await expect(window).toBeHidden();
    await expect.poll(async () => ((await stub(apis, `messages?provider=gmail&email=${grace}`)) as { subject: string }[]).map((message) => message.subject)).toContain(`From Gmail ${run}`);

    // Revoked at Google: the menu asks to connect again, and doing so brings the same mailbox back.
    await stub(apis, "revoke", { provider: "gmail", email: gmail });
    const bound = ((await capability(request, "mail.mailbox.list")).body as Mailbox[]).find((entry) => entry.address === gmail)!;
    expect((await capability(request, "mail.folder.list", { mailbox: bound.id })).status).toBe(412);
    await page.reload();
    await mailboxButton(page).click();
    const again = page.getByRole("menuitemradio", { name: new RegExp(gmail) });
    await expect(again).toContainText("Connect again");
    await stub(apis, "user", { provider: "gmail", email: gmail });
    await stub(apis, "consent", { provider: "gmail", email: gmail });
    await again.click();
    await expect(page).toHaveURL(new RegExp(`#/mail/${bound.id}/inbox$`));
    await mailboxButton(page).click();
    await expect(page.getByRole("menuitemradio", { name: new RegExp(gmail) })).not.toContainText("Connect again");
    await page.keyboard.press("Escape");

    await stub(apis, "consent", { provider: "microsoft", email: office });
    await addMailbox("Microsoft 365");
    await expect(mailboxButton(page)).toHaveAccessibleName(`Mailboxes: ${office}`);
    const dialog = await addMailbox("A shared Microsoft 365 mailbox");
    await dialog.getByLabel("Open it with").selectOption({ label: office });
    await dialog.getByLabel("Shared mailbox's address").fill(shared);
    await dialog.getByRole("button", { name: "Add mailbox" }).click();
    await expect(mailboxButton(page)).toHaveAccessibleName(`Mailboxes: ${shared}`);
  } finally {
    // The server keeps its data between runs: the mailboxes bound here go, the shared one first.
    const listed = (await capability(request, "mail.mailbox.list")).body as Mailbox[];
    for (const address of [shared, office, gmail]) {
      const found = listed.find((entry) => entry.address === address);
      if (found) await capability(request, "mail.binding.remove", { mailbox: found.id });
    }
  }
});

test("MAT-11 to MAT-13 in Admin: old mail is brought in from Admin › Apps › Mail, with counts per folder, and runs again without copying twice", async ({ page, request }) => {
  test.setTimeout(90_000);
  const server = await startMailStandin();
  try {
    const raw = (subject: string) => `From: Grace <grace@old.example>\r\nTo: ada@old.example\r\nSubject: ${subject}\r\nMessage-ID: <${subject.replace(/\W/g, "")}-${run}@old.example>\r\n\r\n${subject}.`;
    await server.stub("account", { address: `ada-${run}@old.example`, password: "old-password", folders: [
      { name: "INBOX", messages: [{ raw: raw(`First ${run}`), flags: ["\\Seen"] }, { raw: raw(`Second ${run}`) }] }, { name: "Projects", messages: [{ raw: raw(`Plan ${run}`) }] },
    ] });
    const before = await server.stub(`state?address=ada-${run}@old.example`);
    const { bob } = await localTest(request);
    await page.goto("/#/admin/p/mail.admin/import");
    await page.getByRole("button", { name: "Bring mail in" }).click();
    const dialog = page.getByRole("dialog", { name: "Bring mail in" });
    await dialog.getByLabel("Old mailbox's address").fill(`ada-${run}@old.example`);
    await dialog.getByLabel("IMAP server").fill("127.0.0.1");
    await dialog.getByLabel("Port").fill(String(server.imap));
    await dialog.getByLabel("Security").selectOption("none");
    await dialog.getByLabel(/^Password for applications/).fill("old-password");
    await dialog.getByLabel("Target mailbox").selectOption({ label: "bob@openworkspace.test" });
    await dialog.getByRole("button", { name: "Test and keep" }).click();
    const section = page.getByRole("region", { name: `ada-${run}@old.example into bob@openworkspace.test` });
    await expect(section.getByRole("row", { name: /^INBOX/ })).toContainText("2");
    await section.getByRole("button", { name: "Start" }).click();
    await expect(section.getByText("Copied", { exact: true }).first()).toBeVisible({ timeout: 30_000 });
    await expect(section.getByRole("row", { name: /^Total/ })).toHaveText(/Total\s*3\s*3\s*0\s*0/);
    await section.getByRole("button", { name: "Run again" }).click();
    await expect(section.locator('[data-state="done"]')).toBeVisible({ timeout: 30_000 });
    await expect(section.getByRole("row", { name: /^Total/ })).toHaveText(/Total\s*3\s*3\s*0\s*0/);
    expect(await server.stub(`state?address=ada-${run}@old.example`)).toEqual(before);
    await section.getByRole("button", { name: "End and erase its credential" }).click();
    await expect(section.getByText("Its credential is erased")).toBeVisible();
    await page.goto(`/#/mail/${bob.id}/inbox`);
    await expect(row(page, `Second ${run}`)).toBeVisible();
  } finally {
    await server.close();
  }
});

test("MAT-02: a shared mailbox opens from the menu in one step; one member sends as it, the other only reads, and losing access ends it", async ({ browser }) => {
  test.setTimeout(150_000);
  const [hedy, ada, grace] = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  try {
    const call = async (page: Page, id: string, input: object = {}) => capability(page.request, id, input, ACCOUNTS);
    await localTest(hedy.request, ACCOUNTS);
    const people = (await call(hedy, "organization.member.list")).body as { userId: string; name: string }[];
    const idOf = (name: string) => people.find((person) => person.name === name)!.userId;
    const existing = (await call(hedy, "mail.account.list")).body as { id: string; address: string; members: { user: string }[] }[];
    const made = async (address: string, input: object) => existing.find((entry) => entry.address === address)?.id ?? (await call(hedy, "mail.account.create", { address, ...input })).body.id as string;
    await made("ada@openworkspace.test", { kind: "personal", user: idOf("Ada Lovelace") });
    await made("grace@openworkspace.test", { kind: "personal", user: idOf("Grace Hopper") });
    const support = await made("support@openworkspace.test", { kind: "shared", name: "Support" });
    await call(hedy, "mail.member.set", { mailbox: support, user: idOf("Ada Lovelace"), read: true, sendAs: true });
    await call(hedy, "mail.member.set", { mailbox: support, user: idOf("Grace Hopper"), read: true, sendAs: false });

    // Ada opens the shared mailbox from the menu and answers as support@.
    await visit(ada, "#/mail");
    await switchTo(ada, "support@openworkspace.test");
    const window = await compose(ada, "grace@openworkspace.test", `Ticket ${run}`, "Solved, from support.");
    await expect(window.getByLabel("From")).toContainText("support@openworkspace.test");
    await window.getByRole("button", { name: "Send", exact: true }).click();
    await expect(window).toBeHidden();

    // Grace reads it in the shared Sent, cannot write from it, and the server refuses her send.
    await visit(grace, "#/mail");
    await grace.getByRole("button", { name: /^Mailboxes: / }).click();
    await expect(grace.getByRole("menuitemradio", { name: /support@openworkspace\.test/ })).toContainText("Read only");
    await grace.getByRole("menuitemradio", { name: /support@openworkspace\.test/ }).click();
    await grace.getByRole("link", { name: "Sent" }).click();
    await expect(row(grace, `Ticket ${run}`)).toBeVisible();
    await expect(grace.getByRole("button", { name: "Compose" })).toBeDisabled();
    const refused = await call(grace, "mail.message.send", { mailbox: support, sendId: `grace-${run}`, to: [{ email: "ada@openworkspace.test" }], subject: "No", text: "No." });
    expect(refused.status).toBe(403);

    // The record names Ada as the one who sent it, as support@; the audit has her send.
    const delivery = (await call(hedy, "mail.delivery.search", { sender: "support@" })).body as { subject: string; sender: { name: string }; from: string }[];
    expect(delivery.find((entry) => entry.subject === `Ticket ${run}`)).toMatchObject({ sender: { name: "Ada Lovelace" }, from: "support@openworkspace.test" });
    const audit = (await call(hedy, "admin.audit.list", { capability: "mail.message.send" })).body as { actor: { name: string }; outcome: string }[];
    expect(audit.some((record) => record.actor.name === "Ada Lovelace" && record.outcome === "done")).toBe(true);

    // A sheet Grace may not open comes to her as a restricted card, and its link refuses her.
    const sheet = (await (await hedy.request.post(`${ACCOUNTS}/workspace-api/files`, { data: { kind: "sheet", name: `Private ${run}`, parentId: null } })).json()) as { id: string };
    await call(ada, "mail.message.send", { mailbox: support, sendId: `card-${run}`, to: [{ email: "grace@openworkspace.test" }], subject: `Card ${run}`, text: "See the sheet.",
      cards: [{ fileId: sheet.id, title: `Private ${run}`, url: `${ACCOUNTS}/d/${sheet.id}` }] });
    await switchTo(grace, "grace@openworkspace.test");
    await row(grace, `Card ${run}`).click();
    await expect(grace.getByRole("group", { name: "You don't have access to this file" })).toBeVisible();
    expect((await grace.request.get(`${ACCOUNTS}/workspace-api/files/${sheet.id}`)).ok()).toBe(false);

    // Grace loses the shared mailbox: the menu no longer lists it, and opening it directly is refused.
    await call(hedy, "mail.member.remove", { mailbox: support, user: idOf("Grace Hopper") });
    await visit(grace, "#/mail");
    await grace.getByRole("button", { name: /^Mailboxes: / }).click();
    await expect(grace.getByRole("menuitemradio", { name: /support@openworkspace\.test/ })).toHaveCount(0);
    await visit(grace, `#/mail/${support}/inbox`);
    await expect(grace.getByRole("heading", { name: "This mailbox is not yours to open" })).toBeVisible();
    expect((await call(grace, "mail.folder.list", { mailbox: support })).status).toBe(404);
  } finally {
    await closeAccounts([hedy, ada, grace]);
  }
});
