// Opt-in real WebRTC drill. Each stage publisher has one independent verifier, with a second live room for failover.
import assert from "node:assert/strict";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { availableParallelism, cpus, loadavg, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { chromium, expect } from "@playwright/test";
import { build } from "vite";
import { mediaClusterServer } from "../../apps/api/src/rtc-cluster.testing.ts";
import { openSignaling } from "../../modules/meet/client/call/signaling.ts";
import { createMediasoupEngine } from "../../services/media/mediasoup.ts";
import { createMediaService } from "../../services/media/registry.ts";
import { serveMedia } from "../../services/media/server.ts";
import { generatorHosts } from "./meet-generator-hosts.mts";
import { microphoneWav } from "./meet-microphone.ts";
import { addFreezes, galleryFailure, interruptedPair, publisherWindow, receiverInterval, receiverWindow, senderInterval, slowStage, videoDelta } from "./meet-video-sample.ts";
import { cpuTime, idleFraction, processCores, processSnapshot, workers } from "./meet-workers.ts";

const steadySeconds = Number(process.env.MEET_STEADY_SECONDS ?? 5);
assert.ok(Number.isInteger(steadySeconds) && steadySeconds >= 5 && steadySeconds <= 7200);
test("two OWS APIs and two native SFUs with local media measurements", { timeout: 600_000 + 1000 * steadySeconds }, async t => {
  const hd = process.env.MEET_STAGE_HD === "1";
  const people = Number(process.env.MEET_PEOPLE ?? 8);
  assert.ok(Number.isInteger(people) && people >= 2 && people <= 100);
  const nativeCamera = process.env.MEET_STAGE_NATIVE === "1";
  const single = process.env.MEET_STAGE_SINGLE === "1";
  const h264 = process.env.MEET_STAGE_H264 === "1";
  assert.ok(!h264 || hd, "The H.264 comparison requires HD");
  const localFloor = process.env.MEET_STAGE_LOCAL_FLOOR === "1";
  assert.ok(!localFloor || (nativeCamera && h264 && !single), "Local estimator comparison needs native H.264 simulcast");
  const grid = process.env.MEET_STAGE_GRID === "1";
  const focus = process.env.MEET_STAGE_FOCUS === "1";
  if (focus) assert.ok(!grid && people >= 5, "One main camera and four voices need at least five seats");
  const control = process.env.MEET_STAGE_CONTROL === "1";
  const split = process.env.MEET_STAGE_SPLIT === "1";
  const diagnose = process.env.MEET_STAGE_PHASES === "1";
  const steps = process.env.MEET_STAGE_STEPS === "1";
  const batch = process.env.MEET_STAGE_BATCH === "1";
  if (batch) assert.ok(steps, "Batch negotiation is a diagnostic only");
  if (steps) assert.ok(split && diagnose, "The subscription steps need isolated sender and receiver pages");
  const adaptive = process.env.MEET_STAGE_ADAPTIVE === "1";
  const resilience = process.env.MEET_STAGE_RESILIENCE === "1";
  const qualify = process.env.MEET_STAGE_QUALIFY === "1";
  const encodedOnly = process.env.MEET_STAGE_ENCODED === "1";
  if (encodedOnly) assert.ok(!qualify && split && diagnose && people === 25 && grid && !steps && !control && !localFloor && !single);
  // The last receiver page holds seat 24 alone. Keep it on real nine-camera playback.
  const witness = process.env.MEET_STAGE_WITNESS === "1";
  if (witness) assert.ok(encodedOnly);
  const sinkSeats = witness ? people - 1 : people;
  const stagger = process.env.MEET_STAGE_STAGGER === "1";
  if (stagger) assert.ok(!qualify && !encodedOnly && split && diagnose && grid);
  const recovery = process.env.MEET_STAGE_RECOVERY === "1";
  if (recovery) assert.ok(!qualify && !grid && !single && nativeCamera && h264 && people === 4);
  if (qualify) assert.ok(grid && nativeCamera && h264 && !single && !localFloor && !control && people === 25 && steadySeconds === 1800,
    "Qualification requires the 25-seat native gallery, normal congestion control and 1800 seconds");
  const additional = grid ? 11 : focus ? 3 : 0;
  if (grid) assert.ok(people >= 10, "A nine-camera grid needs at least ten people.");
  const sharedUdpReceiveBytes = Number(process.env.MEET_STAGE_UDP_RECEIVE_BYTES ?? 0);
  assert.ok(Number.isInteger(sharedUdpReceiveBytes) && sharedUdpReceiveBytes >= 0 && sharedUdpReceiveBytes <= 0x7fffffff);
  const ingress = process.env.MEET_STAGE_INGRESS === "1";
  if (resilience) assert.ok(adaptive && steadySeconds === 1800);
  if (adaptive) assert.ok(ingress && split && grid && people === 25 && hd && nativeCamera && h264 &&
    !qualify && !diagnose && !control && !localFloor && !single && !encodedOnly && !recovery);
  const workerCount = ingress ? 2 : grid ? Math.ceil(people * 13 / 360) : 1;
  const perPage = hd || grid ? (people <= 8 ? 2 : 4) : 16;
  const { controls, listenIp } = generatorHosts(Math.ceil(people / perPage));
  assert.ok(!nativeCamera || (hd && !controls.length), "Native test capture requires a local simulated HD camera");
  const secret = randomBytes(32).toString("hex");
  const stopServices = [];
  t.after(async () => {
    await Promise.all(stopServices.map(stop => stop()));
  });
  const ai = process.env.MEET_STAGE_ASSISTANT === "1";
  if (ai) assert.ok(adaptive && !controls.length, "Use a local adaptive gallery for the AI workload");
  const assistant = ai ? await (await import("./meet-stage-assistant.ts")).stageAssistant(t, people) : undefined;
  const { app, admin, addresses, attach } = await mediaClusterServer(t, {
    ...assistant?.options,
    WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "organization,authorization,admin,rtc,meet" + (adaptive ? ",files,drive,exchange,office" : "")
      + (ai ? ",recording,models,transcription,translation,minutes,copilot" : ""),
    ...(process.env.MEET_SHORT_LEASE === "1" && { WORKSPACE_RTC_MEDIA_LEASE_SECONDS: "3" }),
    WORKSPACE_RTC_MEETING_PARTICIPANTS: String(people + Number(ai)), WORKSPACE_RTC_MEDIA_SECRET: secret,
    WORKSPACE_RTC_GRANT_KEY: randomBytes(32).toString("hex"),
  }, true);
  const base = 44000 + Math.floor(Math.random() * 1800);
  const trace = process.env.MEET_STAGE_TWCC === "1";
  if (ingress) assert.ok((trace || qualify || adaptive) && split && people === 25 && listenIp === "127.0.0.1");
  if (trace) assert.ok(split && diagnose && !qualify && listenIp === "127.0.0.1");
  let probe, probePort;
  async function feedback(rows) {
    if (!probe) return;
    const pending = once(probe, "message");
    probe.postMessage("sample");
    const { availableKbps, roundTripMs, reason, limited } = rows[0];
    return { ...(await pending)[0], availableKbps, roundTripMs, reason, limited };
  }
  async function start(name, port) {
    const engine = await createMediasoupEngine({ workers: name === "stage" ? workerCount : 1, listenIp, ports: port, sharedUdpReceiveBytes });
    // Keep the publishing worker's socket and feedback clock separate from gallery fan-out.
    const dedicated = name === "stage" && ingress;
    const media = createMediaService({
      engine: dedicated ? { ...engine, available: (worker, receiving) =>
        worker === (receiving ? 1 : 0) && engine.available?.(worker, receiving) !== false } : engine,
      nodeId: name, ...(dedicated && { singleRouterReceivers: 0 }),
    });
    const service = serveMedia({ service: media, secret });
    const local = await service.listen(0, "127.0.0.1");
    let stopped;
    const stop = () => stopped ??= service.close();
    stopServices.push(stop);
    const node = await attach(name, "http://127.0.0.1:" + local);
    return { media, port, node, stop };
  }
  const dir = await mkdtemp(join(tmpdir(), "meet-stage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const microphone = join(dir, "pattern.wav");
  await writeFile(microphone, microphoneWav());
  const compiled = await build({ configFile: false, logLevel: "error", build: { write: false,
    lib: { entry: "tests/perf/meet-room-device.ts", name: "meetingFixture", formats: ["iife"] } } });
  const script = compiled[0].output.find(item => item.type === "chunk").code;
  const sink = encodedOnly && await build({ configFile: false, logLevel: "error", build: { write: false,
    lib: { entry: "tests/perf/meet-frame-sink.ts", name: "frameSink", formats: ["iife"] } } });
  const localBrowsers = Number(process.env.MEET_STAGE_BROWSERS ?? 1);
  assert.ok([1, 2].includes(localBrowsers) && (localBrowsers === 1 || (!controls.length && people > perPage)));
  if (split || diagnose) assert.ok(localBrowsers === 2 && nativeCamera && grid && !controls.length, "Isolation needs two local gallery browsers");
  if (qualify) assert.ok(!diagnose, "Diagnostic phases must not change the qualification workload");
  async function launch() {
    const server = await chromium.launchServer({ host: "127.0.0.1", channel: "chrome", executablePath: process.env.MEET_CHROME, args: [
      "--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows", "--use-fake-ui-for-media-stream", nativeCamera ? "--use-fake-device-for-media-stream=fps=30" : "--use-fake-device-for-media-stream",
      "--use-file-for-fake-audio-capture=" + microphone,
    ] });
    // A renderer with many decoders can hang during shutdown. Bound only our own local processes.
    t.after(async () => {
      const process = server.process();
      if (process.exitCode !== null || process.signalCode !== null) return;
      const timer = setTimeout(() => { void server.kill().catch(() => undefined); }, 15_000);
      try {
        await Promise.race([server.close(), new Promise(resolve => process.once("exit", resolve))]);
      } finally {
        clearTimeout(timer);
      }
    });
    return chromium.connect(server.wsEndpoint());
  }
  const browser = await launch();
  const generators = [], owned = [];
  const channels = new Map(), caps = new Map(), members = [];
  let disconnected = 0, ended = false;
  t.after(async () => {
    for (const channel of channels.values()) channel.close();
    // CDP browsers belong to the operator. Only release the pages this test created there.
    if (controls.length) {
      await Promise.allSettled(owned.filter(page => !page.isClosed()).map(page => page.close()));
      await Promise.all(generators.map(host => host.close()));
    }
  });
  // Keep network queues independent. All WebRTC tracks and decoders still run on this host.
  if (localBrowsers === 2) generators.push(browser, await launch());
  for (const port of controls) generators.push(await chromium.connectOverCDP("http://127.0.0.1:" + port));
  // Keep the synthetic login valid through the requested window and the final authenticated teardown.
  const sessionMs = 600_000 + steadySeconds * 1000;
  for (let id = 0; id < people + 2; id++) members.push(await app.person("stage-" + id, "member", "default", sessionMs));
  async function capability(id, method, input) {
    const response = await fetch(addresses[id % 2] + "/workspace-api/capabilities/" + method, {
      method: "POST", headers: { ...members[id], "content-type": "application/json" }, body: JSON.stringify(input),
    });
    if (!response.ok) assert.fail(`${method} ${response.status} ${(await response.json()).message}`);
    return response.json();
  }
  async function room(host) {
    const { meeting } = await capability(host, "meet.meeting.create", { access: "trusted" });
    const { join } = await capability(host, "meet.session.join", { code: meeting.code });
    return { host, code: meeting.code, call: join.call.id, epoch: join.call.mediaEpoch, join };
  }
  async function open(id, room) {
    const answer = id === room.host ? room.join : (await capability(id, "meet.session.join", { code: room.code })).join;
    assert.equal(answer.call.id, room.call);
    assert.equal(answer.call.mediaEpoch, room.epoch);
    assert.equal(answer.media.state, "ready");
    const channel = openSignaling({ callId: room.call, endpointId: answer.endpoint, mediaEpoch: room.epoch,
      onLive: assistant ? event => assistant.listen(id, event) : undefined,
      onChanges(event) { channel.mediaEpoch = event.mediaEpoch; }, onClosed() { if (!ended) disconnected++; },
      socket: (route, protocols) => new WebSocket(addresses[1 - id % 2].replace(/^http/, "ws") + route, { headers: members[id], protocols }),
    });
    channels.set(id, channel);
    caps.set(id, (await channel.request("session.open", { grant: answer.grant })).routerRtpCapabilities);
  }
  async function pageFor(ids, host = browser) {
    const page = await host.newPage();
    owned.push(page);
    await page.exposeFunction("signal", async (id, method, input) => {
      assert.ok(ids.includes(id));
      try {
        const result = await channels.get(id).request(method, input);
        if (probePort && id === 0 && method === "transport.create" && input.direction === "send") {
          for (const candidate of result.transport.iceCandidates) {
            assert.equal(candidate.port, base);
            if (candidate.protocol === "udp") candidate.port = probePort;
          }
        }
        return result;
      } catch (error) {
        // Never log the signaling payload, which may contain credentials.
        t.diagnostic(JSON.stringify({ person: id, method, disconnected }));
        throw error;
      }
    });
    await page.route("http://127.0.0.1/stage", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Stage</title>" }));
    await page.goto("http://127.0.0.1/stage");
    await page.addScriptTag({ content: script });
    return page;
  }
  async function batches(ids, work, observed) {
    for (let i = 0; i < ids.length; i += 4) {
      const group = ids.slice(i, i + 4);
      await Promise.all(group.map(work));
      if (observed) await observed(i + group.length);
    }
  }
  async function publish(page, id) {
    return page.evaluate(([id, caps, hd, single, native, h264, floor, control]) => meetingFixture.publish(id, caps, true, "udp-only", false, true, hd, single, native, h264, { localFloor: floor, control }), [id, caps.get(id), hd, single, nativeCamera, h264, localFloor, control]);
  }
  async function receive(page, id, tracks, port, count = 1) {
    const received = await page.evaluate(([id, caps, tracks]) => meetingFixture.listen(id, caps, tracks, "udp-only"), [id, caps.get(id), tracks]);
    assert.ok(received >= port && received < port + count);
    if (ingress && port === base) assert.equal(received, base + 1);
  }
  const stage = await start("stage", base);
  if (trace) {
    probe = new Worker(new URL("./meet-twcc.mts", import.meta.url), { workerData: { port: base } });
    t.after(() => probe.terminate());
    probePort = (await once(probe, "message"))[0].port;
  }
  const stageWorkers = workers();
  assert.equal(stageWorkers.length, workerCount);
  const main = await room(0);
  const backup = await start("second", base + workerCount);
  const side = await room(people);
  assert.equal(stage.media.inspect()[0].callId, main.call);
  assert.equal(backup.media.inspect()[0].callId, side.call);
  const pair = [people, people + 1];
  for (const id of pair) await open(id, side);
  async function smallRoom(port) {
    const page = await pageFor(pair);
    const source = await publish(page, people);
    assert.equal(source.port, port);
    await receive(page, people + 1, source, port, port === base ? workerCount : 1);
    await expect.poll(async () => {
      const [row] = await page.evaluate(() => meetingFixture.sample());
      return row.twoTones && row.camera.playing && row.camera.frames > 0;
    }, { timeout: 15_000 }).toBe(true);
    return page;
  }
  const initial = await smallRoom(backup.port);
  const ids = Array.from({ length: people }, (_, id) => id);
  const pages = [], senderPages = [], sources = [], byId = [], publishFrom = [];
  for (let i = 0; i < people; i += perPage) {
    const group = ids.slice(i, i + perPage);
    const host = generators.length ? generators[pages.length % generators.length] : browser;
    const sender = await pageFor(group, split ? generators[0] : host);
    const receiver = split ? await pageFor(group, generators[1]) : sender;
    if (encodedOnly && i < sinkSeats) {
      assert.ok(i + group.length <= sinkSeats);
      await receiver.route("http://127.0.0.1/frame-sink.js", route => route.fulfill({
        contentType: "application/javascript", body: sink[0].output.find(item => item.type === "chunk").code,
      }));
      await receiver.evaluate(() => meetingFixture.isolateVideo());
    }
    senderPages.push(sender);
    pages.push(receiver);
    for (const id of group) {
      publishFrom[id] = sender;
      byId[id] = receiver;
    }
  }
  const encoders = async () => (await Promise.all(senderPages.map(page => page.evaluate(() => meetingFixture.stageStats())))).flat()
    .sort((a, b) => a.person - b.person);
  const phases = [];
  // Only attach to the two browsers launched by this diagnostic. Keep identifiers out of reports.
  const monitors = diagnose ? await Promise.all(generators.map(host => host.newBrowserCDPSession())) : [];
  const browserCpu = [];
  async function readCpu() {
    return Promise.all(monitors.map(async monitor => {
      const { processInfo } = await monitor.send("SystemInfo.getProcessInfo");
      return { at: performance.now(), times: new Map(processInfo.map(row => [row.id, row.cpuTime])) };
    }));
  }
  async function finishCpu(phase, before) {
    if (!monitors.length) return;
    const after = await readCpu();
    const cores = after.map((end, i) => {
      const start = before[i];
      let seconds = 0;
      for (const [id, value] of end.times) {
        const first = start.times.get(id);
        if (first !== undefined && value >= first) seconds += value - first;
      }
      return Number((seconds * 1000 / (end.at - start.at)).toFixed(2));
    });
    browserCpu.push({ phase, cores });
  }
  // Open the simulated inputs in order. Their measured preview still runs concurrently.
  if (diagnose) for (const page of senderPages) await page.evaluate(() => meetingFixture.startStageCamera());
  const cameraStart = await readCpu();
  const preview = diagnose ? await Promise.all(senderPages.map(page => page.evaluate(() => meetingFixture.previewStageCamera()))) : [];
  await finishCpu("preview", cameraStart);
  async function observePublishers(phase) {
    if (!diagnose) return;
    const start = await readCpu();
    let first = await encoders(), cpu = cpuTime();
    for (let i = 0; i < 8; i++) {
      await wait(1000);
      const last = await encoders(), next = cpuTime();
      assert.deepEqual(last.map(row => row.person), ids);
      phases.push({ phase, twcc: await feedback(last), second: i + 1, hostIdlePercent: Math.round(100 * idleFraction(cpu, next)), ...publisherWindow(first, last) });
      first = last;
      cpu = next;
    }
    await finishCpu(phase, start);
    if (process.env.MEET_REPORT) await writeFile(process.env.MEET_REPORT + ".phases.json", JSON.stringify({ preview, phases, browserCpu }) + "\n");
  }
  const publisherSetupMs = [];
  const startTime = performance.now();
  await batches(ids, async id => {
    const joining = performance.now();
    await open(id, main);
    sources[id] = await publish(publishFrom[id], id);
    assert.equal(sources[id].port, id === 0 && probePort ? probePort : stage.port);
    publisherSetupMs.push(performance.now() - joining);
  });
  const publishedMs = Math.round(performance.now() - startTime);
  await observePublishers("publish");
  if (trace) assert.ok(phases.some(row => row.twcc.reports && row.twcc.packets), "Missing loopback feedback");
  const ringStart = performance.now();
  // A ring lets every sender prove delivery without asking one laptop to decode an all-to-all conference.
  await batches(ids, id => receive(byId[id], id, sources[(id + 1) % people], stage.port, workerCount));
  const ringMs = performance.now() - ringStart;
  await observePublishers("ring");
  const setup = [];
  let panelMs = 0;
  async function panel(firstCamera, endCamera, voices) {
    const start = performance.now();
    let previous = split || diagnose ? await encoders() : undefined;
    async function checkpoint(seats) {
      const current = await encoders();
      assert.deepEqual(current.map(row => row.person), ids);
      setup.push({ twcc: await feedback(current), firstCamera, endCamera, voices, seats, elapsedMs: Math.round(performance.now() - start),
        ...publisherWindow(previous, current) });
      previous = current;
    }
    await batches(ids, id => {
      const choices = sources.filter((_, other) => other !== id && other !== (id + 1) % people);
      const extra = [...choices.slice(firstCamera, endCamera).map(row => row.camera), ...choices.slice(0, voices).map(row => row.audio)];
      return byId[id].evaluate(([id, extra, batch, stagger]) => meetingFixture.addGallery(id, extra, batch, stagger), [id, extra, batch, stagger]);
    }, previous ? checkpoint : undefined);
    panelMs += performance.now() - start;
  }
  if (steps) {
    await panel(0, 0, 3);
    await observePublishers("voices");
    await panel(0, 4, 0);
    await observePublishers("five-cameras");
    await panel(4, 8, 0);
    await observePublishers("nine-cameras");
  } else if (additional) {
    await panel(0, grid ? 8 : 0, 3);
  }
  const subscribedMs = Math.round(ringMs + panelMs);
  const sample = async () => (await Promise.all(pages.map(page => page.evaluate(() => meetingFixture.sample(undefined, true))))).flat().sort((a, b) => a.person - b.person);
  if (!encodedOnly) await expect.poll(async () => (await sample()).filter(row => row.camera.playing && row.twoTones).length, { timeout: 20_000 }).toBe(people);
  const [state] = stage.media.inspect();
  assert.equal(state.objects.filter(object => object.kind === "producer").length, people * 2);
  assert.equal(state.objects.filter(object => object.kind === "consumer").length, people * (additional + 2));
  await capability(0, "meet.message.post", { call: main.call, text: "stage" });
  assert.equal((await capability(1, "meet.message.list", { call: main.call })).messages[0].text, "stage");
  assert.deepEqual((await capability(people, "meet.message.list", { call: side.call })).messages, []);
  if (adaptive) {
    const desktop = await publishFrom[0].evaluate(() => meetingFixture.shareDesktop(0));
    await batches(ids, id => byId[id].evaluate(([id, screen]) => meetingFixture.protectGallery(id, screen), [id, id ? desktop : undefined]));
    const room = stage.media.inspect().find(room => room.callId === main.call);
    assert.equal(room.objects.filter(object => object.kind === "consumer").length, 349);
    await expect.poll(async () => (await sample()).filter(row => row.screen?.playing && row.screen.frames > 0).length,
      { timeout: 30_000 }).toBe(24);
    const file = await app.call("POST", "/workspace-api/files", { kind: "slide", name: "Shared deck", parentId: null }, members[0]);
    assert.equal(file.status, 201);
    const deck = { call: main.call, file: file.body.id };
    const host = await assistant?.start((method, input) => app.capability(method, input, admin), capability, main.call, deck.file);
    await capability(0, "meet.present.start", deck);
    async function navigate(page) {
      const id = "slide.operation.set-active-slide", subUnitId = host?.slide(page) ?? "slide-" + page;
      const started = performance.now();
      await capability(0, "meet.present.view", { ...deck, operation: { id, params: { unitId: deck.file, subUnitId } } });
      const sent = performance.now();
      const elapsed = () => Math.round(performance.now() - sent);
      const [speech, readers] = await Promise.allSettled([host?.present((page - 1) % 2 + 1).then(elapsed), batches(ids, async person => {
        const { presentation } = await capability(person, "meet.present.get", { call: main.call });
        assert.equal(presentation.file.id, deck.file);
        assert.equal(presentation.view.operations[id].params.subUnitId, subUnitId);
      }).then(elapsed)]);
      if (readers.status === "rejected") throw readers.reason;
      if (speech.status === "rejected") throw speech.reason;
      return { viewMs: Math.round(sent - started), readersMs: readers.value, narrationMs: speech.value };
    }
    const { measureResilience } = await import("./meet-resilience.ts");
    const result = await measureResilience({
      sample, encoders, navigate, steadySeconds, resilience, disconnected: () => disconnected,
      change: (id, enabled) => publishFrom[id].evaluate(([id, enabled]) => meetingFixture.stageHighLayer(id, enabled), [id, enabled]),
      report: process.env.MEET_REPORT,
    });
    const hosting = await host?.finish();
    ended = true;
    await capability(0, "meet.present.stop", { call: main.call });
    for (const room of [side, main]) await capability(room.host, "rtc.call.end", { call: room.call });
    await expect.poll(() => stage.media.inspect().length, { timeout: 15_000 }).toBe(0);
    const report = { ...result, hosting, node: process.version, browser: browser.version(), people, workerCount, desktopReceivers: 24,
      subscriptions: 349, disconnected, hardware: { cpu: cpus()[0].model, cores: availableParallelism() } };
    if (process.env.MEET_REPORT) await writeFile(process.env.MEET_REPORT, JSON.stringify(report, null, 2) + "\n");
    assert.equal(disconnected, 0);
    assert.deepEqual(result.failures, []);
    return;
  }
  if (encodedOnly) {
    // A transport control has its own report and cannot enter the playback gate.
    const sinks = witness ? pages.slice(0, -1) : pages;
    const visible = async () => (await pages.at(-1).evaluate(() => meetingFixture.sample(undefined, true)))[0];
    if (witness) await expect.poll(async () => {
      const row = await visible();
      return row.person === sinkSeats && row.camera.playing && row.twoTones &&
        row.tiles.filter(tile => tile.kind === "video" && tile.decoded > 0).length === 8;
    }, { timeout: 20_000 }).toBe(true);
    const frames = () => Promise.all(sinks.map(page => page.evaluate(() => meetingFixture.encodedFrames())));
    await expect.poll(async () => (await frames()).flatMap(row => row.counts).filter(row => row.frames > 0).length,
      { timeout: 20_000 }).toBe(sinkSeats * 9);
    await wait(5000);
    const loadStart = processSnapshot();
    const startWorkers = workers(), startBrowser = await readCpu();
    const started = performance.now();
    let previous = await frames(), prior = await encoders(), cpu = cpuTime();
    const before = await sample(), timeline = [];
    let lastVisible = witness ? before.at(-1) : undefined;
    await feedback(prior);
    for (let i = 0; i < steadySeconds; i++) {
      await wait(1000);
      const [current, sending, seat] = await Promise.all([frames(), encoders(), witness && visible()]);
      const host = cpuTime();
      const rates = current.flatMap((page, index) => {
        assert.equal(page.failures, 0);
        const start = previous[index];
        assert.ok(page.at > start.at && start.counts.length === page.counts.length);
        return page.counts.map((track, j) => {
          const first = start.counts[j];
          assert.ok(track.primary === first.primary && track.frames >= first.frames);
          return { primary: track.primary, fps: (track.frames - first.frames) * 1000 / (page.at - start.at) };
        });
      });
      const primary = rates.filter(r => r.primary), thumbnails = rates.filter(r => !r.primary);
      assert.equal(primary.length, sinkSeats);
      assert.equal(thumbnails.length, sinkSeats * 8);
      let playback;
      if (witness) {
        const priorCamera = lastVisible.camera;
        const delta = videoDelta(priorCamera, seat.camera);
        const tiles = seat.tiles.filter(tile => tile.kind === "video");
        assert.equal(tiles.length, 8);
        let thumbnailFreezes = 0, thumbnailStalls = 0;
        for (const tile of tiles) {
          const previous = lastVisible.tiles.find(row => row.id === tile.id);
          const continuous = !!tile.series && tile.series === previous?.series;
          thumbnailFreezes = addFreezes(thumbnailFreezes, continuous, previous?.freezes, tile.freezes);
          if (!continuous || tile.decoded <= previous.decoded) thumbnailStalls++;
        }
        playback = { person: seat.person, height: seat.camera.height,
          fps: delta.continuous && delta.sampleMs > 0 ? delta.frames * 1000 / delta.sampleMs : 0,
          freezes: addFreezes(0, delta.continuous, priorCamera.freezes, seat.camera.freezes),
          interruption: interruptedPair(lastVisible, seat), thumbnailStalls, thumbnailFreezes,
          receiver: receiverInterval(priorCamera, seat.camera) };
        lastVisible = seat;
      }
      timeline.push({ playback, ...publisherWindow(prior, sending), twcc: await feedback(sending), second: i + 1,
        hostIdlePercent: Math.round(100 * idleFraction(cpu, host)), primaryAt25: primary.filter(r => r.fps >= 25).length,
        primaryStalls: primary.filter(r => !r.fps).length, thumbnailStalls: thumbnails.filter(r => !r.fps).length });
      previous = current;
      prior = sending;
      cpu = host;
    }
    const steadyMs = Math.round(performance.now() - started);
    const hostCores = processCores(loadStart, processSnapshot());
    await finishCpu("encoded", startBrowser);
    const after = await sample(), endWorkers = workers();
    const workerCpu = stageWorkers.map(stage => {
      const seconds = list => list.find(row => row.pid === stage.pid).seconds;
      return Math.round(100000 * (seconds(endWorkers) - seconds(startWorkers)) / steadyMs);
    });
    const video = rows => rows.slice(0, sinkSeats).flatMap(row => [row.camera.frames, ...row.tiles.filter(tile => tile.kind === "video").map(tile => tile.decoded)]);
    assert.equal(video(before).length, sinkSeats * 9);
    assert.equal(video(after).length, sinkSeats * 9);
    assert.ok([...video(before), ...video(after)].every(value => !value), "The diagnostic must have no decoded video");
    const audio = rows => rows.flatMap(row => [row.packets, ...row.tiles.filter(tile => tile.kind === "audio").map(tile => tile.packets)]);
    const initialAudio = audio(before);
    assert.equal(initialAudio.length, people * 4);
    assert.equal(audio(after).length, people * 4);
    const audioFresh = audio(after).filter((n, i) => n > initialAudio[i]).length;
    const result = { hostCores, sinkSeats, witness, qualify: false, people, subscriptions: people * 13, ingress, workerCpu, steadyMs, audioFresh,
      disconnected, phases, setup, browserCpu, timeline, browser: browser.version(), node: process.version };
    if (process.env.MEET_REPORT) await writeFile(process.env.MEET_REPORT, JSON.stringify(result, null, 2) + "\n");
    ended = true;
    for (const room of [side, main]) await capability(room.host, "rtc.call.end", { call: room.call });
    assert.equal(disconnected, 0);
    assert.equal(audioFresh, people * 4);
    if (witness) assert.ok(timeline.every(({ playback }) => !playback.interruption && !playback.thumbnailStalls &&
      playback.freezes === 0 && playback.thumbnailFreezes === 0 && playback.height >= 720 && playback.fps >= 25),
      "The single playback seat missed its nine-camera target");
    assert.ok(timeline.every(row => !row.primaryStalls && !row.thumbnailStalls), "Missing complete encoded frames");
    return;
  }
  if (stagger) {
    const targets = (await sample()).flatMap(row => row.tiles.filter(tile => tile.kind === "video" && tile.target > 0));
    assert.equal(targets.length, people * 8, "Every thumbnail must accept its playout hint");
  }
  let layerRecovery;
  if (recovery) {
    // Seat 0 receives seat 1 in the ring. Require both a changed preference and real decoder progress.
    const primary = () => stage.media.inspect()[0].objects.find(row => row.layers && row.endpointId === channels.get(0).endpointId)?.layers;
    const read = async () => (await sample())[0];
    const change = active => publishFrom[1].evaluate(value => meetingFixture.stageHighLayer(1, value), active);
    // Playwright consumes the intervals array during each poll.
    const options = () => ({ timeout: 10_000, intervals: [50] });
    const trials = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect.poll(async () => (await read()).camera.height, options()).toBe(720);
      const before = await read();
      await change(false);
      const started = performance.now();
      await expect.poll(() => primary()?.preferred, options()).toBe(0);
      const detectedMs = Math.round(performance.now() - started);
      await expect.poll(async () => (await read()).camera.height, options()).toBe(90);
      const thumbnailMs = Math.round(performance.now() - started);
      const low = await read();
      await change(true);
      const resumed = performance.now();
      await expect.poll(() => primary()?.preferred, options()).toBe(1);
      const preferredMs = Math.round(performance.now() - resumed);
      await expect.poll(async () => (await read()).camera.height, options()).toBe(720);
      const restoredMs = Math.round(performance.now() - resumed);
      const after = await read();
      assert.equal(primary()?.preferred, 1);
      assert.ok(after.packets > low.packets && low.packets > before.packets);
      assert.ok(after.camera.frames > low.camera.frames && low.camera.frames > before.camera.frames);
      trials.push({ detectedMs, thumbnailMs, preferredMs, restoredMs });
    }
    const median = key => trials.map(row => row[key]).sort((a, b) => a - b)[1];
    layerRecovery = { detectedMs: median("detectedMs"), thumbnailMs: median("thumbnailMs"),
      preferredMs: median("preferredMs"), restoredMs: median("restoredMs"), trials };
  }
  // Let the congestion controller settle before measuring the negotiated HD layer.
  if (hd) await wait(5000);
  const sendBefore = await encoders();
  const before = await sample();
  const extraBefore = new Map(before.flatMap(row => row.tiles).map(row => [row.id, row]));
  let prior = before, intervals = 0, stalledSamples = 0;
  const interruptions = [];
  function observe(current, steadyInterval = 0) {
    assert.equal(current.length, people);
    for (const row of current) {
      const previous = prior[row.person];
      const interruption = interruptedPair(previous, row);
      if (!interruption) continue;
      stalledSamples++;
      if (interruptions.length < 12) {
        interruptions.push({ phase: steadyInterval ? "steady" : "recovery", interval: steadyInterval || intervals + 1,
          receiver: row.person, source: (row.person + 1) % people, receiverStats: receiverInterval(previous.camera, row.camera), ...interruption });
      }
    }
    prior = current;
    intervals++;
  }
  const workerBefore = workers().filter(worker => stageWorkers.some(stage => stage.pid === worker.pid));
  assert.equal(workerBefore.length, workerCount);
  const failure = performance.now();
  const checkStage = async () => {
    const current = await sample();
    observe(current);
  };
  await backup.stop();
  await expect.poll(async () => {
    if (performance.now() - failure >= 1000) await checkStage();
    return pair.every(id => channels.get(id).mediaEpoch === side.epoch + 1);
  }, { timeout: 30_000, intervals: [1000] }).toBe(true);
  const epochMs = Math.round(performance.now() - failure);
  await initial.close();
  for (const id of pair) {
    const { snapshot } = await channels.get(id).request("session.sync", {});
    assert.equal(snapshot.mediaEpoch, side.epoch + 1);
    caps.set(id, snapshot.routerRtpCapabilities);
  }
  const recovered = await smallRoom(stage.port);
  const recoveredMs = Math.round(performance.now() - failure);
  await checkStage();
  // Keep one full checkpoint and compact interval summaries even in a two-hour run.
  const rates = [], heights = [], slowSamples = [];
  const loadStart = diagnose || qualify ? processSnapshot() : undefined;
  const gridCpu = await readCpu();
  const steadyStart = performance.now();
  let failedGate;
  let freezes = 0, thumbnailFreezes = 0;
  const timeline = [];
  const receivers = new Map(ids.map(id => [channels.get(id).endpointId, id]));
  const sourcesByReceiver = ids.map(id => channels.get((id + 1) % people).endpointId);
  function forwardedLayers() {
    const layers = new Map();
    if (hd && !single) {
      const room = stage.media.inspect().find(room => room.callId === main.call);
      for (const entry of room.objects) {
        const id = receivers.get(entry.endpointId);
        if (entry.layers && id !== undefined && entry.sourceEndpoint === sourcesByReceiver[id]) layers.set(id, entry.layers);
      }
      assert.equal(layers.size, people, "every primary receiver must map to its own SFU consumer");
    }
    return layers;
  }
  const slowByReceiver = ids.map(() => 0);
  const worstIntervals = [];
  const loadAtStart = loadavg()[0];
  let slowCount = 0, thumbnailStalls = 0, longestThumbnailStall = 0;
  const stalled = new Map();
  let previousTiles = new Map(prior.flatMap(row => row.tiles).map(row => [row.id, row]));
  let priorSend = hd ? await encoders() : [];
  const failoverTwcc = await feedback(priorSend);
  let lastRates = [];
  let previousCpu = cpuTime();
  for (let i = 0; i < steadySeconds; i++) {
    const checkpoint = performance.now(), previousSlow = slowCount;
    await wait(1000);
    const wake = performance.now();
    const timed = async work => {
      const rows = await work();
      return { rows, ms: Math.round(performance.now() - wake) };
    };
    const [incoming, outgoing] = await Promise.all([timed(sample), hd ? timed(encoders) : { rows: [], ms: 0 }]);
    const current = incoming.rows, sending = outgoing.rows;
    const tiles = current.flatMap(row => row.tiles);
    const forwarded = forwardedLayers();
    const sourceIntervals = sending.map((row, index) => senderInterval(priorSend[index], row));
    const slowStages = { sender: 0, thumbnail: 0, arrival: 0, decode: 0, unknown: 0 };
    lastRates = sourceIntervals.map(row => row.fps);
    if (grid) {
      assert.equal(tiles.filter(tile => tile.kind === "video").length, people * 8);
      for (const tile of tiles) {
        if (tile.kind !== "video") continue;
        const previous = previousTiles.get(tile.id);
        const continuous = !!tile.series && tile.series === previous?.series;
        thumbnailFreezes = addFreezes(thumbnailFreezes, continuous, previous?.freezes, tile.freezes);
        if (continuous && tile.decoded > previous.decoded) {
          stalled.delete(tile.id);
        } else {
          thumbnailStalls++;
          const consecutive = (stalled.get(tile.id) ?? 0) + 1;
          longestThumbnailStall = Math.max(longestThumbnailStall, consecutive);
          stalled.set(tile.id, consecutive);
        }
      }
      previousTiles = new Map(tiles.map(tile => [tile.id, tile]));
    }
    for (const row of current) {
      const previous = prior[row.person].camera;
      const delta = videoDelta(previous, row.camera);
      freezes = addFreezes(freezes, delta.continuous, previous.freezes, row.camera.freezes);
      const fps = delta.continuous && delta.sampleMs > 0 ? delta.frames * 1000 / delta.sampleMs : 0;
      rates.push(fps);
      heights.push(row.camera.height);
      if (hd && (fps < 25 || row.camera.height < 720)) {
        slowCount++;
        slowByReceiver[row.person]++;
        // Match the receiver to its ring source. Bound diagnostics even in a long failing run.
        const source = (row.person + 1) % people;
        slowStages[slowStage(lastRates[source], sending[source].height, forwarded.get(row.person)?.selected, previous, row.camera)]++;
        if (slowSamples.length < 12) {
          slowSamples.push({ interval: i + 1, receiver: row.person, source, height: row.camera.height,
            fps: Number(fps.toFixed(2)), encodedFps: lastRates[source] === null ? null : Number(lastRates[source].toFixed(2)),
            sfu: forwarded.get(row.person), pausedByBandwidth: sourceIntervals[source].pausedByBandwidth, targetKbps: sending[source].targetKbps, availableKbps: sending[source].availableKbps,
            roundTripMs: sending[source].roundTripMs, encodedHeight: sending[source].height, limitation: sending[source].reason, jitterMs: Math.round(1000 * row.camera.jitter) });
        }
      }
    }
    const decodedHd = current.filter(row => row.camera.height >= 720 && row.camera.frames > prior[row.person].camera.frames).length;
    const receiverStats = receiverWindow(prior.map(row => row.camera), current.map(row => row.camera));
    observe(current, i + 1);
    // A brief pause and resume can fit between two samples.
    const limited = sending.filter((row, index) => row.limited || row.holds > priorSend[index].holds).length;
    if (qualify) failedGate = galleryFailure(steadySeconds, { interruptions: stalledSamples, thumbnailStalls, freezes, thumbnailFreezes, limited, slowByReceiver });
    if (hd) {
      const sumDelta = key => sending.reduce((sum, row, index) => {
        const delta = row[key] - priorSend[index][key];
        return Number.isFinite(delta) && delta >= 0 ? sum + delta : NaN;
      }, 0);
      const packets = sumDelta("sent");
      const encoded = sumDelta("frames");
      const valid = sending.filter(row => row.id && row.sampledAt > 0);
      assert.equal(valid.length, people, "every publisher must report its negotiated main RID");
      const host = cpuTime();
      const hostIdlePercent = Math.round(100 * idleFraction(previousCpu, host));
      previousCpu = host;
      const summary = {
        ...publisherWindow(priorSend, sending), receiverStats, slowStages, twcc: await feedback(sending), hostIdlePercent, sampleOverrunMs: Math.round(performance.now() - checkpoint - 1000),
        wakeDelayMs: Math.round(wake - checkpoint - 1000), receiverStatsMs: incoming.ms, senderStatsMs: outgoing.ms,
        second: i + 1, freezes, thumbnailFreezes, failedGate, slow: slowCount - previousSlow, stalls: stalledSamples, thumbnailStalls,
        limited, restored: sending.filter(row => !row.limited && row.restored).length,
        capturing: sending.filter((row, index) => row.captured > priorSend[index].captured).length,
        idle: lastRates.filter(rate => rate === 0).length,
        sending: sending.filter((row, index) => row.sent > priorSend[index].sent).length,
        sfuFallback: [...forwarded.values()].filter(layer => layer.preferred === 0).length,
        sfuHd: [...forwarded.values()].filter(layer => layer.selected === 1).length,
        sfuNoLayer: [...forwarded.values()].filter(layer => layer.selected === undefined).length,
        sfuMissingHd: [...forwarded.values()].filter(layer => layer.scores[1] === 0).length,
        decodingHd: decodedHd,
        bandwidth: sending.filter(row => row.reason === "bandwidth").length, cpu: sending.filter(row => row.reason === "cpu").length,
        peakAverageSendDelayMs: Math.max(...sending.map((row, index) => {
          const previous = priorSend[index];
          const packets = row.sent - previous.sent;
          return packets > 0 ? Math.round(1000 * (row.sendDelay - previous.sendDelay) / packets) : 0;
        })),
        availableKbps: Math.round(sending.reduce((sum, row) => sum + row.availableKbps, 0) / people),
        averageEncodeMs: Math.round(1000 * sumDelta("encodeSeconds") / encoded),
        averageSendDelayMs: Math.round(1000 * sumDelta("sendDelay") / packets),
        keyFrames: sumDelta("keyFrames"), pli: sumDelta("pli"), upstreamLost: sumDelta("upstreamLost"),
        packets, sentKbit: Math.round(sumDelta("sendBytes") * 8 / 1000),
      };
      timeline.push(summary);
      if (process.env.MEET_REPORT && (failedGate || i === 0 || (i + 1) % 10 === 0)) {
        await writeFile(process.env.MEET_REPORT + ".progress.json", JSON.stringify(summary) + "\n");
      }
    }
    if (slowCount > previousSlow) {
      // Keep room-wide context even when the first slow interval fills the individual sample budget.
      worstIntervals.push({
        interval: i + 1, elapsedMs: Math.round(performance.now() - checkpoint), directorLoad: loadavg()[0],
        slowReceivers: slowCount - previousSlow, belowHd: current.filter(row => row.camera.height < 720).length,
        cpuLimited: sending.filter(row => row.reason === "cpu").length,
        bandwidthLimited: sending.filter(row => row.reason === "bandwidth").length,
        pausedByBandwidth: sourceIntervals.filter(row => row.pausedByBandwidth).length,
        under25Encoded: lastRates.filter(rate => rate !== null && rate < 25).length,
      });
      worstIntervals.sort((a, b) => b.slowReceivers - a.slowReceivers);
      if (worstIntervals.length > 12) worstIntervals.pop();
    }
    priorSend = sending;
    if (failedGate) break;
  }
  const steadyMs = Math.round(performance.now() - steadyStart);
  const hostCores = loadStart && processCores(loadStart, processSnapshot());
  await finishCpu("steady", gridCpu);
  const after = prior;
  const elapsed = Math.round(performance.now() - failure);
  const extraAfter = after.flatMap(row => row.tiles);
  assert.equal(extraAfter.length, people * additional);
  const extraFresh = extraAfter.filter(row => {
    const start = extraBefore.get(row.id);
    return start && row.series && row.series === start.series && row.decoded > start.decoded && row.packets > start.packets;
  });
  const tileHeights = {};
  for (const tile of extraAfter) {
    if (tile.kind === "video") tileHeights[tile.height] = (tileHeights[tile.height] ?? 0) + 1;
  }
  const sendAfter = await encoders();
  const sendFps = sendAfter.map((row, index) => {
    assert.equal(row.person, index);
    return senderInterval(sendBefore[index], row).fps ?? 0;
  }).sort((a, b) => a - b);
  const workerAfter = workers();
  const workerUsage = workerBefore.map(start => {
    const end = workerAfter.find(worker => worker.pid === start.pid);
    assert.ok(end);
    return { cpuPercent: Math.round(100000 * (end.seconds - start.seconds) / elapsed), rssKiB: end.rssKiB };
  });
  const [resumed] = await recovered.evaluate(() => meetingFixture.sample());
  assert.ok(resumed.camera.playing && resumed.twoTones);
  assert.equal(disconnected, 0);
  assert.equal(stage.media.inspect().length, 2);
  assert.equal(after.length, people);
  const deltas = after.map((row, id) => {
    const first = before[id], camera = videoDelta(first.camera, row.camera);
    assert.equal(row.person, id);
    assert.equal(channels.get(id).mediaEpoch, main.epoch);
    assert.equal(row.camera.source, sources[(id + 1) % people].camera);
    assert.ok(row.connection === "connected" && row.twoTones && row.packets > first.packets && row.bytes > first.bytes);
    assert.ok(row.camera.playing && camera.continuous && camera.frames > 0 && camera.bytes > 0);
    return { frames: camera.frames, bytes: camera.bytes + row.bytes - first.bytes, packets: camera.packets + row.packets - first.packets,
      lost: row.lost - first.lost + row.camera.lost - first.camera.lost, jitter: Math.max(row.jitter, row.camera.jitter) };
  });
  const sum = key => deltas.reduce((total, row) => total + row[key], 0);
  const low = values => values.sort((a, b) => a - b)[Math.ceil(values.length * 0.05) - 1];
  const report = { hd, hostCores, stagger, layerRecovery, failoverTwcc, split, diagnose, steps, batch, preview, phases, setup, browserCpu, control, localFloor, sharedUdpReceiveBytes, nativeCamera, single, h264, grid, focus, tileHeights, thumbnailStalls, longestThumbnailStall, subscriptions: people * (additional + 2), workerCount, extraFresh: extraFresh.length, extraExpected: extraAfter.length, generatorBrowsers: generators.length || 1, ...(hd && {
    decoders: [...new Set(after.map(row => row.camera.decoder))], efficientDecoders: after.filter(row => row.camera.efficient).length,
    encoders: [...new Set(sendAfter.map(row => row.encoder))], scalability: [...new Set(sendAfter.map(row => row.scalability))], codecs: [...new Set(sendAfter.map(row => row.codec))],
    timeline, perPage, loadAtStart, loadAtEnd: loadavg()[0], worstIntervals, slowCount, worstReceiverSlowIntervals: Math.max(...slowByReceiver), slowSamples, p05EncodedFps: Number(sendFps[Math.ceil(people * 0.05) - 1].toFixed(2)),
    hdSenders: priorSend.filter((row, index) => row.height >= 720 && lastRates[index] > 0).length,
    cpuLimited: sendAfter.filter(row => row.reason === "cpu").length,
    bandwidthLimited: sendAfter.filter(row => row.reason === "bandwidth").length,
  }), qualify, failedGate, freezes, thumbnailFreezes, steadyMs, sampledIntervals: rates.length / people, steadySeconds, p05Fps: Number(low(rates).toFixed(2)), p05Height: low(heights), publishers: people, verifiedPairs: deltas.length, sideParticipants: 2, publishedMs, subscribedMs,
    node: process.version, browser: browser.version(), hardware: { cpu: cpus()[0].model, cores: availableParallelism(), ramBytes: totalmem() },
    p95PublisherSetupMs: Math.round(publisherSetupMs.sort((a, b) => a - b)[Math.ceil(people * 0.95) - 1]),
    ingress, workerUsage, workerCpuPercent: workerUsage[0].cpuPercent, workerRssKiB: workerUsage[0].rssKiB,
    epochMs, recoveredMs, sampleMs: elapsed, intervals, stalledSamples, interruptions, minFrames: Math.min(...deltas.map(row => row.frames)),
    rtpMbps: sum("bytes") * 8 / elapsed / 1000, packetsPerSecond: Math.round(sum("packets") * 1000 / elapsed),
    lostDelta: sum("lost"), maxClosingJitterMs: Math.round(Math.max(...deltas.map(row => row.jitter)) * 1000), disconnected };
  ended = true;
  for (const room of [side, main]) await capability(room.host, "rtc.call.end", { call: room.call });
  await expect.poll(() => stage.media.inspect().length, { timeout: 15_000 }).toBe(0);
  t.diagnostic(JSON.stringify({ ...report, timeline: undefined, phases: undefined, setup: undefined }));
  assert.ok(Number.isFinite(report.lostDelta) && Number.isFinite(report.maxClosingJitterMs));
  if (process.env.MEET_REPORT) await writeFile(process.env.MEET_REPORT, JSON.stringify(report, null, 2) + "\n");
  if (qualify) {
    assert.equal(failedGate, undefined, "the full gallery challenge must pass without an early stop");
    assert.equal(report.sampledIntervals, steadySeconds);
    assert.ok(steadyMs >= 1_800_000);
  }
  assert.equal(extraFresh.length, extraAfter.length, "all additional video and audio subscriptions made progress");
  assert.equal(stalledSamples, 0);
  assert.equal(thumbnailStalls, 0, "every gallery thumbnail decoded fresh frames each second");
  if (hd) {
    assert.ok(report.p05Height >= 720, "the main stream reached HD");
    assert.ok(low(rates) >= 25, "the main stream sustained 25 decoded frames per second");
  }
});
