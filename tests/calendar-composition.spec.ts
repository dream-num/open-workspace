import { expect, test, type Locator, type Page } from "@playwright/test";
import { call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

/** An IME may send its confirming Enter after compositionend, still marked with key code 229. */
async function confirmCandidate(page: Page, field: Locator, candidate: string, committed: string) {
  await field.focus();
  const ime = await page.context().newCDPSession(page);
  try {
    await ime.send("Input.imeSetComposition", { text: candidate, selectionStart: candidate.length, selectionEnd: candidate.length });
    await expect(field).toHaveValue(candidate);
    await ime.send("Input.insertText", { text: committed });
    const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 };
    await ime.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...enter });
    await ime.send("Input.dispatchKeyEvent", { type: "keyUp", ...enter });
  } finally {
    await ime.detach();
  }
}

test("GAT-24: input-method confirmation keeps a Calendar guest in the field until the organizer adds them", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [organizer] = pages;
  try {
    await visit(organizer, "#/calendar/week/2026-11-20");
    const side = organizer.getByRole("complementary", { name: "Calendars" });
    await side.getByRole("button", { name: "Create", exact: true }).click();
    await side.getByRole("menuitem", { name: "Event", exact: true }).click();
    const event = organizer.getByRole("dialog", { name: "New event" });
    const guest = event.getByLabel("Add guests");
    // Leaving the guest field must not invite everyone in a matching contact label.
    await organizer.route("**/capabilities/contacts.addressbook.search", route => route.fulfill({ json: {
      results: [{ kind: "label", source: "label", id: "label:team", name: "Team", memberUserIds: ["first", "second"], memberCount: 2 }],
      more: false,
    } }), { times: 1 });
    await guest.fill("Team");
    await expect(event.getByRole("option", { name: /Team/ })).toBeVisible();
    await expect(event.getByRole("listbox")).toBeInViewport({ ratio: 1 });
    await guest.press("Tab");
    await expect(event.getByRole("listbox")).toHaveCount(0);
    await expect(event.getByRole("list", { name: "Guests" })).toHaveCount(0);
    await guest.clear();
    await confirmCandidate(organizer, guest, "Grace", "Grace Hopper");
    await expect(guest).toHaveValue("Grace Hopper");
    await expect(event.getByRole("button", { name: "Remove Grace Hopper" })).toHaveCount(0);
    await guest.press("Enter");
    await expect(event.getByRole("list", { name: "Guests" })).toContainText("Grace Hopper");
    await expect(guest).toHaveValue("");
    await event.getByRole("button", { name: "Close", exact: true }).click();

    const person = organizer.getByRole("combobox", { name: "Search for people" });
    await confirmCandidate(organizer, person, "Grace", "Grace Hopper");
    await expect(person).toHaveValue("Grace Hopper");
    await expect(side.getByRole("list", { name: "People shown" })).toHaveCount(0);
    await person.press("Enter");
    await expect(side.getByRole("list", { name: "People shown" })).toContainText("Grace Hopper");
  } finally {
    await closeAccounts(pages);
  }
});

test("GAT-24: input-method confirmation keeps a task title private until it is created", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [, ada] = pages;
  const title = `会議資料 ${Date.now()}`;
  const listTitle = `資料 ${Date.now()}`;
  const lists = async () => (await call<{ id: string; title: string }[]>(ada, "todos.list.list")).filter(list => list.title === listTitle);
  const matching = async (name: string) => (await call<{ items: { id: string; title: string }[] }>(ada, "todos.item.list", { timeZone: "UTC" })).items.filter(item => item.title === name);
  try {
    await visit(ada, "#/calendar/tasks");
    const side = ada.getByRole("complementary", { name: "Tasks" });
    await side.getByRole("button", { name: "Create new list" }).click();
    const name = side.getByLabel("Name of the new list");
    await confirmCandidate(ada, name, "しりょう", listTitle);
    await expect(name).toHaveValue(listTitle);
    expect(await lists()).toHaveLength(0);
    await name.press("Enter");
    const card = ada.getByRole("region", { name: listTitle });
    await expect(card).toBeVisible();
    expect(await lists()).toHaveLength(1);
    await card.getByRole("button", { name: "Add a task" }).click();
    const field = card.getByLabel("Title");
    await confirmCandidate(ada, field, "かいぎしりょう", title);
    await expect(field).toHaveValue(title);
    expect(await matching(title)).toHaveLength(0);
    await field.press("Enter");
    await expect(card.getByRole("button", { name: title, exact: true })).toBeVisible();
    expect(await matching(title)).toHaveLength(1);

    await card.getByRole("button", { name: title, exact: true }).click();
    const stepTitle = `配布 ${Date.now()}`;
    const step = ada.getByRole("dialog", { name: "Task", exact: true }).getByLabel("Add a step");
    await confirmCandidate(ada, step, "はいふ", stepTitle);
    await expect(step).toHaveValue(stepTitle);
    expect(await matching(stepTitle)).toHaveLength(0);
    await step.press("Enter");
    await expect(step).toHaveValue("");
    await expect.poll(async () => (await matching(stepTitle)).length).toBe(1);
  } finally {
    try {
      for (const list of await lists()) await call(ada, "todos.list.delete", { list: list.id });
    } finally {
      await closeAccounts(pages);
    }
  }
});
