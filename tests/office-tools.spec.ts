import { expect, test } from "@playwright/test";
import { cell, downloadSnapshot, saved, startEmpty, tool } from "./support/workspace";

/*
 * The document tools for presentations, smart tables and whiteboards, and the export into Drive (T1), as a person sees
 * what a program did: the editor opens the slides, records and notes the tools made, a change made while the file is
 * open arrives in it, an export is a file in Drive, and each call is a task of the documents queue in Admin (T5).
 */
test.beforeEach(startEmpty);

/** The text a downloaded snapshot holds anywhere, for a check that a value is in it. */
const text = (snapshot: unknown) => JSON.stringify(snapshot);

test("a presentation a program wrote opens with its slides, and a slide it changes while open arrives (T1)", async ({ page, request }) => {
  test.setTimeout(90_000);
  const deck = await tool(request, "office_document_create", { kind: "slide", name: "Quarterly review" });
  await tool(request, "office_slide_add", { id: deck.id, slides: [
    { layout: "title", title: "Quarterly review", body: "Second quarter" },
    { title: "Results", body: "Revenue up 12%\nCosts flat", notes: "Start with revenue." },
  ] });
  await page.goto(`/#/file/${deck.id}`);
  await saved(page);
  const opened = await downloadSnapshot(page);
  expect(opened.data.slideOrder).toHaveLength(2);
  expect(text(opened)).toContain("Revenue up 12%");
  // The slide's title is what the program put in the layout's title placeholder.
  const second = opened.data.slides[opened.data.slideOrder[1]];
  expect(Object.values(second.elements as Record<string, { placeholder?: { type: string }; text?: string }>)
    .find((element) => element.placeholder?.type === "title")?.text).toBe("Results");

  // A program retitles the slide while the presentation is open: the editor has it a moment later.
  await tool(request, "office_slide_change", { id: deck.id, change: "set_title", slide: 2, text: "Results by region" });
  await expect.poll(async () => text(await downloadSnapshot(page)), { timeout: 20_000 }).toContain("Results by region");
});

test("a smart table and a whiteboard a program filled open with its records and notes (T1)", async ({ page, request }) => {
  test.setTimeout(90_000);
  const base = await tool(request, "office_document_create", { kind: "base", name: "Orders" });
  await tool(request, "office_base_reshape", { id: base.id, change: "add_field", name: "Status", type: "singleSelect", options: ["Open", "Shipped"] });
  await tool(request, "office_base_write", { id: base.id, records: [{ values: { Name: "Paper order", Status: "Open" } }] });
  await page.goto(`/#/file/${base.id}`);
  await saved(page);
  expect(text(await downloadSnapshot(page))).toContain("Paper order");

  const board = await tool(request, "office_document_create", { kind: "board", name: "Retrospective" });
  await tool(request, "office_board_add", { id: board.id, items: [
    { type: "sticky", key: "good", text: "Shipped on time", color: "green" },
    { type: "shape", key: "next", text: "Fewer meetings", shape: "diamond" },
    { type: "connector", from: "good", to: "next" },
  ] });
  await page.goto(`/#/file/${board.id}`);
  await saved(page);
  const drawn = text(await downloadSnapshot(page));
  expect(drawn).toContain("Shipped on time");
  expect(drawn).toContain("Fewer meetings");
});

test("an export a program asks for is a file in Drive, and each call is a task of the documents queue in Admin (T1, T5)", async ({ page, request }) => {
  const book = await tool(request, "office_document_create", { kind: "sheet", name: "Budget", rows: [["Item", "Cost"], ["Paper", 12]] });
  const exported = await tool(request, "office_document_export", { id: book.id });
  expect(exported).toMatchObject({ name: "Budget.xlsx", kind: "upload" });
  await page.goto("/");
  await expect(cell(page, "Budget.xlsx")).toBeVisible();

  // Admin › Reporting › Tasks: the calls, done, and the queue they waited in.
  await page.goto("/#/admin");
  await page.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Tasks", exact: true }).click();
  const tasks = page.getByRole("table", { name: "Tasks" });
  await expect(tasks.getByRole("row").filter({ hasText: "office.document.export" }).first()).toContainText("Done");
  await expect(tasks.getByRole("row").filter({ hasText: "office.document.create" }).first()).toContainText("Done");
  const queues = page.getByRole("table", { name: "Queues" });
  await expect(queues.getByRole("row").filter({ has: page.getByRole("cell", { name: "documents", exact: true }) })).toContainText("1 at once, 1 per organization");
});
