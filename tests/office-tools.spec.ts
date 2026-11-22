import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { cell, downloadSnapshot, saved, SERVER, startEmpty, tool } from "./support/workspace";

/*
 * The document tools for presentations, smart tables and whiteboards, and the export into Drive (T1), as a person sees
 * what a program did: the editor opens the slides, records and notes the tools made, a change made while the file is
 * open arrives in it, and an export is a file in Drive.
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
  await page.reload();
  await saved(page);
  expect(text(await downloadSnapshot(page))).toContain("Results by region");
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--experimental-strip-types", "apps/cli/src/main.ts", "office", "slide", "read", "--id", deck.id,
  ], { env: { ...process.env, WORKSPACE_SERVER: SERVER, XDG_CONFIG_HOME: test.info().outputPath("config") } });
  expect(JSON.parse(stdout).slides[1].elements).toEqual(expect.arrayContaining([expect.objectContaining({ text: "Results by region" })]));
});

test("a smart table and a whiteboard a program filled open with its records and notes (T1)", async ({ page, request }) => {
  test.setTimeout(90_000);
  const base = await tool(request, "office_document_create", { kind: "base", name: "Orders" });
  await tool(request, "office_base_reshape", { id: base.id, change: "add_field", name: "Status", type: "singleSelect", options: ["Open", "Shipped"] });
  const written = await tool(request, "office_base_write", { id: base.id, records: [{ values: { Name: "Paper order", Status: "Open" } }] });
  const automation = async (id: string, input: object) => {
    const response = await request.post(`${SERVER}/workspace-api/capabilities/automation.${id}`, { data: input });
    expect(response.ok(), await response.text()).toBe(true);
    return response.json();
  };
  const flow = await automation("flow.create", { definition: {
    document: { dsl: "1.0.0", namespace: "default", name: "ship-order", version: "1.0.0", title: "Ship an order" },
    do: [{ ship: { call: "office.base.write:1@default", with: {
      id: base.id, records: [{ id: written.records[0].id, values: { Name: "Shipped paper order", Status: "Shipped" } }],
    } } }],
  } });
  try {
    await automation("flow.turnon", { id: flow.id, revision: flow.draftRevision });
    const run = await automation("flow.run", { id: flow.id, mode: "live" });
    await expect.poll(async () => (await automation("run.get", { id: run.run })).state, { timeout: 20_000 }).toBe("done");
  } finally {
    await automation("flow.delete", { id: flow.id });
  }
  await page.goto(`/#/file/${base.id}`);
  await saved(page);
  expect(text(await downloadSnapshot(page))).toContain("Shipped paper order");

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

test("an export requested by a program appears in Drive (T1)", async ({ page, request }) => {
  const book = await tool(request, "office_document_create", { kind: "sheet", name: "Budget", rows: [["Item", "Cost"], ["Paper", 12]] });
  const queued = await tool(request, "office_document_export", { id: book.id });
  const getTask = () => tool(request, "workspace_task_get", { id: queued.id });
  await expect.poll(async () => (await getTask()).state, { timeout: 30_000 }).toBe("done");
  const exported = (await getTask()).output;
  expect(exported).toMatchObject({ name: "Budget.xlsx", kind: "upload" });
  await page.goto("/");
  await expect(cell(page, "Budget.xlsx")).toBeVisible();
  const content = await request.get(`/workspace-api/files/${exported.id}/content`);
  expect(content.status()).toBe(200);
  expect((await content.body()).subarray(0, 2).toString()).toBe("PK");
});
