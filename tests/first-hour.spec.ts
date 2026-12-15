import { expect, test } from "@playwright/test";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";
import { tool } from "./support/workspace";
import { turnOnWithDefaults } from "./support/features";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

for (const upload of [true, false]) test(upload
  ? "SUT-09: an upload becomes a first-hour proposal in the Agent and its activity; declining leaves the file unchanged"
  : "SUT-09: with no upload, a first-day note is proposed and declining creates no file", async ({ page }) => {
  test.setTimeout(150_000);
  const server = await freshServer(`${CORE},files,drive,office,models,copilot,calendar`, "embedded");
  const model = await startModelStub();
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByLabel("Provider")).toBeVisible();
    const capability = async (id: string, input: object = {}) => {
      const response = await page.request.post(`${server.origin}/workspace-api/capabilities/${id}`, { data: input });
      expect(response.status(), id).toBe(200);
      return response.json();
    };
    const connection = await capability("models.connection.create", { preset: "openai-compatible", name: "Test model", address: model.url, key: STUB_KEY });
    await capability("models.connection.test", { id: connection.id });
    for (const [kind, name] of [["chat", "gpt-4.1"], ["fast", "gpt-4.1-mini"]]) {
      await capability("models.default.set", { kind, model: { connection: connection.id, model: name } });
    }
    await turnOnWithDefaults(capability, ["copilot.agentWork"]);
    await capability("copilot.agent.get");
    await capability("copilot.policy.update", { key: "copilot.agentProactive", value: true, expectedVersion: 0 });
    const timeZone = new Date().getUTCHours() === 23 ? "Asia/Tokyo" : "UTC";
    await capability("calendar.workinghours.save", { expectedVersion: 0, rules: { timeZone, workingDays: [1, 2, 3, 4, 5, 6, 7], hours: [{ start: "00:00", end: "23:59" }], holidays: [], exceptions: [] } });

    if (upload) {
      await page.goto(server.origin + "/#/drive");
      await page.getByLabel("File upload").setInputFiles({ name: "Weekly report.txt", mimeType: "text/plain", buffer: Buffer.from("A real upload.") });
      const report = page.getByRole("main").getByTitle("Weekly report.txt", { exact: true });
      await expect(report).toBeVisible();
      await expect(report).toHaveText("Weekly report");
    }
    const title = upload ? "Weekly report.txt" : "My first day with my Workspace Agent";
    await page.goto(server.origin + "/#/agent");
    const proposal = page.locator(`.ag-proposal[data-capability='${upload ? "drive.file.update" : "office.document.create"}']`);
    // The no-upload check is scheduled a minute after personal opt-in. Leave the real Agent page open for its normal refresh.
    await expect(proposal).toContainText(title, { timeout: upload ? 20000 : 110000 });
    if (!upload) {
      const requests = await tool(page.request, "workspace_request_list", { role: "decider" }, server.origin) as { capability?: string; input?: { kind?: string; name?: string } }[];
      const note = requests.filter(item => item.capability === "office.document.create");
      expect(note).toHaveLength(1);
      expect(note[0].input).toMatchObject({ kind: "doc", name: title });
    }
    await proposal.getByRole("link", { name: "Open the request" }).click();
    // The Agent page also shows the title and a Decline button while the request page loads.
    const request = page.getByRole("main").filter({ has: page.getByRole("link", { name: "All requests", exact: true }) });
    await expect(request).toContainText(title);
    await request.getByRole("region", { name: "Your decision" }).getByRole("button", { name: "Decline", exact: true }).click();
    await expect(request.getByRole("status")).toContainText("Declined");
    await page.goto(server.origin + "/#/agent");
    await expect(proposal).toHaveCount(0);
    await page.getByRole("link", { name: "Open its activity in My agents" }).click();
    await expect(page.getByRole("list", { name: "Activity", exact: true })).toContainText(title);

    const files = await capability("drive.file.list") as { id: string; name: string }[];
    expect(files.some(entry => entry.name === "My first day with my Workspace Agent")).toBe(false);
    if (upload) {
      const file = files.find(entry => entry.name === "Weekly report.txt")!;
      const response = await page.request.get(`${server.origin}/workspace-api/files/${file.id}`);
      expect(response.ok()).toBe(true);
      expect((await response.json()).starred).toBeFalsy();
    }
  } finally {
    await server.stop();
    await model.close();
  }
});
