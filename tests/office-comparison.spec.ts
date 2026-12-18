import { expect, test } from "@playwright/test";
import { saved, SERVER, startEmpty, tool } from "./support/workspace";

test.beforeEach(startEmpty);

for (const kind of ["sheet", "doc", "smartdoc", "slide", "board", "base"]) {
  test(`a retained ${kind} revision opens the shared Office comparison (T1)`, async ({ request, page }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const project = await tool(request, "projects_project_create", { title: "Renewal" });
    const { id } = await tool(request, "office_document_create", {
      name: "Terms", kind,
      ...(kind === "sheet" ? { rows: [["Seats", "Amount"], [20, "=A2*3"]] } : {}),
      ...(kind === "doc" || kind === "smartdoc" ? { text: "Annual plan" } : {}),
    });
    const office = (name: string, input: object = {}) => tool(request, "office_" + name, { id, ...input });
    if (kind === "slide") await office("slide_add", { slides: [{ layout: "title_and_body", title: "Plan", body: "Monthly" }] });
    if (kind === "base") await office("base_reshape", { change: "add_field", type: "singleSelect", name: "Stage", options: ["Approved"] });
    const { nativeRevision } = await office("version_current");
    await tool(request, "projects_project_bind", {
      projectId: project.id, resource: { workspace: project.workspaceId, type: "drive.file", id },
      bindingRole: "supporting", pinnedRevision: "collab:" + nativeRevision, pinnedNativeRevision: nativeRevision,
    });

    if (kind === "sheet") {
      await office("sheet_write", { cell: "A2", rows: [[25, "=A2*4"]] });
      await page.goto("/#/file/" + id);
      await saved(page);
      const first = (await office("version_current")).nativeRevision;
      await page.getByRole("button", { name: "Bold", exact: true }).click();
      await expect.poll(async () => (await office("version_current")).nativeRevision).toBeGreaterThan(first);
      await saved(page);
      await page.goto("about:blank");
      await office("sheet_reshape", { change: "add_sheet", name: "Expansion" });
    }
    if (kind === "doc" || kind === "smartdoc") {
      const response = await request.post(SERVER + "/workspace-api/capabilities/office.doc.write", {
        data: { id, mode: "append", text: "Renew for one year" },
      });
      expect(response.ok()).toBeTruthy();
    }
    if (kind === "slide") await office("slide_change", { change: "set_body", slide: 1, text: "Annually" });
    if (kind === "board") await office("board_add", { items: [{ type: "sticky", key: "terms", text: "Annual billing" }] });
    if (kind === "base") await office("base_write", { records: [{ values: { Name: "Budget", Stage: "Approved" } }] });

    const latest = (await office("version_current")).nativeRevision;
    await page.goto("/#/projects/p/" + project.id);
    await page.getByRole("button", { name: "Compare versions", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Compare versions" });
    await expect(dialog.locator("[data-unit-comparison-viewer]")).toBeVisible({ timeout: 30000 });
    await expect(dialog.getByRole("button", { name: /Confirm merge|Reject|Ask for changes/ })).toHaveCount(0);
    if (kind === "sheet") {
      const panes = dialog.getByTestId("readonly-workbook-view");
      await expect(panes).toHaveCount(2);
      for (const pane of await panes.all()) await expect(pane.locator("canvas:visible").first()).toBeVisible({ timeout: 15000 });
      const entry = (cell: string) => dialog.getByRole("button", { name: new RegExp("^" + cell + "\\b") });
      await expect(entry("A1")).toHaveCount(0);
      await expect(entry("A2")).toBeVisible();
      await dialog.getByRole("button", { name: "Formula changes only" }).click();
      await expect(entry("A2")).toHaveCount(0);
      await entry("B2").click();
      await expect(dialog.getByTestId("base-workbook-diff-fx-text")).toContainText("=A2*3");
      await expect(dialog.getByTestId("target-workbook-diff-fx-text")).toContainText("=A2*4");
      await dialog.getByText("Formatting", { exact: true }).click();
      await expect(entry("B2")).toHaveCount(0);
      await entry("A1").click();
      await expect(dialog.getByTestId("base-workbook-diff-fx-cell")).toHaveText("A1");
      await dialog.getByText("Content", { exact: true }).click();
      const tabs = dialog.getByTestId("workbook-diff-sheet-tab");
      await tabs.filter({ hasText: "Expansion" }).click();
      await expect(panes).toHaveCount(1);
      await expect(dialog.getByText("Not present on this side")).toBeVisible();
      await expect(dialog.getByTestId("base-workbook-diff-fx-text")).toHaveText("—");
      await tabs.first().click();
      await expect(panes).toHaveCount(2);
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(dialog.getByPlaceholder("Search changes")).toBeInViewport();
      const stacked = await panes.evaluateAll(elements => elements.map(element => {
        const { width, top, height } = element.getBoundingClientRect();
        return { width, top, height };
      }));
      expect(stacked[0].width).toBeGreaterThan(300);
      expect(stacked[1].width).toBeGreaterThan(300);
      expect(stacked[1].top).toBeGreaterThan(stacked[0].top + stacked[0].height);
      await dialog.locator("aside header button[aria-expanded=true]").click();
      await dialog.locator(".oc-layout > button[aria-expanded=false]").click();
      await expect(dialog.getByPlaceholder("Search changes")).toBeInViewport();
      await page.setViewportSize({ width: 1440, height: 900 });
      await dialog.getByPlaceholder("Search changes").fill("A2");
      await expect(entry("A2")).toBeVisible();
      // An earlier target remains comparable when the collaboration log has been compacted.
      await page.route("**/fetchmissing?*", route => route.fulfill({ json: { changesets: [] } }));
      await dialog.getByRole("combobox", { name: "Compare with" }).selectOption({ label: "Revision 2" });
      await expect(dialog.getByTestId("target-diff-ref-label")).toHaveAttribute("title", "Revision 2");
      const method = dialog.getByRole("button", { name: "How versions are compared" });
      const details = dialog.getByText(/These two versions are compared directly/);
      await expect(details).toHaveCount(0);
      await method.click();
      await expect(details).toBeVisible();
      await method.click();
      await expect(details).toHaveCount(0);
      await expect(entry("A2")).toBeVisible();
    } else {
      const changes = dialog.locator("aside button[aria-pressed]");
      await expect(changes.first()).toBeVisible();
      await changes.last().click();
      await expect(changes.last()).toHaveAttribute("aria-pressed", "true");
      if (kind === "base") {
        await expect(dialog.getByTestId("base-raw-diff-right")).toContainText("Approved");
        await expect(dialog.getByTestId("base-raw-diff-left")).not.toContainText("Approved");
      } else {
        await expect(dialog.locator("[data-native-diff-ready=true]")).toHaveCount(2, { timeout: 15000 });
      }
    }
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect((await office("version_current")).nativeRevision).toBe(latest);
    expect(errors).toEqual([]);
  });
}
