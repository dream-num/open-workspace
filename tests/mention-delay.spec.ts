import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

/*
 * Mentions told after a delay that can be undone (MN1, decision 0094), in the page, on the server with accounts: Ada
 * mentions Grace, sees the platform's notice with its countdown and Undo, and Grace's bell follows only what was left
 * in place. In Chat and in To-dos, which show the same notice. The organization's delay is set for these cases and
 * put back after them; the delay itself is the server's, so a page opened again within it shows the notice again.
 */

interface Setting { key: string; own?: { version: number; value?: unknown } }
interface Conversation { id: string }
interface Listed { notifications: { id: string; app: string; category: string; title: string }[]; unread: number }

const DELAY_KEY = "notifications.mention.delaySeconds";
const DELAY_SECONDS = 8;
const idOf = async (page: Page): Promise<string> => (await (await page.request.get(api("session"))).json()).principal.user.id;
const notice = (page: Page) => page.getByTestId("mention-notice");
const version = async (hedy: Page) => (await call<Setting[]>(hedy, "admin.setting.list", { scope: "organization" })).find((setting) => setting.key === DELAY_KEY)?.own?.version ?? 0;
const mentionsOf = async (page: Page, app: string) => (await call<Listed>(page, "notifications.notification.list", { limit: 100 })).notifications.filter((entry) => entry.app === app && entry.category === "mention");
/** Removes what a case left in a person's list. */
async function clear(page: Page) {
  const { notifications } = await call<Listed>(page, "notifications.notification.list", { limit: 100 });
  if (notifications.length) await call(page, "notifications.notification.remove", { ids: notifications.map((entry) => entry.id) });
}
/** Longer than the delay and the worker's passes after it: what is not told by then is not told. */
const pastTheDelay = (page: Page) => page.waitForTimeout(DELAY_SECONDS * 1000 + 2500);

let accounts: Page[];
let ids: Record<"ada" | "grace", string>;
let before: number;
test.beforeAll(async ({ browser }) => {
  accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [hedy, ada, grace] = accounts;
  ids = { ada: await idOf(ada), grace: await idOf(grace) };
  before = await version(hedy);
  await call(hedy, "admin.setting.change", { key: DELAY_KEY, value: DELAY_SECONDS, expectedVersion: before });
});
test.afterAll(async () => {
  // The organization's own value is given up again, so the other files meet the default.
  if (accounts?.[0]) await call(accounts[0], "admin.setting.change", { key: DELAY_KEY, expectedVersion: await version(accounts[0]) }).catch(() => {});
  await closeAccounts(accounts ?? []);
});

test("Chat: a mention shows the notice with Undo; undone, nobody is told; left in place, the person's bell shows it after the delay", async () => {
  test.setTimeout(120_000);
  const [, ada, grace] = accounts;
  await clear(grace);
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Launch ${Date.now()}`, people: [ids.grace] });
  await visit(grace, "#/files");
  await expect(grace.getByRole("button", { name: "Notifications", exact: true })).toBeVisible();
  await visit(ada, `#/chat/c/${room.id}`);
  const box = ada.getByRole("textbox", { name: "Message", exact: true });
  await expect(box).toBeVisible();
  const mention = async (text: string) => {
    await box.fill("");
    await ada.keyboard.insertText("@Gra");
    await ada.getByRole("option", { name: /Grace Hopper/ }).click();
    await ada.keyboard.insertText(text);
    await box.press("Enter");
  };

  // Ada picks Grace and sends: the notice says whom and counts down, and Grace knows nothing yet.
  await mention("can you look at the plan?");
  await expect(notice(ada)).toContainText(/^Grace Hopper will be notified in \d seconds?/);
  const undo = notice(ada).getByRole("button", { name: "Undo", exact: true });
  await expect(undo).toBeVisible();
  // The delay is the server's: the page opened again within it shows the notice again.
  await visit(ada, `#/chat/c/${room.id}`);
  await expect(notice(ada)).toContainText(/^Grace Hopper will be notified in \d seconds?/);
  expect(await mentionsOf(grace, "chat")).toEqual([]);
  await notice(ada).getByRole("button", { name: "Undo", exact: true }).click();
  await expect(notice(ada).getByRole("status")).toHaveText("Undone. Nobody was notified.");
  expect((await call<{ mentions: unknown[] }>(ada, "notifications.mention.pending")).mentions).toEqual([]);
  await pastTheDelay(ada);
  // Nobody was told: Grace's bell has no count and her list no mention.
  expect(await mentionsOf(grace, "chat")).toEqual([]);
  await expect(grace.getByRole("button", { name: "Notifications", exact: true })).toBeVisible();
  await expect(grace.locator(".nt-badge")).toHaveCount(0);
  await expect(notice(ada)).toHaveCount(0);

  // Ada mentions Grace again and leaves it: when the delay ends the notice goes, and Grace's bell shows it.
  await mention("the plan is in the folder");
  await expect(notice(ada)).toContainText(/^Grace Hopper will be notified in \d seconds?/);
  await expect(grace.locator(".nt-badge")).toHaveCount(0);
  await expect(grace.getByRole("button", { name: "Notifications: 1 unread", exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(notice(ada)).toHaveCount(0);
  expect((await mentionsOf(grace, "chat")).length).toBe(1);
  await grace.getByRole("button", { name: "Notifications: 1 unread", exact: true }).click();
  await expect(grace.getByRole("list", { name: "Notifications" }).getByRole("listitem")).toHaveCount(1);
  await clear(grace);
});

test("Chat: a name edited out of the message before the delay ends cancels the mention", async () => {
  test.setTimeout(90_000);
  const [, ada, grace] = accounts;
  await clear(grace);
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Edits ${Date.now()}`, people: [ids.grace] });
  const resource = { workspace: "default", type: "chat.conversation", id: room.id };
  await visit(ada, `#/chat/c/${room.id}`);
  await expect(ada.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
  // A program sends for Ada, as a page would: the notice is the server's, so her open page shows it all the same.
  const sent = await call<{ id: string }>(ada, "chat.message.send", { conversation: room.id, text: "@Grace Hopper wrong room", mentions: [{ ref: { kind: "person", id: ids.grace, resource }, start: 0, length: 13 }] });
  await expect(notice(ada)).toContainText(/^Grace Hopper will be notified in \d seconds?/, { timeout: 10_000 });
  await call(ada, "chat.message.edit", { conversation: room.id, message: sent.id, text: "wrong room", mentions: [] });
  await expect(notice(ada)).toHaveCount(0, { timeout: 10_000 });
  await pastTheDelay(ada);
  expect(await mentionsOf(grace, "chat")).toEqual([]);
});

test("To-dos: adding someone with @ shows the same notice, and Undo takes them out again untold", async () => {
  test.setTimeout(120_000);
  const [, ada, grace] = accounts;
  await clear(grace);
  const todo = await call<{ id: string }>(ada, "todos.item.create", { title: `Draft the press release ${Date.now()}` });
  const related = async () => (await call<{ related: { id: string }[] }>(ada, "todos.item.get", { item: todo.id })).related.map((person) => person.id);
  const addGrace = async () => {
    await visit(ada, `#/calendar/tasks/item/${todo.id}`);
    const people = ada.getByRole("combobox", { name: "Add people", exact: true });
    await expect(people).toBeVisible();
    await people.fill("Gra");
    await ada.getByRole("option", { name: /Grace Hopper/ }).click();
    await ada.getByRole("button", { name: "Save", exact: true }).click();
    await expect(notice(ada)).toContainText(/^Grace Hopper will be notified in \d seconds?/, { timeout: 10_000 });
  };

  await addGrace();
  expect(await related()).toEqual([ids.grace]);
  await notice(ada).getByRole("button", { name: "Undo", exact: true }).click();
  await expect(notice(ada).getByRole("status")).toHaveText("Undone. Nobody was notified.");
  // In a to-do being related is all the mention did: Undo takes Grace out again.
  await expect.poll(related).toEqual([]);
  await pastTheDelay(ada);
  expect(await mentionsOf(grace, "todos")).toEqual([]);

  // Added again and left: she is told when the delay ends, and the to-do is where it leads.
  await addGrace();
  await expect.poll(() => mentionsOf(grace, "todos"), { timeout: 30_000 }).toMatchObject([{ title: "Ada Lovelace mentioned you" }]);
  expect(await related()).toEqual([ids.grace]);
  await call(ada, "todos.item.delete", { item: todo.id });
  await clear(grace);
});

test("Admin: the delay and the switch for cards are the organization's, and a card is shown only where cards are on", async () => {
  test.setTimeout(120_000);
  const [hedy, ada, grace] = accounts;
  await clear(ada);
  const settings = () => call<Setting[]>(hedy, "admin.setting.list", { scope: "organization" });
  const own = async (key: string) => (await settings()).find((setting) => setting.key === key)?.own;
  await visit(hedy, "#/admin/p/notifications.settings");
  // What the cases above set is what Admin shows, with the published figure it starts from.
  const delay = hedy.getByTestId("admin-mention-delay");
  await expect(delay).toHaveValue(String(DELAY_SECONDS));
  await expect(hedy.getByText("5 seconds is Gmail's default for Undo Send, and 30 its longest.")).toBeVisible();
  const cards = hedy.getByTestId("admin-attention-cards");
  await expect(cards).toBeChecked();
  try {
    // Cards off: a mention is in Ada's bell after its delay, and no card rises at the bottom right.
    await cards.uncheck();
    await expect.poll(async () => (await own("notifications.attention.cardsEnabled"))?.value).toBe(false);
    await call(hedy, "admin.setting.change", { key: DELAY_KEY, value: 0, expectedVersion: await version(hedy) });
    const target = await call<{ id: string }>(ada, "drive.folder.create", { name: `Cards ${Date.now()}` });
    await call(ada, "drive.access.grant", { id: target.id, subject: { kind: "user", id: ids.grace }, role: "viewer" });
    await visit(ada, "#/files");
    await call(grace, "notificationsfixture.mention.create", { user: ids.ada, file: target.id, comment: "c1" });
    await expect(ada.getByRole("button", { name: "Notifications: 1 unread", exact: true })).toBeVisible({ timeout: 15_000 });
    expect(await call<{ cardsOff?: boolean; item?: unknown }>(ada, "notifications.attention.nextcard")).toMatchObject({ cardsOff: true });
    await expect(ada.getByTestId("attention-card")).toHaveCount(0);
    // Cards on again: the same mention may show as one.
    await visit(hedy, "#/admin/p/notifications.settings");
    await hedy.getByTestId("admin-attention-cards").check();
    await expect.poll(async () => (await own("notifications.attention.cardsEnabled"))?.value).toBe(true);
    expect((await call<{ cardsOff?: boolean }>(ada, "notifications.attention.nextcard")).cardsOff).toBeUndefined();
  } finally {
    const kept = await own("notifications.attention.cardsEnabled");
    if (kept) await call(hedy, "admin.setting.change", { key: "notifications.attention.cardsEnabled", expectedVersion: kept.version }).catch(() => {});
    await call(hedy, "admin.setting.change", { key: DELAY_KEY, value: DELAY_SECONDS, expectedVersion: await version(hedy) }).catch(() => {});
    await clear(ada);
  }
});
