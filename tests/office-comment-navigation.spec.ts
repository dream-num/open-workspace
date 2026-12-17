import { expect, test, type Page } from "@playwright/test";
import { PAGE, api, call, closeAccounts, prepareAccounts, remove, sessionUserId, visit } from "./support/accounts";
import { saved } from "./support/workspace";

const documents = {
  sheet: { rows: [["Departure", "Arrival"]] },
  doc: { text: "Departure and arrival times" },
  slide: { slides: [{ title: "Departure", body: "Arrival" }] },
  board: {},
  base: {},
};

type Kind = keyof typeof documents;
interface Thread { threadId: string; commentId: string }
interface Listing { threads: { resolved: boolean; comments: { text: string; replyToCommentId?: string }[] }[] }

async function places(page: Page, kind: Kind, id: string) {
  if (kind === "sheet") return [{ cell: "A1" }, { cell: "B1" }];
  if (kind === "doc") return [{ quote: "Departure" }, { quote: "arrival" }];
  if (kind === "slide") {
    // The Slides panel lists the current page only. Comment on two different elements of that page.
    const { slides: [slide] } = await call<{ slides: { id: string; elements: { id: string }[] }[] }>(page, "office.slide.read", { id });
    return slide.elements.map((element) => ({ pageId: slide.id, elementId: element.id }));
  }
  if (kind === "board") {
    const { added } = await call<{ added: string[] }>(page, "office.board.add", { id, items: [{ type: "sticky", text: "Departure" }, { type: "sticky", text: "Arrival" }] });
    return added.map((elementId) => ({ elementId }));
  }
  const { records } = await call<{ records: { id: string }[] }>(page, "office.base.write", { id, records: [{ values: { Name: "Departure" } }, { values: { Name: "Arrival" } }] });
  return records.map((record) => ({ recordId: record.id }));
}

const panel = (page: Page) => page.locator('[data-u-comp="sidebar"]');
const active = (page: Page) => panel(page).locator('[data-comment-active="true"]');

async function openComments(page: Page) {
  // In Docs the caret can already have opened the panel.
  const heading = panel(page).getByText("Comments", { exact: true });
  await expect(async () => {
    if (!await heading.isVisible()) await page.getByRole("button", { name: "Comments", exact: true }).first().click();
    await expect(heading).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
}

for (const kind of [...Object.keys(documents) as Kind[], "smartdoc"] as const) {
  test(`${kind}: the comment mention notification selects the intended discussion`, async ({ browser }) => {
    test.setTimeout(120_000);
    const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
    const [, ada, grace] = accounts;
    const editor = kind === "smartdoc" ? "doc" : kind;
    const { id } = await call<{ id: string }>(ada, "office.document.create", { kind, name: "Trip schedule", ...documents[editor] });
    try {
      const person = await sessionUserId(grace);
      await call(ada, "drive.access.grant", { id, subject: { kind: "user", id: person }, role: "commenter" });
      const [first, second] = await places(ada, editor, id);
      await call(ada, "office.comment.add", { id, ...first, text: "Leaving early?" });
      const { threadId, commentId } = await call<Thread>(ada, "office.comment.add", {
        id, ...second, text: "Check arrival", mentions: [{ person }],
      });
      const alert = async () => (await call<{ notifications: { link?: string }[] }>(grace, "notifications.notification.list", {
        sources: [{ app: "office", category: "mention" }],
      })).notifications.find(entry => entry.link?.startsWith(`/#/file/${id}?`));
      await expect.poll(alert, { timeout: 25_000 }).toMatchObject({ link: `/#/file/${id}?commentId=${commentId}` });
      await visit(grace, (await alert())!.link!.slice(1));
      await saved(grace, 60_000);
      await expect(active(grace)).toHaveAttribute("data-comment-thread-id", threadId, { timeout: 12_000 });
      await expect(active(grace).locator(`[data-comment-id="${commentId}"]`)).toBeInViewport();
    } finally {
      await remove(ada, id);
      await closeAccounts(accounts);
    }
  });
}

for (const kind of Object.keys(documents) as Kind[]) {
  test(`${kind}: navigate discussions and open the copied link as another commenter`, async ({ browser }) => {
    test.setTimeout(180_000);
    const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
    const [, ada, grace] = accounts;
    const files: string[] = [];
    try {
      const { id } = await call<{ id: string }>(ada, "office.document.create", { kind, name: "Trip schedule", ...documents[kind] });
      files.push(id);
      await call(ada, "drive.access.grant", { id, subject: { kind: "user", id: await sessionUserId(grace) }, role: "commenter" });
      const [departure, arrival] = await places(ada, kind, id);
      await call(ada, "office.comment.add", { id, ...departure, text: "Leaving early?" });
      const { threadId, commentId } = await call<Thread>(ada, "office.comment.add", { id, ...arrival, text: "When do we arrive?" });

      await visit(ada, `#/file/${id}`);
      await saved(ada, 90_000);
      await openComments(ada);
      const cards = panel(ada).locator("[data-comment-thread-id]");
      await expect(cards).toHaveCount(2);
      await cards.first().locator("[data-comment-id]").click();
      await expect(cards.first()).toHaveAttribute("data-comment-active", "true");
      await expect(active(ada).locator("[data-comment-prev]")).toBeDisabled();
      await active(ada).locator("[data-comment-next]").click();
      await expect(cards.last()).toHaveAttribute("data-comment-active", "true");
      await expect(active(ada).locator("[data-comment-next]")).toBeDisabled();
      await active(ada).locator("[data-comment-prev]").click();
      await expect(cards.first()).toHaveAttribute("data-comment-active", "true");

      const target = panel(ada).locator(`[data-comment-thread-id="${threadId}"]`);
      const root = target.locator(`[data-comment-id="${commentId}"]`);
      await root.getByText("When do we arrive?", { exact: true }).click();
      await expect(active(ada)).toHaveAttribute("data-comment-thread-id", threadId);
      await ada.bringToFront();
      await root.hover();
      const more = root.getByRole("button", { name: "More options", exact: true });
      await more.click();
      const menu = ada.locator("[data-comment-menu]:visible");
      await expect(menu.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
      await expect(menu.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
      await expect(menu.locator(".office-comment-translate")).toHaveCount(0);
      await more.click();
      await expect(menu).toHaveCount(0);
      await ada.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: PAGE });
      await target.locator("[data-comment-copy]").click();
      const clipboard = () => ada.evaluate(() => navigator.clipboard.readText());
      await expect.poll(clipboard).toContain(`${PAGE}/#/file/${id}?`);
      const link = await clipboard();
      expect(new URLSearchParams(link.split("?")[1]).get("commentThread")).toBe(threadId);

      // No manual panel or card click on the receiving side.
      await grace.bringToFront();
      await grace.goto("about:blank");
      await grace.goto(link);
      await saved(grace, 90_000);
      await expect(active(grace)).toHaveAttribute("data-comment-thread-id", threadId, { timeout: 20_000 });
      await expect(active(grace).locator(`[data-comment-id="${commentId}"]`)).toBeInViewport();
      await active(grace).locator("canvas").last().click();
      await grace.keyboard.type("Before noon");
      await active(grace).getByRole("button", { name: "Reply", exact: true }).last().click();
      const kept = async () => (await call<Listing>(ada, "office.comment.list", { id, threadId })).threads[0];
      await expect.poll(async () => (await kept()).comments.map((comment) => comment.text.trim())).toEqual(["When do we arrive?", "Before noon"]);
      expect((await kept()).comments[1].replyToCommentId).toBeUndefined();
      await ada.bringToFront();
      await expect(target.locator("[data-comment-id]")).toHaveCount(2);
      await expect(target.locator("[data-comment-id] [data-comment-resolve]")).toHaveCount(0);
      await target.locator("[data-comment-resolve]").click();
      await expect.poll(async () => (await kept()).resolved).toBe(true);
    } finally {
      try { await remove(ada, ...files); }
      finally { await closeAccounts(accounts); }
    }
  });
}

test("a configured translator offers 19 targets and keeps a translation only in the open view", async ({ browser }) => {
  const accounts = await prepareAccounts(browser, "Ada Lovelace");
  const [, reader] = accounts;
  const files: string[] = [];
  try {
    const { id } = await call<{ id: string }>(reader, "office.document.create", { kind: "sheet", name: "Readiness", rows: [["Site"]] });
    files.push(id);
    const { commentId, threadId } = await call<Thread>(reader, "office.comment.add", { id, cell: "A1", text: "Le site est prêt." });
    await reader.route("**/workspace-api/capabilities?availability=*office.comment.translate*", async (route) => {
      const response = await route.fetch();
      const catalog = await response.json();
      const action = "office.comment.translate";
      await route.fulfill({ response, json: [...catalog.filter((item: { id: string }) => item.id !== action), { id: action, availability: { state: "ready" } }] });
    });
    const requests: unknown[] = [];
    await reader.route(api("capabilities/office.comment.translate"), async (route) => {
      requests.push(route.request().postDataJSON());
      await route.fulfill({ json: { text: "The site is ready." } });
    });
    const open = async () => {
      await visit(reader, `#/file/${id}`);
      await saved(reader, 60_000);
      await openComments(reader);
    };
    await open();
    const row = panel(reader).locator(`[data-comment-id="${commentId}"]`);
    await row.hover();
    await row.locator("[data-comment-more]").click();
    const menu = reader.locator("[data-comment-menu]");
    await menu.locator(".office-comment-translate").hover();
    const targets = menu.locator(".office-comment-languages button");
    await expect(targets).toHaveCount(19);
    expect(requests).toHaveLength(0);
    await menu.getByRole("button", { name: "English", exact: true }).click();
    await expect(row).toContainText("The site is ready.");
    expect(requests).toEqual([{ id, threadId, commentId, to: "en-US" }]);
    await open();
    await expect(row).toContainText("Le site est prêt.");
    await expect(row).not.toContainText("The site is ready.");
    expect(requests).toHaveLength(1);
  } finally {
    try { await remove(reader, ...files); }
    finally { await closeAccounts(accounts); }
  }
});
