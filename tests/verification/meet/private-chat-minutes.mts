import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { test } from "node:test";
import { chromium, expect } from "@playwright/test";
import { createServer } from "vite";
import { configureMinutes } from "../../../apps/api/src/minutes.testing.ts";
import { accountsServer, turnOnWithDefaults } from "../../../apps/api/src/testing.ts";
import { finishedRecording } from "../../../apps/api/src/transcription.testing.ts";
import { freePort } from "../../support/first-run.ts";
import { startModelStub } from "../../support/model-stub.mjs";

test("an employee's open private Chat follows the current meeting minutes and loses the deleted source", { timeout: 160_000 }, async t => {
  const port = await freePort();
  const url = "http://127.0.0.1:" + port;
  const models = await startModelStub();
  t.after(() => models.close());
  const app = await accountsServer(t, { WORKSPACE_URL: url, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "100",
    WORKSPACE_MODULES: "files,drive,office,admin,organization,authorization,localization,models,copilot,calendar,rtc,meet,chat,recording,transcription,minutes" });
  const admin = await app.person("admin", "owner", "default", 300_000);
  const employee = await app.person("employee", "member", "default", 300_000);
  const colleague = await app.person("colleague", "member", "default", 300_000);
  await app.database.accounts.addAdministrator("admin@example.com", Date.now());
  await app.database.accounts.claimAdministrator("admin@example.com", "admin");
  const configure = (id: string, input: object) => app.capability(id, input, admin);
  async function call(id: string, input: object = {}, who = employee) {
    const response = await app.capability(id, input, who);
    assert.equal(response.status, 200, id + ": " + response.body.message);
    return response.body;
  }
  async function script(model: string, responses: object[]) {
    const response = await fetch("http://127.0.0.1:" + models.port + "/stub/script", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, responses }),
    });
    assert.ok(response.ok);
  }
  await configureMinutes(configure, models);
  const [connection] = await call("models.connection.list", {}, admin);
  await call("models.default.set", { kind: "fast", model: { connection: connection.id, model: "gpt-4.1-mini" } }, admin);
  await turnOnWithDefaults(configure, ["copilot.agentWork", "copilot.assistant"]);
  const timeZone = new Date().getUTCHours() === 23 ? "Asia/Tokyo" : "UTC";
  await call("calendar.workinghours.save", { expectedVersion: 0, rules: { timeZone, workingDays: [1, 2, 3, 4, 5, 6, 7],
    hours: [{ start: "00:00", end: "23:59" }], holidays: [], exceptions: [] } });
  await call("copilot.agent.get");

  const { id: recording } = await finishedRecording(app.database, app.data, "employee", "default");
  const decision = "Keep the east entrance open.";
  await script("whisper-1", [{ transcript: { task: "transcribe", language: "en", duration: 0.12, text: decision,
    segments: [{ type: "transcript.text.segment", id: "entrance", start: 0.01, end: 0.10, speaker: "A", text: decision }] } }]);
  const { transcript } = await call("transcription.transcript.create", { recording });
  await expect.poll(async () => (await call("transcription.transcript.get", { transcript })).state).toBe("ready");
  const source = await call("transcription.transcript.get", { transcript });
  await script("gpt-4.1", [{ text: JSON.stringify({ items: [{ kind: "decision", text: decision, segments: [source.segments[0].segmentId], due: null }] }) }]);
  const { summary } = await call("minutes.summary.generate", { transcript, expectedRevision: source.revision });
  await expect.poll(async () => (await call("minutes.summary.get", { summary })).state).toBe("ready");
  const minutes = await call("minutes.summary.get", { summary });

  process.env.WORKSPACE_SERVER = await app.server.app.listen({ host: "127.0.0.1", port: 0 });
  const client = await createServer({ logLevel: "error", server: { host: "127.0.0.1", port, strictPort: true,
    fs: { allow: [process.cwd(), await realpath("node_modules/.pnpm")] } } });
  await client.listen();
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 } });
    await context.addCookies([{ name: "ow_session", value: employee.cookie.slice(employee.cookie.indexOf("=") + 1), url }]);
    const page = await context.newPage();
    await page.goto(url + "/#/chat/agent");
    const original = page.getByText(decision, { exact: true });
    await expect(original).toBeVisible({ timeout: 60_000 });
    assert.deepEqual((await call("copilot.agent.conversation.get", {}, colleague)).notices, []);
    const open = page.getByRole("link", { name: "Open recording, transcript and minutes" });
    await expect(open).toHaveAttribute("href", "#/file/" + recording);
    await open.click();
    await expect(page.getByRole("heading", { name: "Transcript", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Meeting minutes", exact: true })).toBeVisible();
    await page.goBack();
    await expect(original).toBeVisible();

    const edited = "Use the west entrance instead.";
    await call("minutes.summary.edit", { summary, expectedRevision: minutes.revision, item: 0, text: edited });
    const current = page.getByText(edited, { exact: true });
    await expect(current).toBeVisible({ timeout: 35_000 });
    await expect(original).toHaveCount(0);
    await call("recording.recording.delete", { recording });
    await expect(current).toHaveCount(0, { timeout: 35_000 });
    await expect(open).toHaveCount(0);
  } finally {
    await browser.close();
    await client.close();
  }
});
