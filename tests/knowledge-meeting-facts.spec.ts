import { expect, test } from "@playwright/test";
import { configureMinutes } from "../apps/api/src/minutes.testing.ts";
import { openWorkspaceDatabase } from "../platform/database/src/open.ts";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";
import { startModelStub } from "./support/model-stub.mjs";
import { weeklyReportActions } from "./support/weekly-report-actions.ts";

test("an organizer enables meeting extraction and opens a cited decision at its original audio", async ({ page }) => {
  const server = await freshServer(CORE + ",files,drive,rtc,meet,recording,transcription,minutes,models,todos,calendar,knowledge", "embedded");
  const models = await startModelStub();
  const db = await openWorkspaceDatabase(server.databaseUrl ? "postgres" : "sqlite", { directory: server.data, url: server.databaseUrl });
  const capability = async (name: string, data: object) => {
    const response = await page.request.post(server.origin + "/workspace-api/capabilities/" + name, { headers: { origin: server.origin }, data });
    return { status: response.status(), body: await response.json() };
  };
  const call = async (name: string, data: object) => {
    const reply = await capability(name, data);
    expect(reply.status, name + " " + JSON.stringify(reply.body)).toBe(200);
    return reply.body;
  };
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toHaveCount(0);
    await expect.poll(() => db.accounts.hasAdministratorSignIn()).toBe(true);
    const session = () => page.request.get(server.origin + "/workspace-api/session").then(r => r.json());
    await expect.poll(async () => Boolean((await session()).principal?.workspace?.id)).toBe(true);
    const { principal } = await session();
    await configureMinutes(capability, models);
    const { id: connection } = await call("models.connection.create", { name: "Private meeting model", private: true, preset: "openai-compatible", address: models.url, key: models.key });
    expect((await call("models.connection.test", { id: connection })).ok).toBe(true);
    const model = "gpt-4.1-mini";
    await call("models.use.update", { use: "knowledge.extract", model: { connection, model }, fallbacks: [], expectedVersion: 0 });
    await call("models.feature.enable", { feature: "knowledge.meetingFacts", expectedVersion: 0 });
    const decision = "The budget review moved to noon.";
    const { recording, script } = await weeklyReportActions(db, server.blobs, principal.user.id, principal.workspace.id, models.port,
      [{ kind: "decision", text: decision, segments: ["mic-1:2", "mic-1:1"], owner: null, due: null }]);
    const { transcript } = await call("transcription.transcript.create", { recording });
    await expect.poll(async () => (await call("transcription.transcript.get", { transcript })).state).toBe("ready");
    const { summary } = await call("minutes.summary.generate", { transcript });
    await expect.poll(async () => (await call("minutes.summary.get", { summary })).state).toBe("ready");
    const { revision } = await call("minutes.summary.get", { summary });
    await script(model, { text: JSON.stringify({ observations: [{ point: 3, kind: "Decision", quote: decision, confidence: 0.93 }] }) });
    await page.goto(server.origin + "/#/admin/knowledge");
    const setting = page.getByRole("region", { name: "Extract decisions and actions from meeting minutes" });
    await setting.getByRole("button", { name: "Change" }).click();
    await setting.getByRole("checkbox").check();
    await setting.getByRole("button", { name: "Save" }).click();
    await expect.poll(async () => (await call("knowledge.entity.search", { type: "Decision", query: "noon" })).entities.length, { timeout: 20_000 }).toBe(1);
    const catalog = page.getByRole("region", { name: "Knowledge ontology" });
    await catalog.getByLabel("Entity type or relation").selectOption("Decision");
    await catalog.getByLabel("Search your accessible examples").fill("noon");
    await catalog.getByRole("button", { name: "Find examples" }).click();
    await catalog.getByRole("combobox", { name: "Example", exact: true }).selectOption({ label: decision });
    const cited = catalog.getByRole("link", { name: "Open cited minutes" });
    const href = "#/meet/minutes/" + summary + "/2/" + revision;
    await expect(cited).toHaveAttribute("href", href);
    await cited.click();
    const target = page.getByRole("listitem").filter({ has: page.locator("q", { hasText: decision }) });
    await expect(target).toBeFocused();
    await target.getByRole("button", { name: "0:06" }).click();
    await expect.poll(() => page.getByLabel("Play the recording").evaluate((media: HTMLMediaElement) => media.currentTime)).toBeGreaterThanOrEqual(5.72);
    await test.info().attach("meeting-decision-with-source", { body: await target.screenshot(), contentType: "image/png" });
    await page.goto(server.origin + "/" + href + "/1");
    const laterCitation = page.locator("span[tabindex='-1']").filter({ hasText: "Prepare the staffing forecast." });
    await expect(laterCitation).toBeFocused();
    await call("minutes.summary.edit", { summary, expectedRevision: revision, item: 2, text: "The review moved to 13:00." });
    await page.reload();
    await expect(page.getByRole("alert")).toHaveText("This cited meeting item is unavailable.");
  } finally { await db.close(); await models.close(); await server.stop(); }
});
