import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, make, prepareAccounts, visit } from "./support/accounts";

/*
 * The workspace's one Drive picker and its dialog of who cannot open a file (OD3, decision 0093, points 5 to 7), from
 * Chat, where every part of it is in use: a file chosen from each tab and by search, the options of the place (several,
 * up to 20, folders opened), Upload into Chat/<conversation> in the uploader's Drive, a member who cannot open the
 * file, sharing from the dialog with a role, and where the file was sent recorded on it. Mail's and Copilot's use of
 * the same picker is in mail.spec.ts, mail-core.spec.ts and copilot.spec.ts, which this package moved onto it. Then the
 * keyboard alone, the limit and a phone's width. Choosing folders and refusing protected files is in
 * chat-space-agent.spec.ts, for a space's agent.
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
  await ada.getByRole("button", { name: "Add", exact: true }).click();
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
  // The action reads on its color, whatever the app around the dialog says of its own buttons.
  await expect(picker.getByRole("button", { name: "Insert" })).toHaveCSS("color", "rgb(255, 255, 255)");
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

  // Where each file was sent is recorded on it once the message has gone (OD3-AT-06), for Ada and for Grace, who is in the space.
  for (const id of [brief, inFolder, theirs, inDrive, uploaded.id]) {
    await expect.poll(async () => (await call<Sent[]>(ada, "drive.file.sent.list", { id })).map((entry) => [entry.app, entry.place, entry.name, entry.by.id]))
      .toEqual([["chat", room.id, `Picker ${stamp}`, adaId]]);
  }
  expect((await call<Sent[]>(grace, "drive.file.sent.list", { id: brief })).length).toBe(1);
  await visit(ada, "#/search?" + new URLSearchParams({ q: "Brief " + stamp + " source:chat" }).toString());
  await expect(ada.getByRole("group", { name: "Search filters" }).getByRole("button", { name: "Chat", exact: true })).toBeVisible();
  await expect(ada.getByText("Brief " + stamp, { exact: true }).first()).toBeVisible();
});

test("OD3-AT-01, OD3-AT-05: by the keyboard alone, a file in a folder is found, chosen and sent, and the sender offers no role above their own", async () => {
  test.setTimeout(180_000);
  const [hedy, ada, grace] = accounts;
  const stamp = Date.now();
  const [adaId, graceId, hedyId] = [await idOf(ada), await idOf(grace), await idOf(hedy)];
  // Hedy's document, which Ada may comment on and pass on as a viewer or commenter; Grace's own stays hers.
  const draft = await make(hedy, "doc", `Draft ${stamp}`);
  await call(hedy, "drive.access.grant", { id: draft, subject: { kind: "user", id: adaId }, role: "commenter" });
  await call(hedy, "drive.access.settings.update", { id: draft, key: "collaborators.invite", value: "viewer", expectedVersion: 0 });
  const hidden = `Private ${stamp}`;
  await make(grace, "doc", hidden);
  const folder = await make(ada, "folder", `000 Keys ${stamp}`);
  const inner = await make(ada, "folder", `Inner ${stamp}`, folder);
  await make(ada, "doc", `Deep ${stamp}`, inner);
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Keys ${stamp}`, people: [graceId, hedyId] });

  await visit(ada, `#/chat/c/${room.id}`);
  await ada.getByRole("button", { name: "Add", exact: true }).press("Enter");
  const opener = ada.getByRole("button", { name: "Add from Drive" });
  await expect(opener).toBeVisible();
  await opener.focus();
  await ada.keyboard.press("Enter");
  const picker = ada.getByRole("dialog", { name: "Add from Drive" });
  const search = picker.getByRole("searchbox", { name: "Search in Drive" });
  await expect(search).toBeFocused();
  // What Ada may not read is not there, in no tab and by no search.
  await ada.keyboard.type(hidden);
  await expect(picker.getByRole("status").filter({ hasText: "No files match your search" })).toBeVisible();
  await expect(picker.getByRole("option")).toHaveCount(0);
  await search.fill("");

  // The tabs are one stop, and the arrows go between them; so is the list.
  await ada.keyboard.press("Tab");
  await expect(picker.getByRole("tab", { name: "Recent" })).toBeFocused();
  await ada.keyboard.press("ArrowRight");
  await expect(picker.getByRole("tab", { name: "My files" })).toBeFocused();
  await expect(picker.getByRole("tab", { name: "My files" })).toHaveAttribute("aria-selected", "true");
  await expect(picker.getByRole("tabpanel", { name: "My files" })).toBeVisible();
  await ada.keyboard.press("End");
  await expect(picker.getByRole("tab", { name: "Upload" })).toBeFocused();
  await ada.keyboard.press("Home");
  await ada.keyboard.press("ArrowRight");
  await ada.keyboard.press("Tab");
  await ada.keyboard.press("Home");
  const row = (name: string) => picker.getByRole("option", { name: new RegExp(`${name} ${stamp}`) });
  await expect(picker.getByRole("option").first()).toBeFocused();
  // Down to the folder, into it and into the one inside, up again by Backspace onto the folder left.
  for (let step = 0; step < 50 && !await row("000 Keys").evaluate((element) => element === document.activeElement); step++) await ada.keyboard.press("ArrowDown");
  await expect(row("000 Keys")).toBeFocused();
  await expect(row("000 Keys")).toHaveAccessibleName(/Folder/);
  await ada.keyboard.press("Enter");
  await expect(row("Inner")).toBeFocused();
  await ada.keyboard.press("ArrowRight");
  await expect(row("Deep")).toBeFocused();
  await ada.keyboard.press("Backspace");
  await expect(row("Inner")).toBeFocused();
  await ada.keyboard.press("Enter");
  // Space chooses and takes back.
  await ada.keyboard.press("Space");
  await expect(row("Deep")).toHaveAttribute("aria-selected", "true");
  await expect(picker.getByRole("status").filter({ hasText: "1 selected" })).toBeVisible();
  await ada.keyboard.press("Space");
  await expect(row("Deep")).toHaveAttribute("aria-selected", "false");
  // From the search, down goes to what it found; Enter chooses it and ends the choice.
  await search.focus();
  await ada.keyboard.type(`Draft ${stamp}`);
  await expect(picker.getByRole("option")).toHaveCount(1);
  await ada.keyboard.press("ArrowDown");
  await expect(row("Draft")).toBeFocused();
  await ada.keyboard.press("Enter");
  await expect(picker).toHaveCount(0);

  // One file and one person who cannot open it, as a mention is: share with a role Ada may give, go on, or cancel.
  const field = ada.getByRole("textbox", { name: "Message", exact: true });
  await field.fill(`Draft for you ${stamp}`);
  await field.press("Enter");
  const access = ada.getByRole("dialog", { name: "Some people can't open these files" });
  const lacking = access.getByRole("list", { name: "Who can't open the files" });
  await expect(lacking).toContainText("Grace Hopper");
  await expect(lacking).not.toContainText("Hedy Lamarr");
  await access.getByRole("radio", { name: /Share with these people/ }).check();
  expect(await access.getByRole("combobox", { name: "Access" }).locator("option").evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value))).toEqual(["viewer", "commenter"]);
  // Escape cancels: nothing is sent, nothing shared, and the message is still there.
  await ada.keyboard.press("Escape");
  await expect(access).toHaveCount(0);
  await expect(field).toContainText(`Draft for you ${stamp}`);
  expect((await grace.request.get(api(`files/${draft}`))).status()).toBe(404);
  // Going on without sharing sends it, and gives nobody access.
  await field.press("Enter");
  await access.getByRole("radio", { name: "Don't share" }).check();
  await access.getByRole("button", { name: "Send without sharing" }).click();
  await expect(access).toHaveCount(0);
  await expect(timeline(ada)).toContainText(`Draft for you ${stamp}`);
  expect((await grace.request.get(api(`files/${draft}`))).status()).toBe(404);
  // Hedy, who owns the draft and is in the space, reads where it was sent.
  await expect.poll(async () => (await call<Sent[]>(hedy, "drive.file.sent.list", { id: draft })).map((entry) => [entry.place, entry.by.id])).toEqual([[room.id, adaId]]);
});

test("OD3-AT-02: the limit holds, for uploads too, and the picker says what stayed out", async () => {
  test.setTimeout(180_000);
  const [, ada, grace] = accounts;
  const stamp = Date.now();
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Options ${stamp}`, people: [await idOf(grace)] });
  await make(ada, "doc", `Open ${stamp}`);
  await visit(ada, `#/chat/c/${room.id}`);
  await ada.getByRole("button", { name: "Add", exact: true }).click();
  await ada.getByRole("button", { name: "Add from Drive" }).click();
  const picker = ada.getByRole("dialog", { name: "Add from Drive" });
  // Chat takes at most 20 files with a message: of 21 from the device, the last stays out, and the picker says so.
  await picker.getByRole("tab", { name: "Upload" }).click();
  await picker.locator('input[type="file"]').setInputFiles(Array.from({ length: 21 }, (_, at) => ({ name: `part-${stamp}-${String(at).padStart(2, "0")}.txt`, mimeType: "text/plain", buffer: Buffer.from(`part ${at}`) })));
  await expect(picker.getByText("You can add up to 20 files. 1 file wasn't uploaded.")).toBeVisible();
  await expect(picker.getByText("20 selected")).toBeVisible({ timeout: 60_000 });
  await picker.getByRole("searchbox", { name: "Search in Drive" }).fill(`part-${stamp}-20`);
  await expect(picker.getByRole("option")).toHaveCount(0);
  await picker.getByRole("searchbox", { name: "Search in Drive" }).fill(`Open ${stamp}`);
  const open = picker.getByRole("option", { name: new RegExp(`Open ${stamp}`) });
  await expect(open).toHaveAttribute("aria-disabled", "true");
  await expect(open).toContainText("You can add up to 20 files");
  // One given up makes room for it.
  await picker.getByRole("searchbox", { name: "Search in Drive" }).fill(`part-${stamp}-00`);
  await picker.getByRole("option").click();
  await picker.getByRole("searchbox", { name: "Search in Drive" }).fill(`Open ${stamp}`);
  await open.click();
  await expect(open).toHaveAttribute("aria-selected", "true");
  await expect(picker.getByText("20 selected")).toBeVisible();
  await picker.getByRole("button", { name: "Cancel" }).click();
});

test("OD3: a folder found by search opens where it is, a long list is drawn as one goes down it, and an upload that failed can be tried again", async () => {
  test.setTimeout(240_000);
  const [, ada, grace] = accounts;
  const stamp = Date.now();
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Places ${stamp}`, people: [await idOf(grace)] });
  const drive = await call<{ id: string }>(ada, "drive.drive.create", { name: `Board ${stamp}` });
  const inside = await make(ada, "folder", `Minutes ${stamp}`, drive.id);
  await make(ada, "doc", `July ${stamp}`, inside);
  const many = await make(ada, "folder", `Many ${stamp}`);
  for (let at = 0; at < 130; at += 10) await Promise.all(Array.from({ length: 10 }, (_, each) => make(ada, "doc", `Row ${String(at + each).padStart(3, "0")} ${stamp}`, many)));
  await visit(ada, `#/chat/c/${room.id}`);
  await ada.getByRole("button", { name: "Add", exact: true }).click();
  await ada.getByRole("button", { name: "Add from Drive" }).click();
  const picker = ada.getByRole("dialog", { name: "Add from Drive" });
  const search = picker.getByRole("searchbox", { name: "Search in Drive" });
  const path = picker.getByRole("navigation", { name: "Folder" });

  // A shared drive's folder, found by search: its tab and its whole path, with the drive first.
  await search.fill(`Minutes ${stamp}`);
  const folder = picker.getByRole("option", { name: new RegExp(`Minutes ${stamp}`) });
  // Folders look as they do in Drive: filled, in the color of text that is not the point.
  await expect(folder.locator(".fp-folder")).toBeVisible();
  await folder.click();
  await expect(picker.getByRole("tab", { name: "Shared drives" })).toHaveAttribute("aria-selected", "true");
  await expect(path.getByRole("button")).toHaveText(["Shared drives", `Board ${stamp}`, `Minutes ${stamp}`]);
  await expect(picker.getByRole("option")).toHaveText([new RegExp(`July ${stamp}`)]);
  await path.getByRole("button", { name: `Board ${stamp}` }).click();
  await expect(folder).toBeVisible();

  // 130 rows: the first hundred are drawn, the rest as one comes near them, by wheel or by key.
  await search.fill(`Many ${stamp}`);
  await picker.getByRole("option").click();
  await expect(picker.getByRole("tab", { name: "My files" })).toHaveAttribute("aria-selected", "true");
  const rows = picker.getByRole("option");
  await expect(rows).toHaveCount(100);
  await expect(rows.first()).toHaveAttribute("aria-setsize", "130");
  await rows.first().focus();
  await ada.keyboard.press("End");
  await expect(picker.getByRole("option", { name: new RegExp(`Row 129 ${stamp}`) })).toBeFocused();
  await expect(rows).toHaveCount(130);
  await search.fill(String(stamp));
  await expect(rows).toHaveCount(100);
  await picker.locator(".fp-body").evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await expect(picker.getByRole("option", { name: new RegExp(`Row 129 ${stamp}`) })).toBeAttached();
  await expect(rows).not.toHaveCount(100);

  // The server cannot take an upload for a moment: the row says why, and it goes by trying again.
  await picker.getByRole("tab", { name: "Upload" }).click();
  const uploads = picker.getByRole("list", { name: "Uploads" });
  await ada.route("**/workspace-api/**", (route) => route.request().method() !== "GET" && /\/files(\/|\?|$)|uploads?/.test(new URL(route.request().url()).pathname) ? route.abort() : route.continue());
  const name = `notes-with-a-name-longer-than-the-row-is-wide-so-that-it-has-to-be-cut-${stamp}.txt`;
  await picker.locator('input[type="file"]').setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from("notes") });
  const again = uploads.getByRole("button", { name: `Upload ${name} again` });
  await expect(again).toBeVisible();
  await expect(uploads).toContainText("The server couldn't be reached. Check your connection and try again.");
  await expect(picker.getByRole("button", { name: "Insert" })).toBeDisabled();
  await test.info().attach("od3-upload-failed", { body: await picker.screenshot(), contentType: "image/png" });
  await ada.unroute("**/workspace-api/**");
  await again.click();
  await expect(uploads).toContainText("Uploaded");
  await expect(again).toHaveCount(0);
  await expect(picker.getByText("1 selected")).toBeVisible();
  await picker.getByRole("button", { name: "Cancel" }).click();
});

test("OD3 at a phone's width: the picker takes the window, and the dialog of who cannot open fits it", async () => {
  test.setTimeout(120_000);
  const [, ada, grace] = accounts;
  const stamp = Date.now();
  const size = ada.viewportSize()!;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Phone ${stamp}`, people: [await idOf(grace)] });
  // Ada's interface in a language, or as it was.
  const speak = async (value?: string) => {
    const { version } = (await call<{ preferences: { uiLocale: { version: number } } }>(ada, "localization.preferences.get")).preferences.uiLocale;
    if (value) await call(ada, "localization.preferences.update", { changes: { uiLocale: { value, expectedVersion: version } } });
    else await call(ada, "localization.preferences.reset", { expectedVersions: { uiLocale: version } });
  };
  const long = `A plan with a name much longer than a phone is wide, kept whole for whoever reads it ${stamp}`;
  await make(ada, "doc", long);
  try {
    await ada.setViewportSize({ width: 360, height: 640 });
    await visit(ada, `#/chat/c/${room.id}`);
    await ada.getByRole("button", { name: "Add", exact: true }).click();
    await ada.getByRole("button", { name: "Add from Drive" }).click();
    const picker = ada.getByRole("dialog", { name: "Add from Drive" });
    expect(await picker.boundingBox()).toEqual({ x: 0, y: 0, width: 360, height: 640 });
    const file = picker.getByRole("option", { name: new RegExp(`reads it ${stamp}`) });
    await file.click();
    await expect(file).toHaveAttribute("aria-selected", "true");
    const inside = (locator: ReturnType<Page["locator"]>) => locator.evaluate((element) => element.scrollWidth <= element.clientWidth);
    expect(await inside(picker.locator(".fp-body"))).toBe(true);
    const insert = (await picker.getByRole("button", { name: "Insert" }).boundingBox())!;
    expect(insert.x + insert.width).toBeLessThanOrEqual(360);
    expect(insert.y + insert.height).toBeLessThanOrEqual(640);
    await test.info().attach("od3-picker-phone", { body: await ada.screenshot(), contentType: "image/png" });
    await picker.getByRole("button", { name: "Insert" }).click();
    const field = ada.getByRole("textbox", { name: "Message", exact: true });
    await field.fill(`From a phone ${stamp}`);
    await ada.getByRole("button", { name: "Send message" }).click();
    const access = ada.getByRole("dialog", { name: "Some people can't open these files" });
    await expect(access).toBeVisible();
    const box = (await access.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(360);
    expect(box.y + box.height).toBeLessThanOrEqual(640);
    expect(await inside(access)).toBe(true);
    await test.info().attach("od3-access-phone", { body: await ada.screenshot(), contentType: "image/png" });
    await access.getByRole("button", { name: "Cancel" }).click();

    // In Chinese, the Upload tab: everything fits, and what is chosen there goes in.
    await speak("zh-CN");
    await ada.reload();
    await ada.getByRole("button", { name: "添加", exact: true }).click();
    await ada.getByRole("button", { name: "从云端硬盘添加" }).click();
    const inChinese = ada.getByRole("dialog", { name: "从云端硬盘添加" });
    const uploadTab = inChinese.getByRole("tab", { name: "上传", exact: true });
    await uploadTab.click();
    await expect(uploadTab).toBeInViewport({ ratio: 1 });
    await inChinese.locator('input[type="file"]').setInputFiles({ name: `手机里的一份名字很长的会议记录文件以便看看它在窄屏上如何显示-${stamp}.txt`, mimeType: "text/plain", buffer: Buffer.from("notes") });
    await expect(inChinese.getByRole("list", { name: "上传" })).toContainText("已上传");
    expect(await inside(inChinese.locator(".fp-body"))).toBe(true);
    await test.info().attach("od3-upload-phone-zh", { body: await ada.screenshot(), contentType: "image/png" });
    await inChinese.getByRole("button", { name: "取消" }).click();
  } finally {
    await speak();
    await ada.setViewportSize(size);
  }
});
