// Opt-in BP3 capacity proof. Every browser receiver uses a separate authenticated Workspace signaling connection.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join as pathJoin } from "node:path";
import { availableParallelism, cpus, freemem, loadavg, tmpdir, totalmem } from "node:os";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { chromium, expect } from "@playwright/test";
import { build } from "vite";
import { accountsServer } from "../../apps/api/src/testing.ts";
import { permittedProtocol } from "./meet-network-path.ts";
import { receiverLayout, roomCapacity } from "./meet-room-capacity.ts";
import { generatorHosts } from "./meet-generator-hosts.mts";
import { microphoneWav } from "./meet-microphone.ts";
import { workers } from "./meet-workers.ts";
import { videoDelta } from "./meet-video-sample.ts";
import { openSignaling } from "../../modules/meet/client/call/signaling.ts";
import { createLoopbackCascade, createMediasoupEngine } from "../../services/media/mediasoup.ts";
import { createMediaService } from "../../services/media/registry.ts";
import { serveMedia } from "../../services/media/server.ts";

const allocation = process.env.MEET_MEDIA_PROFILE === "allocation";
const control = allocation || process.env.MEET_MEDIA_PROFILE === "control";
test(control ? "distinct signed-in people hold signaling sessions and read chat and slides in one Meet room"
  : "distinct signed-in people join one Meet room and receive the same patterned media across native workers", { timeout: process.env.MEET_RECORDS ? 3 * 60_000 : 25 * 60_000 }, async t => {
  const people = Number(process.env.MEET_PEOPLE ?? "8");
  const records = process.env.MEET_RECORDS;
  const clustered = process.env.MEET_CLUSTER === "1";
  assert.ok(!clustered || !records, "The recording drill controls its own database");
  assert.ok(Number.isInteger(people) && (people >= 4 || (records && people === 2)) && people <= 2000);
  const selection = process.env.MEET_MEDIA_PROFILE ?? "audio";
  assert.ok(["audio", "camera", "two-cameras", "mixed", "control", "allocation"].includes(selection), "Unknown room profile");
  if (records) {
    assert.ok(["configured", "absent"].includes(records), "Select configured or absent recording");
    assert.ok([2, 4, 8, 16].includes(people) && selection === "audio", "The recording qualification uses 2, 4, 8 or 16 people and one microphone");
  }
  const nativeSpeech = process.env.MEET_SPEECH_MODEL_DIRECTORY;
  if (nativeSpeech) assert.ok(records === "configured" && people === 4, "Native CPU speech uses one four-person configured profile");
  const camera = selection !== "audio";
  const mixed = selection === "mixed";
  const senders = allocation || mixed || selection === "two-cameras" ? 2 : 1;
  const topology = process.env.MEET_TOPOLOGY ?? "pool";
  assert.ok(["pool", "origin", "cascade", "ows"].includes(topology));
  const scheduled = topology === "ows";
  const failEdge = process.env.MEET_FAIL_EDGE === "1";
  assert.ok(!failEdge || scheduled, "Edge loss requires the scheduled OWS pair");
  const comparison = topology !== "pool";
  const capacity = roomCapacity(people, selection);
  const workerCount = comparison ? (topology === "origin" ? 1 : 2) : capacity.workerCount;
  const singleRouterReceivers = comparison ? senders : capacity.singleRouterReceivers;
  const directConsumers = capacity.directConsumers;
  const route = process.env.MEET_RECEIVER_ROUTE ?? "strict-udp";
  assert.ok(["strict-udp", "service", "udp-only"].includes(route), "Select a supported native network profile");
  // Remote browsers run on dedicated hosts. Their control channels are authenticated tunnels terminating on loopback.
  const { controls, listenIp } = generatorHosts(people - senders);
  assert.ok(!comparison || (mixed && clustered && !controls.length && directConsumers <= 500),
    "Compare one local origin with one receiver SFU under an identical mixed load");
  const explicitCounts = process.env.MEET_RECEIVER_COUNTS;
  assert.ok(explicitCounts === undefined || controls.length, "Explicit counts require ordered receiver control ports");
  assert.ok(control || people <= 500 || controls.length, "Use distributed receivers for more than 500 media participants");
  assert.ok(!control || !controls.length, "The control drill opens no browsers");
  const layout = receiverLayout(people, senders, controls.length || 1, explicitCounts);
  const progress = { requested: people, phase: "starting", join: 0, leave: 0, closedBeforeMeasure: 0, checkpoints: [] };
  if (process.env.MEET_REPORT) t.after(() => writeFile(process.env.MEET_REPORT + ".progress.json", JSON.stringify(progress) + "\n"));
  const clients = new Map();
  let sourceBrowser;
  const receiverBrowsers = [], pages = [];
  const directory = control ? undefined : await mkdtemp(pathJoin(tmpdir(), "meet-pattern-"));
  t.after(async () => {
    for (const client of clients.values()) client.close();
    try {
      // Release the native decoders before closing a browser hosting many receivers.
      await Promise.allSettled(pages.map(page => page.evaluate(() => meetingFixture.close())));
      await Promise.allSettled(pages.map(page => page.close()));
      await Promise.all([...receiverBrowsers.map(browser => browser.close()), sourceBrowser?.close()]);
    }
    finally { if (directory) await rm(directory, { recursive: true, force: true }); }
  });
  const secret = randomBytes(32).toString("hex");
  const firstPort = 44000 + Math.floor(Math.random() * 2000);
  const engine = topology === "cascade" ? await createLoopbackCascade(firstPort)
    : await createMediasoupEngine({ workers: scheduled || control && !allocation ? 1 : workerCount, listenIp, ports: firstPort });
  const relay = { group: "bench", peers: ["127.0.0.1"] };
  const media = createMediaService({ engine, nodeId: "capacity", singleRouterReceivers,
    ...(scheduled && { cascade: { ...relay, role: "origin" } }) });
  const service = serveMedia({ service: media, secret });
  const mediaPort = await service.listen(0, "127.0.0.1");
  t.after(() => service.close());
  const artifacts = records ? await (await import("./meet-room-recording.mts")).recordingProfile(t, records, people) : undefined;
  const settings = {
    ...(failEdge && { WORKSPACE_RTC_MEDIA_LEASE_SECONDS: "3" }),
    WORKSPACE_TESTING: "1", WORKSPACE_MODULES: ["organization", "authorization", "rtc", "meet",
      ...(clustered ? ["admin"] : []), ...(mixed || control ? ["files", "drive", "exchange", "office"] : [])].join(","),
    WORKSPACE_RTC_MEETING_PARTICIPANTS: String(people), WORKSPACE_RTC_MEDIA_SECRET: secret, WORKSPACE_RTC_GRANT_KEY: randomBytes(32).toString("hex"),
  };
  const local = "http://127.0.0.1:" + mediaPort;
  const cluster = clustered ? await (await import("../../apps/api/src/rtc-cluster.testing.ts")).mediaClusterServer(t, settings, scheduled) : undefined;
  if (cluster) await cluster.attach("capacity", local);
  let edge, stopEdge;
  if (scheduled) {
    edge = createMediaService({ engine: await createMediasoupEngine({ workers: 1, listenIp, ports: firstPort + 1 }),
      nodeId: "edge", cascade: { ...relay, role: "edge" } });
    const receiver = serveMedia({ service: edge, secret });
    let stopped;
    stopEdge = () => stopped ??= receiver.close();
    t.after(stopEdge);
    await cluster.attach("edge", "http://127.0.0.1:" + await receiver.listen(0, "127.0.0.1"));
  }
  const app = cluster?.app ?? await accountsServer(t, { ...settings, WORKSPACE_RTC_MEDIA_URL: local,
    ...artifacts?.settings }).finally(() => artifacts?.releaseDatabaseAfterServer());
  const address = cluster?.address ?? await app.server.app.listen({ host: "127.0.0.1", port: 0 });
  const members = [];
  for (let i = 0; i <= people; i++) members.push(await app.person(`bench-${i}`, i === 0 ? "owner" : "member", "default", 40 * 60_000));
  async function request(person, id, input) {
    const response = await fetch(`${address}/workspace-api/capabilities/${id}`, { method: "POST", headers: {
      ...members[person], "content-type": "application/json",
    }, body: JSON.stringify(input) });
    return { status: response.status, body: await response.json() };
  }
  async function capability(person, id, input) {
    const result = await request(person, id, input);
    assert.equal(result.status, 200, `${id}: ${result.body.message ?? result.status}`);
    return result.body;
  }
  const { meeting } = await capability(0, "meet.meeting.create", { access: "trusted" });
  const endpoints = new Set(), entered = [];
  const groupOf = person => layout.pageByPerson[person];
  const hostOf = person => layout.browserByPage[groupOf(person)];
  if (!control) {
    const microphone = pathJoin(directory, "microphone.wav");
    if (nativeSpeech) (await import("./meet-room-speech.mts")).synthesizeMicrophone(microphone);
    else await writeFile(microphone, microphoneWav());
    const compiled = await build({ configFile: false, logLevel: "error", build: { write: false, lib: { entry: "tests/perf/meet-room-device.ts", name: "meetingFixture", formats: ["iife"] } } });
    const script = compiled[0].output.find(item => item.type === "chunk").code;
    const flags = ["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"];
    const chrome = { channel: "chrome", executablePath: process.env.MEET_CHROME };
    sourceBrowser = await chromium.launch({ ...chrome, args: [...flags, "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--use-file-for-fake-audio-capture=" + microphone] });
    if (controls.length) {
      for (const port of controls) receiverBrowsers.push(await chromium.connectOverCDP("http://127.0.0.1:" + port));
    } else receiverBrowsers.push(await chromium.launch({ ...chrome, args: flags }));
    for (const [group, host] of layout.browserByPage.entries()) {
      const page = await (host === -1 ? sourceBrowser : receiverBrowsers[host]).newPage();
      pages.push(page);
      await page.exposeFunction("signal", (person, method, input) => {
        assert.equal(groupOf(person), group);
        return clients.get(person).request(method, input);
      });
      await page.route("http://127.0.0.1/fixture", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Private media fixture</title>" }));
      await page.goto("http://127.0.0.1/fixture");
      await page.addScriptTag({ content: script });
    }
  }
  const receiverPorts = new Map(), starting = performance.now();
  progress.phase = "joining";
  let callId, epoch;
  const published = [], senderCapabilities = [];
  // Native SFU allocation through real signaling. There is no remote DTLS peer and no RTP receipt here.
  async function allocate(person, caps) {
    if (person < senders) {
      const { dtls, opus, track, vp8 } = await import("../../apps/api/src/rtc-media.testing.ts");
      const channel = clients.get(person);
      const { transport } = await channel.request("transport.create", { direction: "send" });
      await channel.request("transport.connect", { transport: transport.id, dtlsParameters: dtls });
      for (const source of ["microphone", person === 0 ? "camera" : "screen"]) {
        const rtpParameters = track(source === "microphone" ? opus : vp8, 1000 + published.length);
        const { producer } = await channel.request("producer.create", { transport: transport.id, source, rtpParameters });
        published.push({ producer, owner: person });
      }
      senderCapabilities[person] = caps;
    } else await subscribe(person, caps);
  }
  async function subscribe(person, caps) {
    const channel = clients.get(person);
    const { transport } = await channel.request("transport.create", { direction: "recv", rtpCapabilities: caps });
    receiverPorts.set(person, transport.iceCandidates[0].port);
    for (const { owner, producer } of published) {
      if (owner !== person) await channel.request("consumer.create", { transport: transport.id, producer });
    }
  }
  async function receive(person, caps) {
    const sources = published.filter((_, index) => index !== person);
    const page = pages[groupOf(person)];
    const port = await page.evaluate(([id, caps, source, route, extra]) => meetingFixture.listen(id, caps, source, route, extra),
      [person, caps, sources[0], route, sources[1]?.camera]);
    receiverPorts.set(person, port);
  }
  async function join(person) {
    const begin = performance.now();
    const { join } = await capability(person, "meet.session.join", { code: meeting.code });
    assert.equal(join.admission.outcome, "admit"); assert.equal(join.media.state, "ready");
    callId ??= join.call.id; epoch ??= join.call.mediaEpoch;
    assert.equal(join.call.id, callId); assert.equal(join.call.mediaEpoch, epoch);
    assert.ok(join.endpoint && !endpoints.has(join.endpoint)); endpoints.add(join.endpoint);
    const signaling = scheduled ? cluster.addresses[person % 2] : address;
    const channel = openSignaling({ callId, endpointId: join.endpoint, mediaEpoch: epoch, onChanges(event) { channel.mediaEpoch = event.mediaEpoch; }, onClosed() { if (progress.phase === "joining" || progress.phase === "measuring") progress.closedBeforeMeasure++; },
      socket: (route, protocols) => new WebSocket(signaling.replace(/^http/, "ws") + route, { protocols, headers: members[person] }) });
    clients.set(person, channel);
    const { routerRtpCapabilities } = await channel.request("session.open", { grant: join.grant });
    if (control) {
      assert.ok(routerRtpCapabilities);
      if (allocation) await allocate(person, routerRtpCapabilities);
    } else if (person < senders) {
      const page = pages[groupOf(person)];
      senderCapabilities[person] = routerRtpCapabilities;
      published[person] = await page.evaluate(([id, caps, video, route, screen]) => meetingFixture.publish(id, caps, video, route, screen), [person, routerRtpCapabilities, camera, route, mixed && person === 1]);
    } else await receive(person, routerRtpCapabilities);
    entered.push(Math.round(performance.now() - begin));
    progress.join++;
  }
  for (let person = 0; person < senders; person++) await join(person);
  if (allocation) for (let person = 0; person < senders; person++) await subscribe(person, senderCapabilities[person]);
  if (!control && senders > 1) {
    assert.equal(new Set(published.map(track => track.camera)).size, senders, "each presenter published a distinct camera");
    for (let person = 0; person < senders; person++) await receive(person, senderCapabilities[person]);
  }
  for (let i = senders; i < people; i += 4) {
    await Promise.all(Array.from({ length: Math.min(4, people - i) }, (_, offset) => join(i + offset)));
    if (control) {
      if (progress.join % 100 < 4) console.log("Signed sessions", progress.join, Math.round(performance.now() - starting), "ms");
    } else if ((i - senders) % 64 === 0) {
      const publisher = await pages[0].evaluate(() => meetingFixture.publisherSample());
      const firstListener = (await pages[groupOf(senders)].evaluate(id => meetingFixture.sample(id), senders))[0];
      const host = { load: loadavg()[0], availableBytes: freemem(), apiRss: process.memoryUsage().rss,
        ...(process.platform === "linux" && { apiDescriptors: readdirSync("/proc/self/fd").length,
          cpuPressure: readFileSync("/proc/pressure/cpu", "utf8").trim(), memoryPressure: readFileSync("/proc/pressure/memory", "utf8").trim() }) };
      progress.checkpoints.push({ joined: endpoints.size, ms: Math.round(performance.now() - starting), publisher, firstListener, host });
    }
  }
  const joinMs = Math.round(performance.now() - starting);
  const full = await request(people, "meet.session.join", { code: meeting.code });
  assert.equal(full.status, 409);
  assert.match(full.body.message, /meeting is full/i);
  if (control) {
    const { participants } = await capability(0, "rtc.call.get", { call: callId });
    assert.equal(participants.length, people);
    assert.equal(new Set(participants.flatMap(person => person.endpoints.map(endpoint => endpoint.id))).size, people);
    const roster = {};
    const stage = process.env.MEET_ROSTER === "stage";
    if (stage || process.env.MEET_ROSTER === "1") {
      const start = performance.now();
      let bytes = 0;
      for (let first = 0; first < people; first += 4) {
        await Promise.all(Array.from({ length: Math.min(4, people - first) }, async (_, offset) => {
          const snapshot = await capability(first + offset, "rtc.call.get", { call: callId, stage });
          if (stage) assert.ok(snapshot.participants.length <= Math.min(people, 18));
          else assert.equal(snapshot.participants.length, people);
          assert.equal(snapshot.participants.find(person => person.id === snapshot.you.participant)?.user.id, "bench-" + (first + offset));
          bytes += Buffer.byteLength(JSON.stringify(snapshot));
        }));
      }
      Object.assign(roster, { stage, rosterReaders: people, rosterMs: Math.round(performance.now() - start), rosterJsonBytes: bytes });
    }
    const reads = performance.now();
    const interactionsReport = await interactions();
    const interactionsMs = Math.round(performance.now() - reads);
    assert.equal(progress.closedBeforeMeasure, 0);
    assert.equal(clients.size, people);
    const capacity = {};
    if (allocation) {
      const describe = await media.handle("node.describe", {});
      const [room] = media.inspect();
      assert.equal(describe.rooms, 1);
      assert.equal(room.objects.filter(entry => entry.kind === "consumer").length, directConsumers);
      assert.equal(room.objects.filter(entry => entry.kind === "producer").length, 4);
      assert.equal(new Set(receiverPorts.values()).size, workerCount);
      assert.equal(Object.keys(room.leases).length, people);
      Object.assign(capacity, { workerCount, directConsumers, pipes: describe.consumers - directConsumers });
    }
    progress.phase = "ending";
    const ending = performance.now();
    await capability(0, "rtc.call.end", { call: callId });
    entered.sort((a, b) => a - b);
    const report = { profile: selection, ...capacity, ...roster, clustered, people, sessions: clients.size, extraJoinStatus: full.status, joinMs,
      joinP95Ms: Math.ceil(entered[Math.ceil(people * 0.95) - 1]), ...interactionsReport, interactionsMs,
      endMs: Math.round(performance.now() - ending), rssMiB: Math.round(process.memoryUsage().rss / 2 ** 20) };
    progress.phase = "finished";
    t.diagnostic(JSON.stringify(report));
    if (process.env.MEET_REPORT) await writeFile(process.env.MEET_REPORT, JSON.stringify(report) + "\n");
    return;
  }
  const ports = [...new Set([...receiverPorts.values(), ...published.map(track => track.port)])].sort((a, b) => a - b);
  assert.deepEqual(ports, Array.from({ length: workerCount }, (_, index) => firstPort + index), "endpoints used every configured native worker port");
  const describe = await media.handle("node.describe", {});
  assert.equal(describe.rooms, 1);
  if (edge) {
    const receiver = await edge.handle("node.describe", {});
    assert.equal(receiver.rooms, 1);
    assert.deepEqual(receiver.capacity, { workers: 1, consumersPerWorker: 500 });
    describe.consumers += receiver.consumers;
    describe.capacity.workers += receiver.capacity.workers;
  }
  assert.deepEqual(describe.capacity, { workers: workerCount, consumersPerWorker: 500 });
  if (senders === 1) {
    const pipedSources = (workerCount - 1) * (camera ? 2 : 1);
    assert.equal(describe.consumers, directConsumers + pipedSources, "count each listener and any sender-side pipes");
  }
  else assert.ok(describe.consumers >= directConsumers, "listeners subscribe to a microphone and both cameras, and presenters subscribe to each other");
  // Every audience member receives the same microphone, camera and screen. The scheduled pair also relays the other presenter’s microphone.
  const pipes = describe.consumers - directConsumers;
  const load = [...media.inspectLoad(), ...edge?.inspectLoad() ?? []];
  if (comparison) {
    assert.equal(pipes, scheduled ? 4 : topology === "cascade" ? 3 : 0);
    assert.deepEqual(load.map(worker => worker.consumers), scheduled ? [4, directConsumers] : topology === "cascade" ? [4 + pipes, directConsumers - 4] : [directConsumers]);
    for (const [person, port] of receiverPorts) {
      assert.equal(port, firstPort + (scheduled || topology === "cascade" && person >= senders ? 1 : 0));
    }
  }
  const finishRecording = artifacts && await artifacts.begin(app, request, capability, callId, meeting.id,
    path => fetch(new URL(path, address), { headers: members[0] }));
  progress.phase = "measuring";
  const sample = async () => (await Promise.all(pages.map(page => page.evaluate(() => meetingFixture.sample())))).flat();
  const pathsAt = async boundary => (await Promise.all(pages.map(page => page.evaluate(
    ([ip, point]) => meetingFixture.mediaPaths(ip, point), [listenIp, boundary])))).flat();
  const pathKey = (person, direction) => person + "/" + direction;
  const initialPaths = new Map((comparison || controls.length ? await pathsAt("before") : []).map(path => [pathKey(path.person, path.direction), path]));
  if (camera) await Promise.all(pages.map(page => page.evaluate(() => meetingFixture.waitForCameraReports())));
  const before = new Map((await sample()).map(row => [row.person, row]));
  const sampleSources = () => Promise.all(pages.slice(0, senders).map(page => page.evaluate(() => meetingFixture.publisherSample())));
  const sourcesBefore = await sampleSources();
  async function interactions() {
    const file = await app.call("POST", "/workspace-api/files", { kind: "slide", name: "Capacity test", parentId: null }, members[0]);
    assert.equal(file.status, 201);
    const deck = { call: callId, file: file.body.id };
    await capability(0, "meet.present.start", deck);
    const id = "slide.operation.set-active-slide";
    await capability(0, "meet.present.view", { ...deck, operation: { id, params: { unitId: deck.file, subUnitId: "slide-2" } } });
    const durations = [];
    // Bound concurrent HTTP work separately from the number of connected media receivers.
    async function each(action, count = people) {
      for (let first = 0; first < count; first += 4) {
        await Promise.all(Array.from({ length: Math.min(4, count - first) }, (_, offset) => action(first + offset)));
      }
    }
    const posts = Math.min(people, 500);
    await each(async person => {
      const start = performance.now();
      await capability(person, "meet.message.post", { call: callId, text: "Message " + person });
      durations.push(performance.now() - start);
    }, posts);
    const expected = new Set(Array.from({ length: posts }, (_, person) => "Message " + person));
    await each(async person => {
      const { messages } = await capability(person, "meet.message.list", { call: callId });
      assert.equal(messages.length, posts);
      assert.deepEqual(new Set(messages.map(message => message.text)), expected);
      const { presentation } = await capability(person, "meet.present.get", { call: callId });
      assert.equal(presentation.file.id, deck.file);
      assert.equal(presentation.view.operations[id].params.subUnitId, "slide-2");
    });
    await capability(0, "meet.present.stop", { call: callId });
    durations.sort((a, b) => a - b);
    return { posts: durations.length, chatReaders: people, slideReaders: people, postP95Ms: Math.ceil(durations[Math.ceil(0.95 * posts) - 1]) };
  }
  const firstWorkers = workers(), measured = performance.now();
  assert.equal(firstWorkers.length, workerCount);
  const [activity] = await Promise.all([mixed ? interactions() : undefined, pause(nativeSpeech ? 10_000 : 5000)]);
  const after = await sample(), elapsed = performance.now() - measured, endWorkers = workers();
  assert.deepEqual(new Set(endWorkers.map(w => w.pid)), new Set(firstWorkers.map(w => w.pid)), "the same native workers survived the sample");
  const sourcesAfter = await sampleSources();
  // Read ICE after the measured window. A failed receiver must still produce evidence and leave the room.
  const paths = await pathsAt(comparison || controls.length ? "after" : undefined);
  const pathByPerson = new Map(paths.map(path => [pathKey(path.person, path.direction), path]));
  function pathReceipt(person, port, direction) {
    const key = pathKey(person, direction);
    const path = pathByPerson.get(key), opening = initialPaths.get(key);
    return { offeredPortIndex: ports.indexOf(port), selectedPortIndex: ports.indexOf(path?.port),
      ...((comparison || controls.length) && { openingPairState: opening?.pairState, openingConnection: opening?.connection,
        openingMatched: opening?.matchesOffer === true && permittedProtocol(route, opening.protocol) && opening.port === port,
        samePair: path?.samePair }),
      pairState: path?.pairState ?? "unavailable", protocol: path?.protocol ?? "unavailable",
      matchesMediaAddress: path?.matchesAddress ?? false, matchesOffer: path?.matchesOffer ?? false };
  }
  const receipts = after.map(row => {
    const initial = before.get(row.person);
    function receipt(key, wanted) {
      assert.ok(row[key] && row[key].source === wanted, "the decoded tile belongs to its selected presenter");
      const { frames, ...counts } = videoDelta(initial[key], row[key]);
      return { ...counts, framesDecoded: frames, width: row[key].width, height: row[key].height, codec: row[key].codec, playing: row[key].playing };
    }
    const sources = published.filter((_, index) => row.person !== index);
    const video = camera ? receipt("camera", sources[0].camera) : undefined;
    const secondCamera = sources[1] ? receipt("secondCamera", sources[1].camera) : undefined;
    return { person: row.person, browser: hostOf(row.person), page: groupOf(row.person),
      ...pathReceipt(row.person, receiverPorts.get(row.person), "recv"), connectionBefore: initial.connection, connectionAfter: row.connection,
      packets: row.packets - initial.packets, bytes: row.bytes - initial.bytes, twoTones: row.twoTones,
      ...(video && { camera: video }), ...(secondCamera && { secondCamera }) };
  });
  let broadcast;
  if (process.env.MEET_BROADCAST_READS) {
    assert.ok(mixed && !controls.length, "Broadcast requires a local mixed test room");
    broadcast = await (await import("./meet-broadcast.mts")).broadcast(pages[groupOf(2)], sourceBrowser,
      Number(process.env.MEET_BROADCAST_READS), Number(process.env.MEET_BROADCAST_PLAYERS ?? 1));
  }
  const recording = finishRecording && await finishRecording(async (windowMs = 1000) => {
    const start = performance.now();
    const before = new Map((await sample()).map(row => [row.person, row]));
    await pause(windowMs);
    const listeners = (await sample()).map(row => {
      const previous = before.get(row.person);
      const packets = row.packets - previous.packets, bytes = row.bytes - previous.bytes;
      assert.ok(row.connection === "connected" && row.twoTones && packets > 0 && bytes > 0, "every listener receives the two tones during recording and speech processing");
      return { person: row.person, packets, bytes };
    });
    assert.equal(listeners.length, people - 1);
    const end = performance.now();
    return { start, end, ms: Math.round(end - start), listeners };
  });
  if (recording) {
    await expect.poll(async () => (await sample()).filter(receiver => receiver.connection === "connected" &&
      receiver.packets > after.find(row => row.person === receiver.person).packets).length,
    { timeout: 5000, message: "Every receiver continues to receive RTP after the recording operation" }).toBe(after.length);
  }
  let edgeRecovery;
  if (failEdge) {
    // Finish the measured sample before cutting the edge. Verify both API listeners see the same replacement.
    progress.phase = "recovering";
    const lost = performance.now();
    await stopEdge();
    await expect.poll(() => [...clients.values()].every(client => client.mediaEpoch === epoch + 1),
      { timeout: 30_000, intervals: [500] }).toBe(true);
    const [room] = media.inspect();
    assert.equal(room.epoch, epoch + 1);
    assert.equal(room.objects.length, 0);
    const caps = [];
    for (const channel of clients.values()) {
      const { snapshot } = await channel.request("session.sync", {});
      assert.equal(snapshot.mediaEpoch, epoch + 1);
      caps.push(snapshot.routerRtpCapabilities);
    }
    // Negotiate through the browser again so that the receive capabilities come from the actual device.
    const fresh = [];
    for (let id = 0; id < senders; id++) {
      const source = await pages[groupOf(id)].evaluate(([person, router, route]) =>
        meetingFixture.publish(person, router, true, route, person === 1), [id, caps[id], route]);
      assert.equal(source.port, firstPort);
      fresh.push(source);
    }
    for (let id = 0; id < people; id++) {
      const tracks = fresh.filter((_, person) => person !== id);
      const port = await pages[groupOf(id)].evaluate(([person, router, tracks, route]) =>
        meetingFixture.listen(person, router, tracks[0], route, tracks[1]?.camera), [id, caps[id], tracks, route]);
      assert.equal(port, firstPort);
    }
    await expect.poll(async () => (await sample()).filter(row => row.twoTones && row.camera?.playing &&
      row.camera.frames > 0 && (row.person < senders || (row.secondCamera?.playing && row.secondCamera.frames > 0))).length,
    { timeout: 15_000 }).toBe(people);
    assert.equal(media.inspectLoad()[0].consumers, directConsumers);
    edgeRecovery = { epoch: epoch + 1, notified: clients.size, decoding: people, ms: Math.round(performance.now() - lost) };
  }
  progress.phase = "leaving";
  const stopped = performance.now();
  for (let person = people - 1; person >= 0; person--) {
    await capability(person, "rtc.call.leave", { call: callId, endpoint: clients.get(person).endpointId });
    clients.get(person).close();
    progress.leave++;
  }
  if (edge) {
    await expect.poll(() => [...media.inspect(), ...edge.inspect()].flatMap(room => room.objects).length).toBe(0);
    assert.equal([...media.inspectLoad(), ...edge.inspectLoad()].reduce((sum, worker) => sum + worker.consumers, 0), 0);
  }
  progress.phase = "finished";
  const publishers = published.map((tracks, person) => {
    const before = sourcesBefore[person], after = sourcesAfter[person];
    return { before, after, path: { ...pathReceipt(person, tracks.port, "send"), connectionBefore: before.connection, connectionAfter: after.connection } };
  });
  const tiles = receipts.flatMap(row => [row.camera, row.secondCamera].filter(Boolean));
  const profile = mixed ? "Two presenters with microphones, one camera and one synthetic screen, slide navigation and chat, "
    : senders === 2 ? "Two separate camera and microphone publishers see one another and every audience endpoint selects both cameras, "
    : camera ? "One microphone and camera publisher, both tracks selected by every receiver, " : "One two-tone Opus publisher, one selected audio track per receiver, ";
  const receiverCounts = receiverBrowsers.map((_, host) => receipts.filter(receipt => hostOf(receipt.person) === host).length);
  const report = { clustered, people, topology, edgeRecovery, apiCount: cluster?.addresses.length ?? 1, pipes, directConsumers,
    ...(comparison && { originConsumers: load[0].consumers, edgeConsumers: load[1]?.consumers ?? 0 }), ...(broadcast && { broadcast }), extraJoinStatus: full.status, senders, receivers: receipts.length, callEpoch: epoch, left: progress.leave, joinMs, leaveMs: Math.round(performance.now() - stopped),
    publisher: publishers[0], ...(senders > 1 && { publishers }), routeProfile: route, ...(activity && { activity }), ...(recording && { recording }),
    profile: profile + (controls.length ? "private LAN" : "loopback") + (route === "service" ? " service offer (UDP preferred, TCP fallback)" : " UDP"),
    ...(camera && { cameraReceivers: receipts.filter(row => [row.camera, row.secondCamera].filter(Boolean).every(tile => tile.continuous && tile.framesDecoded > 0 && tile.playing)).length,
      cameraTiles: tiles.length, cameraRtpBitsPerSecond: tiles.every(tile => tile.bytes !== null)
        ? Math.round(tiles.reduce((sum, tile) => sum + tile.bytes, 0) * 8000 / elapsed) : null }),
    node: process.version, browser: sourceBrowser.version(),
    receiverBrowsers: receiverBrowsers.map((browser, index) => ({ version: browser.version(), receivers: receiverCounts[index] })),
    hardware: { cpu: cpus()[0].model, cores: availableParallelism(), ramBytes: totalmem() }, workerCount: endWorkers.length, mediaPorts: ports.length,
    consumers: describe.consumers, consumersPerWorker: describe.capacity.consumersPerWorker,
    sampleMs: Math.round(elapsed), rtpBitsPerSecond: Math.round(receipts.reduce((sum, r) => sum + r.bytes, 0) * 8000 / elapsed),
    workerCpuPercent: endWorkers.map(w => Math.round(100_000 * (w.seconds - firstWorkers.find(p => p.pid === w.pid).seconds) / elapsed)), workerRssKiB: endWorkers.map(w => w.rssKiB),
    joined: entered.length, p95JoinMs: [...entered].sort((a, b) => a - b)[Math.ceil(people * 0.95) - 1], maxJoinMs: Math.max(...entered), receiversWithTones: receipts.filter(r => r.twoTones).length, receipts };
  if (process.env.MEET_REPORT) await writeFile(process.env.MEET_REPORT, JSON.stringify(report, null, 2) + "\n");
  const { receipts: _, ...summary } = report;
  t.diagnostic(JSON.stringify(summary));
  assert.deepEqual(receiverCounts, layout.counts, "every receiver browser must deliver the full assigned audience");
  assert.equal(progress.closedBeforeMeasure, 0, "every admitted person stays connected throughout the sample");
  if (comparison || controls.length) {
    assert.equal(pathByPerson.size, receipts.length + senders);
    assert.ok([...publishers.map(row => row.path), ...receipts].every(row => row.openingPairState === "succeeded" && row.openingConnection === "connected" && row.openingMatched && row.samePair
      && row.connectionBefore === "connected" && row.connectionAfter === "connected" && row.pairState === "succeeded" && permittedProtocol(route, row.protocol)
      && row.matchesMediaAddress && row.matchesOffer && row.offeredPortIndex >= 0 && row.selectedPortIndex === row.offeredPortIndex),
      "Every endpoint must keep its connected candidate pair on the actual service offer, assigned native worker port and selected network profile");
  }
  for (const { before, after } of publishers) {
    assert.ok(after.bytes > before.bytes && after.packets > before.packets, "each publishing browser sent new RTP during the final window");
    if (camera) {
      const source = videoDelta(before.camera, after.camera);
      assert.ok(after.camera.trackState === "live" && source.continuous && (source.frames ?? 0) > 0 && (source.packets ?? 0) > 0 && (source.bytes ?? 0) > 0,
        "each camera captured, encoded and sent fresh video during the same window");
    }
  }
  if (camera) {
    assert.equal(tiles.length, senders * (people - 1));
    assert.ok(tiles.every(tile => tile.continuous && tile.framesDecoded > 0 && tile.sampleMs > 0 && tile.packets > 0 && tile.bytes > 0 && tile.width > 0 && tile.height > 0 && tile.playing),
      "every selected tile received, played and decoded fresh video in the common window");
  }
  assert.equal(receipts.length, senders === 1 ? people - 1 : people);
  assert.ok(receipts.every(row => row.packets > 0 && row.bytes > 0 && row.twoTones), "each person decoded both source frequencies and received fresh RTP during the same final window");
});
