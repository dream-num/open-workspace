import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { api, call, closeAccounts, make, prepareAccounts, remove, visit } from "./support/accounts";
import { actions, cell, menuItem, SERVER, startEmpty } from "./support/workspace";

/*
 * The live channel (K2): what one client changes reaches another at once, over one WebSocket per page, only for
 * someone who may read it, and a page that lost its connection is sent what it missed. What each connection was sent
 * is read from the server's test hook (/workspace-api/testing/live, with WORKSPACE_TESTING).
 */

const LOCAL = `http://127.0.0.1:${process.env.PLAYWRIGHT_PREVIEW_PORT ?? 4382}`;
interface Record { id: string; types: string[]; sent: { type: string; event?: { id: string; type: string; subject?: string } }[] }
const records = async (request: APIRequestContext, at: string) => (await (await request.get(at)).json()) as Record[];
/** The caller's connections now, to tell the ones a page opens next from those still open. */
const connectionsOf = async (request: APIRequestContext, at: string) => new Set((await records(request, at)).map((record) => record.id));
/** Waits until this many connections opened since `before` have subscribed to the files' events. */
async function subscribed(request: APIRequestContext, at: string, before: Set<string>, count = 1) {
  await expect.poll(async () => (await records(request, at)).filter((record) => !before.has(record.id) && record.types.includes("files.file.*")).length, { timeout: 10_000 }).toBe(count);
}
const entry = (page: Page, name: string) => cell(page, name);
/** Marks the page, so that a reload would show: the mark goes with it. */
const mark = (page: Page) => page.evaluate(() => { (window as unknown as { kept: boolean }).kept = true; });
const marked = (page: Page) => page.evaluate(() => (window as unknown as { kept?: boolean }).kept === true);

test("a file renamed in one page shows its new name in another, within a second and without a reload", async ({ browser, request }) => {
  await startEmpty({ request });
  const made = await request.post(`${SERVER}/workspace-api/files`, { data: { kind: "doc", name: "Budget", parentId: null } });
  expect(made.status()).toBe(201);
  // Two browsers, so that nothing but the server connects them.
  const [one, two] = await Promise.all([0, 1].map(async () => (await browser.newContext()).newPage()));
  const before = await connectionsOf(request, `${SERVER}/workspace-api/testing/live`);
  for (const page of [one, two]) {
    await page.goto(`${LOCAL}/#/files`);
    await expect(entry(page, "Budget")).toBeVisible();
  }
  await subscribed(request, `${SERVER}/workspace-api/testing/live`, before, 2);
  await mark(two);

  await actions(one, "Budget").click();
  await menuItem(one, "Rename").click();
  await one.getByLabel("Name", { exact: true }).fill("Budget 2027");
  await one.getByRole("button", { name: "OK", exact: true }).click();
  await expect(entry(one, "Budget 2027")).toBeVisible();
  await expect(entry(two, "Budget 2027")).toBeVisible({ timeout: 1_000 });
  await expect(entry(two, "Budget")).toHaveCount(0);
  expect(await marked(two)).toBe(true);
  await Promise.all([one, two].map((page) => page.context().close()));
});

test("Grace's page follows a file shared with her, and is sent nothing about one she may not read (AUTH-09)", async ({ browser }) => {
  test.setTimeout(120_000);
  const stamp = Date.now();
  const [hedy, ada, grace] = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const graceId: string = (await (await grace.request.get(api("session"))).json()).principal.user.id;
  const shared = await make(ada, "doc", `Agenda ${stamp}`);
  const secret = await make(ada, "doc", `Salaries ${stamp}`);
  await call(ada, "drive.access.grant", { id: shared, subject: { kind: "user", id: graceId }, role: "viewer" });

  const before = await connectionsOf(grace.request, api("testing/live"));
  await visit(grace, "#/shared");
  await expect(entry(grace, `Agenda ${stamp}`)).toBeVisible();
  await subscribed(grace.request, api("testing/live"), before);
  await mark(grace);

  // Ada renames both: the one Grace may read changes on her page, and of the other her connection hears nothing.
  expect((await ada.request.patch(api(`files/${secret}`), { data: { name: `Salaries ${stamp} final` } })).ok()).toBe(true);
  expect((await ada.request.patch(api(`files/${shared}`), { data: { name: `Agenda ${stamp} final` } })).ok()).toBe(true);
  await expect(entry(grace, `Agenda ${stamp} final`)).toBeVisible({ timeout: 1_000 });
  expect(await marked(grace)).toBe(true);
  const sent = (await records(grace.request, api("testing/live"))).flatMap((record) => record.sent);
  expect(sent.filter((message) => message.event?.subject === shared).map((message) => message.event!.type)).toContain("files.file.changed");
  expect(sent.filter((message) => message.event?.subject === secret)).toEqual([]);
  expect(JSON.stringify(sent)).not.toContain(secret);

  await remove(ada, shared, secret);
  await closeAccounts([hedy, ada, grace]);
});

test("a page that lost its connection resumes after the last event it received, and is sent what it missed", async ({ page, request }) => {
  await startEmpty({ request });
  const id = (await (await request.post(`${SERVER}/workspace-api/files`, { data: { kind: "doc", name: "Notes", parentId: null } })).json()).id as string;
  // The page's connections pass through here, so the test can cut one and read what goes each way.
  const fromPage: { type: string; types: string[]; after?: string }[][] = [];
  const toPage: { type: string; event?: { id: string; subject?: string } }[][] = [];
  const cuts: (() => Promise<void>)[] = [];
  await page.routeWebSocket(/\/workspace-api\/live$/, (ws) => {
    const index = cuts.length;
    fromPage[index] = [];
    toPage[index] = [];
    const server = ws.connectToServer();
    ws.onMessage((message) => { fromPage[index].push(JSON.parse(String(message))); server.send(message); });
    server.onMessage((message) => { toPage[index].push(JSON.parse(String(message))); ws.send(message); });
    cuts.push(async () => { await ws.close(); await server.close(); });
  });
  const hook = `${SERVER}/workspace-api/testing/live`;
  const before = await connectionsOf(request, hook);
  await page.goto("/#/files");
  await expect(entry(page, "Notes")).toBeVisible();
  await subscribed(request, hook, before);
  // Lazy header components register their topics after the initial Drive subscription.
  const topics = [
    "admin.brand.*",
    "admin.emergencystop.changed",
    "admin.interface.changed",
    "authorization.goal.policy.updated",
    "copilot.agent.changed",
    "copilot.agent.conversation.changed",
    "decisions.goal.archived",
    "decisions.goal.created",
    "decisions.goal.reopened",
    "decisions.goal.updated",
    "drive.approval.completed",
    "drive.approval.decided",
    "drive.approval.requested",
    "drive.approval.reset",
    "drive.file.locked",
    "drive.file.unlocked",
    "files.file.*",
    "localization.catalog.published",
    "notifications.attention.digest.created",
    "notifications.attention.escalated",
    "notifications.attention.updated",
    "notifications.notification.created",
    "notifications.notification.read",
    "rtc.call.ended",
    "rtc.invitation.*",
  ];
  await expect.poll(() => fromPage[0].flatMap(message => message.types).sort()).toEqual(topics);
  await mark(page);
  const rename = async (name: string) => expect((await request.patch(`${SERVER}/workspace-api/files/${id}`, { data: { name } })).ok()).toBe(true);
  const about = (index: number) => (toPage[index] ?? []).filter((message) => message.event?.subject === id);
  await rename("Notes 1");
  await expect(entry(page, "Notes 1")).toBeVisible({ timeout: 1_000 });
  await expect.poll(() => about(0).length).toBe(1);
  const last = about(0)[0].event!.id;
  // The connection drops, and a change is made before the page reconnects, a second or so later.
  await cuts[0]();
  await rename("Notes 2");
  expect(cuts.length).toBe(1);
  await expect.poll(() => about(1).length, { timeout: 10_000 }).toBe(1);
  await expect(entry(page, "Notes 2")).toBeVisible();
  // It asked for what came after the last event it had, and was sent that change once, not the one it had.
  expect(fromPage).toHaveLength(2);
  expect(fromPage[0].every((message) => message.type === "subscribe" && message.after === undefined)).toBe(true);
  expect(fromPage[1].map((message) => ({ ...message, types: [...message.types].sort() }))).toEqual([{ type: "subscribe", types: topics, after: last }]);
  expect(about(1)[0].event!.id).not.toBe(last);
  expect(await marked(page)).toBe(true);
});
