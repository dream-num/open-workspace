import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { realpath } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";
import { createServer } from "vite";
import { accountsServer, turnOnWithDefaults } from "../../../apps/api/src/testing.ts";
import { createMediasoupEngine } from "../../../services/media/mediasoup.ts";
import { createMediaService } from "../../../services/media/registry.ts";
import { serveMedia } from "../../../services/media/server.ts";
import { freePort } from "../../support/first-run.ts";
import { synthesizedMicrophone } from "../../support/microphone.ts";
import { startModelStub } from "../../support/model-stub.mjs";

// The standalone drill needs Chrome and services/media's pinned native worker. All model traffic stays on loopback.
test("only an addressed final from the employee's meeting microphone creates a private calendar task", { timeout: 150_000 }, async t => {
  const port = await freePort();
  const pageUrl = "http://127.0.0.1:" + port;
  const secret = randomBytes(32).toString("hex");
  const engine = await createMediasoupEngine({ workers: 1, listenIp: "127.0.0.1", ports: [42020, 42100] });
  const media = serveMedia({ service: createMediaService({ engine, nodeId: "desktop-test" }), secret });
  const mediaPort = await media.listen(0, "127.0.0.1");
  t.after(() => media.close());
  const app = await accountsServer(t, {
    WORKSPACE_URL: pageUrl, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "150",
    WORKSPACE_MODULES: "files,drive,office,organization,authorization,localization,admin,models,copilot,calendar,rtc,meet,chat",
    WORKSPACE_RTC_MEDIA_URL: "http://127.0.0.1:" + mediaPort, WORKSPACE_RTC_MEDIA_SECRET: secret, WORKSPACE_RTC_GRANT_KEY: randomBytes(32).toString("hex"),
  });
  const owner = await app.person("owner", "owner", "default", 300_000);
  const employee = await app.person("abi", "member", "default", 300_000);
  await app.database.accounts.addAdministrator("owner@example.com", Date.now());
  await app.database.accounts.claimAdministrator("owner@example.com", "owner");
  async function call(id: string, input: object = {}, who = employee) {
    const reply = await app.capability(id, input, who);
    assert.equal(reply.status, 200, id + " " + reply.body.message);
    return reply.body;
  }
  const stub = await startModelStub();
  t.after(() => stub.close());
  const script = (model: string, responses: object[]) => fetch("http://127.0.0.1:" + stub.port + "/stub/script", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model, responses }),
  });
  const title = "Meeting microphone follow-up";
  await script("whisper-1", [
    { transcript: { text: "They asked Robin about the calendar." } },
    { transcript: { text: "Hey Robin, add a calendar event for the follow-up." } },
  ]);
  await script("gpt-4.1", [{ toolCalls: [{ name: "calendar_event_create", arguments: {
    title, time: { kind: "zoned", start: "2027-06-10T09:00", end: "2027-06-10T09:30", timeZone: "UTC" },
  } }] }, { text: "I created your private follow-up." }]);
  const connection = await call("models.connection.create", { name: "Local rehearsal", preset: "openai-compatible", address: stub.url, key: stub.key }, owner);
  assert.equal((await call("models.connection.test", { id: connection.id }, owner)).ok, true);
  for (const [kind, model] of [["chat", "gpt-4.1"], ["fast", "gpt-4.1-mini"], ["transcription", "whisper-1"]]) {
    await call("models.default.set", { kind, model: { connection: connection.id, model } }, owner);
  }
  await turnOnWithDefaults((id, input) => app.capability(id, input, owner), ["copilot.assistant", "copilot.dictation"]);
  const profile = await call("copilot.agent.get");
  await call("copilot.agent.update", { name: "Robin", expectedVersion: profile.version });
  const { session } = await call("copilot.agent.conversation.get", { includeNotices: false });
  const { meeting } = await call("meet.meeting.create");
  process.env.WORKSPACE_SERVER = await app.server.app.listen({ host: "127.0.0.1", port: 0 });
  const dependencies = await realpath("node_modules/.pnpm");
  const client = await createServer({ server: { host: "127.0.0.1", port, strictPort: true, fs: { allow: [process.cwd(), dependencies] } }, logLevel: "error" });
  await client.listen();
  const browser = await chromium.launch({ channel: "chrome", args: ["--autoplay-policy=no-user-gesture-required"] });
  try {
    const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 } });
    await context.addCookies([{ name: "ow_session", value: employee.cookie.slice(employee.cookie.indexOf("=") + 1), url: pageUrl }]);
    const page = await context.newPage();
    const microphone = await synthesizedMicrophone(page, pageUrl, true);
    await page.goto(pageUrl + "/#/meet/" + meeting.code);
    await page.getByRole("button", { name: "Join now", exact: true }).click();
    const enable = page.getByRole("button", { name: "Let my agent listen to my microphone", exact: true });
    await expect(enable).toBeDisabled();
    await page.getByRole("button", { name: "Turn on microphone", exact: true }).click();
    await expect(enable).toHaveAccessibleDescription(/workspace speech provider transcribes your meeting microphone/);
    await enable.click();
    const listening = page.getByText("Your microphone · Say “Robin” followed by your request.");
    await expect(listening).toBeVisible();
    assert.deepEqual(await microphone.tracks(), ["live"]);
    await microphone.pulse();
    await expect.poll(async () => {
      const requests = await (await fetch("http://127.0.0.1:" + stub.port + "/stub/requests")).json();
      return requests.filter((r: { path: string }) => r.path === "/v1/audio/transcriptions").length;
    }, { timeout: 15_000 }).toBe(1);
    await expect(listening).toBeVisible();
    assert.equal((await call("copilot.session.read", { id: session })).turns.length, 0);
    const response = page.waitForResponse(r => r.url().endsWith("/capabilities/copilot.meeting.ask"));
    await microphone.pulse();
    const submitted = await response;
    assert.equal(submitted.status(), 200);
    const run = await submitted.json();
    assert.equal(run.session, session);
    assert.equal(run.prompt, "add a calendar event for the follow-up.");
    await expect(page.getByRole("link", { name: "Open your private agent chat" })).toBeVisible();
    await page.getByRole("button", { name: "Stop my agent listening" }).click();
    await expect(page.getByRole("button", { name: "Turn off microphone", exact: true })).toBeEnabled();
    assert.deepEqual(await microphone.tracks(), ["live"]);
    await expect.poll(async () => {
      const { run: latest } = await call("copilot.run.read", { id: run.id });
      if (latest.ask) await call("workspace.request.decide", { id: latest.ask.id, decision: "approve" });
      return latest.state;
    }).toBe("done");
    const entries = await call("calendar.event.list", { from: "2027-06-10T00:00:00Z", to: "2027-06-11T00:00:00Z" });
    assert.equal(entries.occurrences.filter((e: { title: string }) => e.title === title).length, 1);
  } finally {
    await browser.close();
    await client.close();
  }
});
