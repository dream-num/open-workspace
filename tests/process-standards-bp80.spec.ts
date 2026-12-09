import { expect, test } from "@playwright/test";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * BP80 — Process Standards at the Edges UI E2E (Y.8; XSY-BP-008, XSY-BP-AT-06).
 *
 * Verifies in real Chrome:
 *   1. Plain-language section headings & controls ("Export for process analysis tools" and
 *      "Import process log or diagram") in `Admin › Reporting › Processes`.
 *   2. Importing an OCEL 2.0 JSON log through the UI adds the process to the catalog and displays
 *      the import summary (cases/events/objects + warnings) and recent imports table.
 *   3. Importing a BPMN 2.0 diagram adds a declared process to the catalog.
 *   4. Exporting via "Export for process analysis tools" works for OCEL 2.0 JSON, XES, and
 *      BPMN 2.0 (displaying the explicit partial-export notice & omitted features list).
 */

test("BP80: Admin exports for process analysis tools (OCEL 2.0, XES, partial BPMN 2.0) and imports process logs & BPMN diagrams in plain-language UI", async ({ page, request }) => {
  await startEmpty({ request });
  const api = async (id: string, input: object) => {
    const res = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
    expect(res.status(), `${id} failed: ${await res.text()}`).toBe(200);
    return res.json();
  };

  // Seed a stub model connection so the Reporting › Processes page is accessible (matches BP59 E2E).
  const stubConn = await api("models.connection.create", {
    preset: "self-hosted",
    name: "BP80 Standards E2E Stub",
    address: "http://127.0.0.1:1/v1",
    models: ["stub-chat"],
    private: true,
  }) as { id: string };

  try {
    // BP93: Enable `ai.operations` (default OFF) so Admin › Reporting › Processes is accessible.
    await api("admin.featureSuites.set", { suiteId: "ai.operations", enabled: true });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/#/admin/p/models.processes");

    const exportSection = page.getByTestId("process-standards-export-section");
    const importSection = page.getByTestId("process-standards-import-section");
    await expect(exportSection).toBeVisible();
    await expect(importSection).toBeVisible();

    // Plain-language wording check (XSY-BP-008)
    await expect(exportSection.getByRole("heading", { name: "Export for process analysis tools" })).toBeVisible();
    await expect(importSection.getByRole("heading", { name: "Import process log or diagram" })).toBeVisible();

    // 1. Import an OCEL 2.0 JSON log via the UI
    const sampleOcel = JSON.stringify({
      objectTypes: [
        { name: "Case", attributes: [] },
        { name: "CustomInvoice", attributes: [] },
      ],
      eventTypes: [
        { name: "Receive Invoice", attributes: [] },
        { name: "Approve Payment", attributes: [] },
      ],
      objects: [
        { id: "case:inv-100", type: "Case" },
        { id: "inv:100", type: "CustomInvoice" },
      ],
      events: [
        {
          id: "e1",
          type: "Receive Invoice",
          time: "2026-11-10T09:00:00.000Z",
          attributes: [{ name: "role", value: "AP Clerk" }],
          relationships: [
            { objectId: "case:inv-100", qualifier: "belongs_to_case" },
            { objectId: "inv:100", qualifier: "invoice" },
          ],
        },
        {
          id: "e2",
          type: "Approve Payment",
          time: "2026-11-10T12:00:00.000Z",
          attributes: [{ name: "role", value: "Controller" }, { name: "outcome_status", value: "completed_in_business_terms" }],
          relationships: [{ objectId: "case:inv-100", qualifier: "belongs_to_case" }],
        },
      ],
    });

    await importSection.getByTestId("process-standards-import-format").selectOption("ocel2_json");
    await importSection.getByTestId("process-standards-import-source").fill("ap-invoices-q4.ocel.json");
    await importSection.getByTestId("process-standards-import-process-name").fill("Accounts Payable Q4");
    await importSection.getByTestId("process-standards-import-payload").fill(sampleOcel);
    await importSection.getByTestId("process-standards-import-btn").click();

    const importResult = importSection.getByTestId("process-standards-import-result");
    await expect(importResult).toBeVisible();
    await expect(importResult).toContainText("Accounts Payable Q4");
    await expect(importResult).toContainText("1 cases");
    await expect(importResult).toContainText("2 events");
    await expect(importSection.getByTestId("process-standards-imports-table")).toContainText("ap-invoices-q4.ocel.json");
    await expect(importSection.getByTestId("process-standards-imports-table")).toContainText("Object-centric activity log (OCEL 2.0 JSON)");

    // 2. Import a BPMN 2.0 process diagram via the UI
    const sampleBpmn = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="Defs_UI">
  <bpmn:process id="proc_ui_review" name="Contract Sign-off Diagram">
    <bpmn:startEvent id="s1" name="Draft Ready"/>
    <bpmn:userTask id="t1" name="Legal Review"/>
    <bpmn:serviceTask id="t2" name="Archive Signed PDF"/>
    <bpmn:endEvent id="e1" name="Completed"/>
    <bpmn:sequenceFlow id="f1" sourceRef="s1" targetRef="t1"/>
    <bpmn:sequenceFlow id="f2" sourceRef="t1" targetRef="t2"/>
    <bpmn:sequenceFlow id="f3" sourceRef="t2" targetRef="e1"/>
  </bpmn:process>
</bpmn:definitions>`;
    await importSection.getByTestId("process-standards-import-format").selectOption("bpmn2");
    await importSection.getByTestId("process-standards-import-source").fill("contract-signoff.bpmn");
    await importSection.getByTestId("process-standards-import-process-name").fill("Contract Sign-off Diagram");
    await importSection.getByTestId("process-standards-import-payload").fill(sampleBpmn);
    await importSection.getByTestId("process-standards-import-btn").click();

    await expect(importResult).toContainText("Contract Sign-off Diagram");
    await expect(page.locator('[data-process-slug="contract-sign-off-diagram"]')).toBeVisible();

    // 3. Export OCEL 2.0 JSON via "Export for process analysis tools" (selected process scope)
    await page.locator('[data-process-slug="accounts-payable-q4"]').click();
    await exportSection.getByTestId("process-standards-export-format").selectOption("ocel2_json");
    await exportSection.getByTestId("process-standards-export-scope").selectOption("selected");
    await exportSection.getByTestId("process-standards-export-btn").click();
    const exportResult = exportSection.getByTestId("process-standards-export-result");
    await expect(exportResult).toBeVisible();
    await expect(exportResult).toContainText("-ocel2.json");
    await expect(exportSection.getByTestId("process-standards-download-btn")).toBeVisible();

    // 4. Export XES via "Export for process analysis tools" (all workspace activity)
    await exportSection.getByTestId("process-standards-export-format").selectOption("xes");
    await exportSection.getByTestId("process-standards-export-scope").selectOption("all");
    await exportSection.getByTestId("process-standards-export-btn").click();
    await expect(exportResult).toContainText(".xes");
    await expect(exportResult).toContainText("1849-2023");

    // 5. Export BPMN 2.0 via "Export for process analysis tools" and verify stated-partial notice!
    await exportSection.getByTestId("process-standards-export-format").selectOption("bpmn2");
    await exportSection.getByTestId("process-standards-export-btn").click();
    await expect(exportResult).toContainText(".bpmn");
    const partialNotice = exportSection.getByTestId("process-standards-partial-notice");
    await expect(partialNotice).toBeVisible();
    await expect(partialNotice).toContainText(/Partial diagram export/i);
    await expect(partialNotice).toContainText(/process_slo_thresholds/i);
  } finally {
    await request.post(`${SERVER}/workspace-api/capabilities/admin.featureSuites.set`, { data: { suiteId: "ai.operations", enabled: false } }).catch(() => undefined);
    await request.post(`${SERVER}/workspace-api/capabilities/models.connection.remove`, { data: { id: stubConn.id } }).catch(() => undefined);
  }
});
