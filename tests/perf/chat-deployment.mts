/*
 * CAT-27 release probe. From a built checkout, in a private test environment:
 *   pnpm build
 *   WORKSPACE_TEST_MATRIX=tuwunel PORT=13313 MATRIX_DATA=$(mktemp -d) node tests/support/matrix.mjs
 * In another shell:
 *   WORKSPACE_TEST_MATRIX=tuwunel node --experimental-strip-types --test tests/perf/chat-deployment.mts
 *
 * The API occupies 127.0.0.1:4999. The Matrix listener must be a disposable
 * Tuwunel instance with the fixture signing key. Point CHAT_CHROME at an existing
 * Chromium executable if the Playwright-managed browser is unavailable.
 *
 * The default burst is 1,000 sends by 1,000 people, evenly split between two
 * 500-member spaces. One Chromium tab records first insertion in its timeline
 * DOM. Notifications are observed through the recipient's normal API. The read
 * and removal probes run after the burst, using another session of that person.
 * Set CHAT_LOAD_DEVICE_PROBE=1 for two additional open pages observing a read
 * and removal during the burst in a separate three-member space. To include the
 * 100,000-message history in the receiving room, copy both completed, stopped
 * chat-deep-history.mts fixtures. Start Matrix on its copy and point
 * CHAT_LOAD_HISTORY_DIR to the workspace copy. The burst extends both copies.
 * CHAT_LOAD_TRACE=1 separately times workspace ingress and outbound Matrix
 * requests through Node diagnostics channels; ordinary runs omit that option.
 * CHAT_LOAD_RELEASE_API=1 runs the normal application server in a separate Node
 * process. CHAT_LOAD_WEB_ROOT can point to the built client for an A/B run.
 */
import assert from "node:assert/strict";
import { traceChatPage } from "./chat-page-stages.mts";
import { tmpdir } from "node:os";
import { mkdtemp, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { performance } from "node:perf_hooks";
import { accountsServer, PAGE, type Headers } from "../../apps/api/src/testing.ts";
import { chromium } from "@playwright/test";
import { prepareDeviceProbe } from "./chat-load-devices.mts";

type Sample = {
  id: string; group: number; due: number; launched: number;
  flushed: number | null; sentAt: number | null; acknowledged: number | null; error: string | null;
};
type GeneratorResult = {
  samples: Sample[]; started: number; done: number; notifications: (number | null)[]; deviceStarted: number | null;
};

function p95(values: number[]) {
  return values.length ? values.toSorted((left, right) => left - right)[Math.ceil(values.length * 0.95) - 1] : null;
}

function observedRate(count: number, spanMs: number) {
  return count > 1 && spanMs > 0 ? (count - 1) * 1000 / spanMs : null;
}

const count = Number(process.env.CHAT_LOAD_PEOPLE ?? 1000);
const duration = Number(process.env.CHAT_LOAD_SECONDS ?? 10);
const rate = Number(process.env.CHAT_LOAD_RATE ?? 100);
assert.ok(Number.isInteger(count) && count >= 6 && count % 2 === 0 && count <= 1000);
assert.ok(Number.isInteger(duration) && duration >= 1 && duration <= 60);
assert.ok(Number.isInteger(rate) && rate >= 1 && rate <= 100);
const half = count / 2;
const historyDirectory = process.env.CHAT_LOAD_HISTORY_DIR;
const users = Array.from({ length: count }, (_, index) => `perf-${index.toString().padStart(4, "0")}`);

if (historyDirectory) users.splice(0, 2, "writer", "reader");

test("CAT-27: send through a workspace backed by the released Matrix homeserver", async (context) => {
  const homeserver = new URL(process.env.WORKSPACE_CHAT_MATRIX_URL ?? "http://127.0.0.1:13313");
  assert.equal(homeserver.hostname, "127.0.0.1");
  assert.equal(process.env.WORKSPACE_TEST_MATRIX, "tuwunel");
  const version = await fetch(new URL("/_matrix/client/versions", homeserver), { signal: AbortSignal.timeout(5000) });
  assert.ok(version.ok);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_CHROME });
  context.after(() => browser.close());
  if (historyDirectory) assert.equal(await readFile(join(historyDirectory, "chat-history-fixture.txt"), "utf8"), "CAT-27 deep history v1\n");
  const separate = process.env.CHAT_LOAD_RELEASE_API === "1";
  const temporary = separate && !historyDirectory ? await mkdtemp(join(tmpdir(), "workspace-cat27-api-")) : undefined;
  const postgresUrl = process.env.CHAT_LOAD_POSTGRES_URL;
  if (postgresUrl) assert.equal(new URL(postgresUrl).hostname, "127.0.0.1");
  const setup = await accountsServer(context, {
    ...(postgresUrl ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: postgresUrl } : {}),
    ...(temporary ? { WORKSPACE_DATA: temporary } : {}),
    ...(historyDirectory ? { WORKSPACE_DATA: historyDirectory } : {}),
    WORKSPACE_WEB_ROOT: resolve(process.env.CHAT_LOAD_WEB_ROOT ?? "dist"), WORKSPACE_WORKER: separate ? "off" : "embedded", WORKSPACE_WORKER_INTERVAL: "200",
    WORKSPACE_MODULES: "files,drive,organization,authorization,admin,chat",
    WORKSPACE_CHAT_MATRIX_URL: homeserver.origin, WORKSPACE_CHAT_MATRIX_JWT_KEY: "only-for-tests-chat-key",
  });
  async function cap(headers: Headers, name: string, input: object, timeout = 120_000) {
    const response = await fetch(`${PAGE}/workspace-api/capabilities/${name}`, {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(input), signal: AbortSignal.timeout(timeout),
    });
    const value = await response.json();
    if (!response.ok) throw new Error(`${name}: ${response.status} ${value.code} ${value.message}`);
    return value;
  }
  const [existing] = historyDirectory ? await setup.database.chat.allConversations("default", 2) : [];
  if (historyDirectory) {
    assert.ok(existing?.name === "Deep history" && existing.lastPosition === 100_001, "requires a fresh copy of the completed deep-history fixture");
    const members = await setup.database.chat.members("default", existing.id);
    assert.deepEqual(members.map(member => member.user).sort(), ["reader", "writer"]);
  }
  const sessions: Headers[] = [];
  for (const id of users) {
    const headers = await setup.person(id, "member", "default", 60 * 60_000);
    sessions.push(headers);
  }
  // Create every session before a separately launched API opens the fixture database.
  const pageDevice = process.env.CHAT_LOAD_DEVICE_PROBE === "1" ? await setup.person(users[1], "member", "default", 3_600_000) : undefined;
  const otherDevice = await setup.person(users[2], "member", "default", 3_600_000);
  let releaseProcess: Awaited<ReturnType<typeof import("./chat-load-process.mts").startReleaseApi>> | undefined;
  if (separate) {
    const { startReleaseApi } = await import("./chat-load-process.mts");
    releaseProcess = await startReleaseApi(context, { ...setup.environment, WORKSPACE_WORKER: "embedded", HOST: "127.0.0.1", PORT: new URL(PAGE).port }, temporary);
  } else {
    await setup.server.app.listen({ port: Number(new URL(PAGE).port), host: "127.0.0.1" });
  }
  const status = await cap(sessions[0], "chat.status.get", {});
  assert.ok(status.configured && status.ready, "Chat must be configured and ready");
  const rooms: string[] = [];
  for (let group = 0; group < 2; group++) {
    const first = group * half;
    const seeded = group === 0 && existing;
    const room = seeded || await cap(sessions[first], "chat.conversation.create", {
      kind: "space", name: `Load room ${group}`, people: users.slice(first + 1, first + half),
    }, 1_200_000);
    if (seeded) {
      const tail = await cap(sessions[first], "chat.message.list", { conversation: room.id, limit: 1 });
      assert.equal(tail.messages[0].text, "Deep history 100000", "workspace and Tuwunel fixture copies must match");
      await cap(sessions[first], "chat.member.add", {
        conversation: room.id, people: users.slice(2, half), history: { mode: "all" },
      }, 1_200_000);
    }
    const members = await cap(sessions[first], "chat.member.list", { conversation: room.id });
    assert.equal(members.length, half);
    rooms.push(room.id);
  }

  const reader = await browser.newContext();
  await reader.addCookies([{ name: "ow_session", value: sessions[1].cookie.slice("ow_session=".length), url: PAGE }]);
  const page = await reader.newPage();
  const pageStages = process.env.CHAT_LOAD_STAGE_PROBE === "1" ? await traceChatPage(page) : undefined;
  await page.goto(`${PAGE}/#/chat/c/${rooms[0]}`);
  await page.getByRole("textbox", { name: "Message", exact: true }).waitFor({ timeout: 45_000 });
  const seen: Record<string, number> = {};
  let pageCrashed = false;
  page.on("crash", () => { pageCrashed = true; console.error("CAT-27 Chromium page crashed"); });
  await page.exposeFunction("workspaceLoadObserved", (rows: [string, number][]) => {
    for (const [id, time] of rows) seen[id] ??= time;
  });
  await page.evaluate(() => {
    const page = window as unknown as { workspaceLoadObserved(rows: [string, number][]): Promise<void> };
    const sampled = new Set<string>();
    new MutationObserver(records => {
      const rows: [string, number][] = [];
      function observe(element: Element) {
        const id = element.getAttribute("data-message");
        if (id && !sampled.has(id)) {
          sampled.add(id);
          rows.push([id, Date.now()]);
        }
      }
      for (const record of records) for (const added of record.addedNodes) {
        if (!(added instanceof Element)) continue;
        observe(added);
        added.querySelectorAll("[data-message]").forEach(observe);
      }
      if (rows.length) void page.workspaceLoadObserved(rows);
    }).observe(document.body, { childList: true, subtree: true });
  });
  const devices = pageDevice ? await prepareDeviceProbe(
    browser, cap, sessions, users, pageDevice,
  ) : undefined;
  if (existing) {
    const deadline = Date.now() + 120_000;
    while ((await setup.database.work.outbox.undispatched(1)).length) {
      assert.ok(Date.now() < deadline, "fixture setup events must drain before timing the burst");
      await sleep(100);
    }
  }
  const trace = !separate && process.env.CHAT_LOAD_TRACE === "1" ? (await import("./chat-load-stages.mts")).traceProviderSends(homeserver) : undefined;
  if (trace) context.after(() => trace.stop());
  const worker = new Worker(new URL("./chat-load-worker.mjs", import.meta.url), {
    workerData: { page: PAGE, sessions, users, rooms, rate, duration, device: devices && { room: devices.room, message: devices.message } },
  });
  const { samples, started: since, done, notifications, deviceStarted } = await new Promise<GeneratorResult>((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error("Generator exited before returning the report, status " + code)));
  });
  const acknowledged = samples.flatMap(sample => sample.acknowledged === null ? [] : [sample.acknowledged - sample.launched]);
  const flushed = samples.flatMap(sample => sample.flushed === null ? [] : [sample.flushed]);
  const flushSpan = Math.max(...flushed) - Math.min(...flushed);
  const sentSpanMs = samples.at(-1)!.launched - samples[0].launched;
  console.log("CHAT_GENERATOR_REPORT", JSON.stringify({
    users: count, membersPerSpace: half, releaseApiProcess: separate, initialHistory: existing ? 100_000 : 0, targetRate: rate, scheduled: samples.length,
    socketFlushed: flushed.length, socketFlushRate: observedRate(flushed.length, flushSpan),
    launchedSpanMs: sentSpanMs, measuredLaunchRate: observedRate(samples.length, sentSpanMs),
    launchLagP95Ms: p95(samples.map(sample => sample.launched - sample.due)),
    acknowledged: acknowledged.length, errors: samples.filter(sample => sample.error).slice(0, 3).map(sample => sample.error),
    completionsPerSecond: acknowledged.length * 1000 / (done - since),
    sendP95Ms: p95(acknowledged), notificationPollSamplesMs: notifications,
  }));
  await sleep(5500);
  const expected = samples.filter(sample => sample.group === 0);
  const visible = expected.filter(sample => seen[sample.id] !== undefined).map(sample => seen[sample.id] - sample.launched);
  const visibleOnTime = visible.filter(ms => ms <= 1000).length;
  console.log("CHAT_PAGE_REPORT", JSON.stringify({
    pageCrashed, expected: expected.length, observed: visible.length,
    withinOneSecond: visibleOnTime, observedP95Ms: p95(visible),
  }));

  // All clocks on this fixture share one machine. sentAt is the timestamp returned by the
  // workspace for the provider event. Only the first room has an open timeline.
  const confirmed = samples.filter((sample): sample is Sample & { acknowledged: number; sentAt: number } =>
    sample.acknowledged !== null && typeof sample.sentAt === "number" && Number.isFinite(sample.sentAt));
  const inserted = confirmed.filter(sample => sample.group === 0 && seen[sample.id] !== undefined);
  const distribution = (values: number[]) => ({
    count: values.length, medianMs: values.length ? values.toSorted((a, b) => a - b)[Math.ceil(values.length / 2) - 1] : null,
    p95Ms: p95(values),
  });
  console.log("CHAT_DELIVERY_STAGES", JSON.stringify({
    launchToSentAt: distribution(confirmed.map(sample => sample.sentAt - sample.launched)),
    sentAtToAck: distribution(confirmed.map(sample => sample.acknowledged - sample.sentAt)),
    sentAtToPage: distribution(inserted.map(sample => seen[sample.id] - sample.sentAt)),
  }));
  await pageStages?.(confirmed.filter(sample => sample.group === 0), seen);
  const times = releaseProcess ? await releaseProcess.timings() : trace?.times;
  if (times) {
    const measured = confirmed.flatMap(sample => {
      const timing = times.get(sample.id);
      return timing && timing.put !== undefined && timing.wire !== undefined && timing.response !== undefined ?
        [{ launched: sample.launched, received: timing.received, put: timing.put, wire: timing.wire, response: timing.response }] : [];
    });
    console.log("CHAT_MATRIX_STAGES", JSON.stringify({
      launchToWorkspace: distribution(measured.map(item => item.received - item.launched)),
      workspaceToPut: distribution(measured.map(item => item.put - item.received)),
      putToWire: distribution(measured.map(item => item.wire - item.put)),
      wireToResponse: distribution(measured.map(item => item.response - item.wire)),
      putToResponse: distribution(measured.map(item => item.response - item.put)),
    }));
    assert.equal(measured.length, confirmed.length, "every successful send should be correlated to its provider response");
  }
  assert.equal(confirmed.length, acknowledged.length, "each acknowledged send must carry a provider timestamp");

  const marker = randomUUID();
  const recipient = 2;
  const mention = "@" + users[recipient];
  const started = performance.now();
  const sent = await cap(sessions[0], "chat.message.send", {
    conversation: rooms[0], id: marker, text: mention + " probe",
    mentions: [{ user: users[recipient], start: 0, length: mention.length }],
  });
  let notified = false;
  for (let attempt = 0; attempt < 20; attempt++) {
    const entries = await cap(sessions[recipient], "chat.notification.list", {});
    notified = entries.some((entry: { message: string }) => entry.message === marker);
    if (notified) break;
    await sleep(100);
  }
  const notificationMs = performance.now() - started;
  const secondDevice = otherDevice;
  const readAt = performance.now();
  await cap(sessions[recipient], "chat.read.mark", { conversation: rooms[0], message: marker });
  const other = await cap(secondDevice, "chat.conversation.get", { conversation: rooms[0] });
  const readMs = performance.now() - readAt;
  const removeAt = performance.now();
  await cap(sessions[0], "chat.member.remove", { conversation: rooms[0], user: users[recipient] });
  const restricted = await cap(secondDevice, "chat.message.locate", { conversation: rooms[0], message: marker });
  const removalMs = performance.now() - removeAt;
  console.log("CHAT_PROBE_REPORT", JSON.stringify({
    notified, notificationListVisibleMs: notificationMs, secondSessionReadPositionMs: readMs, removalToDeniedMs: removalMs,
  }));
  if (devices) {
    assert.ok(deviceStarted !== null);
    const deviceResult = await devices.result(deviceStarted);
    console.log("CHAT_DEVICE_REPORT", JSON.stringify({ offsetIntoBurstMs: deviceStarted - since, ...deviceResult }));
    assert.ok(deviceResult.readPageMs !== null && deviceResult.readPageMs >= 0 && deviceResult.readPageMs <= 2000, "read position on second open page");
    assert.ok(deviceResult.removalPageMs !== null && deviceResult.removalPageMs >= 0 && deviceResult.removalPageMs <= 5000, "removed member's open page");
  }
  assert.equal(acknowledged.length, samples.length);
  assert.equal(flushed.length, samples.length);
  assert.ok(notified && notificationMs <= 5000, "post-burst notification");
  assert.ok(other.readPosition >= sent.position && readMs <= 2000, "post-burst read position");
  assert.ok(restricted.conversation === "unavailable" && removalMs <= 5000, "post-burst removal");
  assert.ok(notifications.every(ms => ms !== null && ms <= 5000), "notifications exceed 5s during the burst");
  assert.ok(!pageCrashed && visibleOnTime >= Math.ceil(0.95 * expected.length), "open page misses 1s p95");
});
