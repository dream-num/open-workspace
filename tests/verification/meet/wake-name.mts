import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { realpath } from "node:fs/promises";
import { chromium, expect, type WebSocketRoute } from "@playwright/test";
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
  const webRoot = process.env.WORKSPACE_WEB_ROOT;
  const app = await accountsServer(t, {
    WORKSPACE_URL: pageUrl, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "150",
    ...(webRoot && { WORKSPACE_WEB_ROOT: webRoot }),
    WORKSPACE_MODULES: "files,drive,office,organization,authorization,localization,admin,models,copilot,calendar,rtc,meet,chat,automation",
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
    { transcript: { text: "Hey Robin." } },
    { transcript: { text: "Hey Robin, use the previous name." } },
    { transcript: { text: "Hey Lumen, add a calendar event for the follow-up." } },
    { transcript: { text: "Hey Lumen, what happens next?" } },
    { transcript: { text: "Hey Lumen, are you still there?" } },
    { transcript: { text: "Hey Lumen, 帮我创建工作流以便手动列出文件。" } },
  ]);
  await script("gpt-4.1", [{ toolCalls: [{ name: "calendar_event_create", arguments: {
    title, time: { kind: "zoned", start: "2027-06-10T09:00", end: "2027-06-10T09:30", timeZone: "UTC" },
  } }] }, { text: "I created your private follow-up." }, { text: "Your next step is private." }, { text: "Yes, I am here." },
    { toolCalls: [{ name: "automation_flow_draft", arguments: { description: "帮我创建工作流以便手动列出文件。" } }] },
    { text: JSON.stringify({ name: "My files", starter: { kind: "manual" }, steps: [{ kind: "step", name: "list", function: "drive.file.list", input: {} }] }) },
    { toolCalls: [{ name: "automation_flow_create", arguments: {} }] }, { text: "已保存草稿。" }]);
  const connection = await call("models.connection.create", { name: "Local rehearsal", preset: "openai-compatible", address: stub.url, key: stub.key }, owner);
  assert.equal((await call("models.connection.test", { id: connection.id }, owner)).ok, true);
  for (const [kind, model] of [["chat", "gpt-4.1"], ["fast", "gpt-4.1-mini"], ["transcription", "whisper-1"]]) {
    await call("models.default.set", { kind, model: { connection: connection.id, model } }, owner);
  }
  await turnOnWithDefaults((id, input) => app.capability(id, input, owner), ["copilot.assistant", "copilot.dictation", "automation.flowDrafts"]);
  const profile = await call("copilot.agent.get");
  await call("copilot.agent.update", { name: "Robin", expectedVersion: profile.version });
  await call("copilot.policy.update", { key: "copilot.agentWriteActions", value: "ask", expectedVersion: 0 });
  const { session } = await call("copilot.agent.conversation.get", { includeNotices: false });
  const { meeting } = await call("meet.meeting.create");
  process.env.WORKSPACE_SERVER = await app.server.app.listen({ host: "127.0.0.1", port: webRoot ? port : 0 });
  const client = webRoot ? undefined : await createServer({ server: { host: "127.0.0.1", port, strictPort: true,
    fs: { allow: [process.cwd(), await realpath("node_modules/.pnpm")] } }, logLevel: "error" });
  await client?.listen();
  const browser = await chromium.launch({ channel: "chrome", args: ["--autoplay-policy=no-user-gesture-required"] });
  try {
    const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 } });
    await context.addCookies([{ name: "ow_session", value: employee.cookie.slice(employee.cookie.indexOf("=") + 1), url: pageUrl }]);
    const page = await context.newPage();
    let live: WebSocketRoute | undefined;
    await page.routeWebSocket(/\/workspace-api\/live(?:\?|$)/, socket => { live = socket; socket.connectToServer(); });
    const microphone = await synthesizedMicrophone(page, pageUrl, true);
    await page.goto(pageUrl + "/#/meet/" + meeting.code);
    await page.getByRole("button", { name: "Join now", exact: true }).click();
    const tools = page.getByRole("button", { name: /^Private agent tools/ });
    await tools.click();
    const enable = page.getByRole("button", { name: "Let Robin listen to my microphone", exact: true });
    await expect(enable).toBeDisabled();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Turn on microphone", exact: true }).click();
    await expect(page.getByRole("button", { name: "Turn off microphone", exact: true })).toBeEnabled();
    await tools.click();
    await expect(enable).toHaveAccessibleDescription(/workspace speech provider transcribes your meeting microphone/);
    await enable.click();
    const original = page.getByText("Your microphone · Say “Robin” followed by your request.");
    await expect(original).toBeVisible();
    assert.deepEqual(await microphone.tracks(), ["live"]);
    await microphone.pulse();
    const speechCalls = async () => {
      const requests = await (await fetch("http://127.0.0.1:" + stub.port + "/stub/requests")).json();
      return requests.filter((r: { path: string }) => r.path === "/v1/audio/transcriptions").length;
    };
    await expect.poll(speechCalls, { timeout: 15_000 }).toBe(1);
    await expect(original).toBeVisible();
    await microphone.pulse();
    await expect(page.getByText("Robin heard you. What would you like to do?")).toBeVisible();
    const renamed = await call("copilot.agent.update", { name: "Lumen", expectedVersion: (await call("copilot.agent.get")).version });
    const listening = page.getByText("Your microphone · Say “Lumen” followed by your request.");
    await expect(listening).toBeVisible();
    await expect(tools.getByRole("img")).toHaveAttribute("data-shape", renamed.face.shape);
    await microphone.pulse();
    await expect.poll(speechCalls, { timeout: 15_000 }).toBe(3);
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
    const show = page.getByRole("button", { name: "Show private reply" });
    const reply = page.getByRole("region", { name: "Private agent reply" });
    const occurrences = async () => (await call("calendar.event.list", { from: "2027-06-10T00:00:00Z", to: "2027-06-11T00:00:00Z" })).occurrences
      .filter((e: { title: string }) => e.title === title).length;
    await expect(show).toHaveAttribute("aria-expanded", "false");
    await expect(reply).toHaveCount(0);
    await show.click();
    const review = reply.getByRole("link", { name: "Review request" });
    await expect(review).toBeVisible();
    assert.equal(await occurrences(), 0);
    const approval = page.waitForEvent("popup");
    await review.click();
    const request = await approval;
    await expect(request.getByText("Waiting for a decision", { exact: true })).toBeVisible();
    await request.getByRole("button", { name: "Approve scheduling", exact: true }).click();
    await expect(request.getByText("Approved", { exact: true })).toBeVisible();
    await request.close();
    await page.bringToFront();
    await expect(reply).toHaveText("I created your private follow-up.");
    assert.equal(await occurrences(), 1);
    const { meeting: active } = await call("meet.meeting.get", { code: meeting.code });
    assert.deepEqual((await call("meet.message.list", { call: active.call.id })).messages, []);
    assert.equal((await app.capability("copilot.run.read", { id: run.id }, owner)).status, 404);
    const speechRequests = await (await fetch("http://127.0.0.1:" + stub.port + "/stub/requests")).json();
    assert.equal(speechRequests.some((r: { path: string }) => r.path === "/v1/audio/speech"), false);
    assert.ok(page.url().includes("/#/meet/"));
    const box = await reply.boundingBox();
    assert.ok(box && box.width > 0 && box.height > 0);
    t.diagnostic(`Private reply at 1440×900: ${box.width}×${box.height} CSS pixels.`);
    await page.getByRole("button", { name: "Hide private reply" }).click();
    await expect(reply).toHaveCount(0);
    await show.click();
    await expect(reply).toHaveText("I created your private follow-up.");

    const next = page.waitForResponse(r => r.url().endsWith("/capabilities/copilot.meeting.ask"));
    await microphone.pulse();
    assert.equal((await next).status(), 200);
    await expect(show).toBeVisible();
    await expect(reply).toHaveCount(0);
    await show.click();
    await expect(reply).toHaveText("Your next step is private.");
    await page.getByRole("button", { name: "Hide private reply" }).click();
    await expect(show).toBeVisible();
    await call("copilot.session.remove", { id: session });
    await expect(reply).toHaveCount(0);
    await expect(show).toHaveCount(0);
    await page.getByRole("button", { name: "Stop Lumen listening" }).click();
    await expect(page.getByRole("button", { name: "Turn off microphone", exact: true })).toBeEnabled();
    assert.deepEqual(await microphone.tracks(), ["live"]);

    await tools.click();
    await page.getByRole("button", { name: "Let Lumen listen to my microphone" }).click();
    await expect(listening).toBeVisible();
    const last = page.waitForResponse(r => r.url().endsWith("/capabilities/copilot.meeting.ask"));
    await microphone.pulse();
    assert.equal((await last).status(), 200);
    await show.click();
    await expect(reply).toHaveText("Yes, I am here.");
    assert.ok(live);
    // A resumed connection may replay the earlier deletion under the same, now recreated, session ID.
    const recheck = () => page.waitForResponse(r => r.url().endsWith("/capabilities/copilot.agent.conversation.get"));
    const replay = recheck();
    live.send(JSON.stringify({ type: "event", event: { specversion: "1.0", id: "previous-deletion", workspace: "default",
      type: "copilot.session.removed", subject: session, data: { session } } }));
    await replay;
    await expect(reply).toHaveText("Yes, I am here.");
    const reset = recheck();
    live.send(JSON.stringify({ type: "reset", reason: "cursor_expired" }));
    await reset;
    await expect(reply).toHaveText("Yes, I am here.");
    const draftRequest = page.waitForResponse(r => r.url().endsWith("/capabilities/copilot.meeting.ask"));
    await microphone.pulse();
    const flowRun = await (await draftRequest).json();
    await show.click();
    await expect.poll(async () => {
      const { run: turn } = await call("copilot.run.read", { id: flowRun.id });
      if (turn.ask) await call("workspace.request.decide", { id: turn.ask.id, decision: "approve" });
      return turn.flowDraft;
    }).toBeTruthy();
    const preview = reply.getByRole("link", { name: "Preview Flow draft" });
    await expect(preview).toBeVisible();
    const popup = page.waitForEvent("popup");
    await preview.click();
    const editor = await popup;
    await expect(editor.locator(".fl-card").nth(1)).toBeVisible();
    const { run: saved } = await call("copilot.run.read", { id: flowRun.id });
    assert.ok(editor.url().endsWith("#/flows/f/" + saved.flowDraft));
    assert.equal((await call("automation.flow.get", { id: saved.flowDraft })).enabled, false);
    await editor.close();
    await page.bringToFront();
    await page.getByRole("button", { name: "Stop Lumen listening" }).click();
    await expect(page.getByRole("link", { name: "Open your private agent chat" })).toBeVisible();
    await expect(preview).toBeVisible();
    await call("workspace.module.turn", { module: "copilot", on: false }, owner);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(reply).toHaveCount(0);
    await expect(show).toHaveCount(0);
    await page.getByRole("button", { name: "Leave call" }).click();
    await expect(page.getByRole("button", { name: "Leave call" })).toBeHidden();
    assert.deepEqual(await microphone.tracks(), ["ended"]);
  } finally {
    await browser.close();
    await client?.close();
  }
});
