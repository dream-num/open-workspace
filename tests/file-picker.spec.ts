import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, make, prepareAccounts, visit } from "./support/accounts";

/*
 * The workspace's one Drive picker and its dialog of who cannot open a file (OD3, decision 0093, points 5 to 7), from
 * Chat, where every part of it is in use: a file chosen from each tab and by search, the options of the place (several,
 * up to 20, folders opened), Upload into Chat/<conversation> in the uploader's Drive, a member who cannot open the
 * file, sharing from the dialog with a role, and where the file was sent recorded on it. Mail's and Copilot's use of
 * the same picker is in mail.spec.ts, mail-core.spec.ts and copilot.spec.ts, which this package moved onto it.
 */

interface Conversation { id: string; name: string }
interface Entry { id: string; name: string; parentId: string | null; kind: string }
interface Sent { app: string; place: string; name?: string; by: { id: string }; times: number }

const idOf = async (page: Page): Promise<string> => (await (await page.request.get(api("session"))).json()).principal.user.id;
const timeline = (page: Page) => page.getByRole("log", { name: "Messages" });

let accounts: Page[];
test.beforeAll(async ({ browser }) => { accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper"); });
test.afterAll(async () => { await closeAccounts(accounts ?? []); });

test("OD3-AT-01 to OD3-AT-06: Chat chooses from each tab and uploads with the shared picker, and asks who cannot open before it shares", async () => {
  test.setTimeout(240_000);
  const [, ada, grace] = accounts;
  const stamp = Date.now();
  const [adaId, graceId] = [await idOf(ada), await idOf(grace)];
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Picker ${stamp}`, people: [graceId] });
  // Ada's own file at the top of My files, one in a folder, one Grace shared with her, one in a shared drive.
  const brief = await make(ada, "doc", `Brief ${stamp}`);
  const folder = await make(ada, "folder", `Plans ${stamp}`);
  const inFolder = await make(ada, "sheet", `Budget ${stamp}`, folder);
  const theirs = await make(grace, "doc", `Their notes ${stamp}`);
  await call(grace, "drive.access.grant", { id: theirs, subject: { kind: "user", id: adaId }, role: "viewer" });
  const drive = await call<{ id: string }>(ada, "drive.drive.create", { name: `Team ${stamp}` });
  const inDrive = await make(ada, "doc", `Roadmap ${stamp}`, drive.id);

  await visit(ada, `#/chat/c/${room.id}`);
  await expect(ada.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
  await ada.getByRole("button", { name: "Add from Drive" }).click();
  const picker = ada.getByRole("dialog", { name: "Add from Drive" });
  // Google's picker's places, with a search over all of them.
  await expect(picker.getByRole("tablist")).toBeVisible();
  for (const tab of ["Recent", "My files", "Shared with me", "Shared drives", "Upload"]) await expect(picker.getByRole("tab", { name: tab })).toBeVisible();
  await expect(picker.getByRole("searchbox", { name: "Search in Drive" })).toBeFocused();
  const box = await picker.boundingBox();
  expect(box!.width).toBeLessThanOrEqual(1051);
  expect(box!.height).toBeLessThanOrEqual(650);

  // Recent: the brief. My files: into the folder for the budget. Shared with me: Grace's notes. Shared drives: the roadmap.
  await expect(picker.getByRole("tab", { name: "Recent" })).toHaveAttribute("aria-selected", "true");
  await picker.getByRole("option", { name: new RegExp(`Brief ${stamp}`) }).click();
  await picker.getByRole("tab", { name: "My files" }).click();
  await picker.getByRole("button", { name: `Open Plans ${stamp}` }).click();
  await expect(picker.getByRole("navigation", { name: "Folder" })).toContainText(`Plans ${stamp}`);
  await picker.getByRole("option", { name: new RegExp(`Budget ${stamp}`) }).click();
  await picker.getByRole("tab", { name: "Shared with me" }).click();
  await picker.getByRole("option", { name: new RegExp(`Their notes ${stamp}`) }).click();
  await picker.getByRole("tab", { name: "Shared drives" }).click();
  await picker.getByRole("button", { name: `Open Team ${stamp}` }).click();
  await picker.getByRole("option", { name: new RegExp(`Roadmap ${stamp}`) }).click();
  await expect(picker.getByText("4 selected")).toBeVisible();
  // Search finds across the tabs; the folder itself is not a file Chat takes as a card, so it opens instead.
  await picker.getByRole("searchbox", { name: "Search in Drive" }).fill(`Brief ${stamp}`);
  await expect(picker.getByRole("listbox", { name: "Search results" }).getByRole("option")).toHaveCount(1);
  await expect(picker.getByRole("option", { name: new RegExp(`Brief ${stamp}`) })).toHaveAttribute("aria-selected", "true");
  await picker.getByRole("searchbox", { name: "Search in Drive" }).fill("");

  // Upload: from the device into Chat/<the space> in Ada's Drive, chosen at once.
  await picker.getByRole("tab", { name: "Upload" }).click();
  await picker.locator('input[type="file"]').setInputFiles({ name: `minutes-${stamp}.txt`, mimeType: "text/plain", buffer: Buffer.from("minutes") });
  await expect(picker.getByRole("list", { name: "Uploads" })).toContainText("Uploaded");
  await expect(picker.getByText("5 selected")).toBeVisible();
  await test.info().attach("od3-picker", { body: await picker.screenshot(), contentType: "image/png" });
  await picker.getByRole("button", { name: "Insert" }).click();
  await expect(picker).toHaveCount(0);
  const files = await (await ada.request.get(api("files"))).json() as Entry[];
  const uploaded = files.find((entry) => entry.name === `minutes-${stamp}.txt`)!;
  const place = files.find((entry) => entry.id === uploaded.parentId)!;
  expect([place.name, files.find((entry) => entry.id === place.parentId)?.name]).toEqual([`Picker ${stamp}`, "Chat"]);
  const { folder: prepared } = await call<{ folder: string }>(ada, "chat.upload.prepare", { conversation: room.id });
  expect(prepared).toBe(place.id);

  // Grace cannot open Ada's files: the platform's dialog says so and shares them from there, with a role.
  const field = ada.getByRole("textbox", { name: "Message", exact: true });
  await field.fill(`Files ${stamp}`);
  await field.press("Enter");
  const access = ada.getByRole("dialog", { name: "Some people can't open these files" });
  await expect(access.getByRole("list", { name: "Who can't open the files" })).toContainText("Grace Hopper");
  await expect(access.getByRole("list", { name: "Who can't open the files" })).toContainText(`Brief ${stamp}`);
  await expect(access.getByRole("list", { name: "Who can't open the files" })).not.toContainText(`Their notes ${stamp}`);
  await test.info().attach("od3-access-dialog", { body: await access.screenshot(), contentType: "image/png" });
  await access.getByRole("radio", { name: /Share with these people/ }).check();
  await access.getByRole("combobox", { name: "Access" }).selectOption("commenter");
  await access.getByRole("button", { name: "Share and send" }).click();
  await expect(access).toHaveCount(0);
  await expect(timeline(ada)).toContainText(`Files ${stamp}`);
  // Grace may open and comment on the brief now; the roadmap's drive keeps its own members.
  const brieflyShared = await call<{ role: string | null }>(grace, "drive.access.explain", { id: brief });
  expect(brieflyShared.role).toBe("commenter");

  // Where each file was sent is recorded on it, for whoever may read it (OD3-AT-06).
  for (const id of [brief, inFolder, theirs, inDrive, uploaded.id]) {
    const sent = await call<Sent[]>(ada, "drive.file.sent.list", { id });
    expect(sent.map((entry) => [entry.app, entry.place, entry.name, entry.by.id])).toEqual([["chat", room.id, `Picker ${stamp}`, adaId]]);
  }
  expect((await call<Sent[]>(grace, "drive.file.sent.list", { id: brief })).length).toBe(1);
});
