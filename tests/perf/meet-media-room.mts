// Opt-in BP3 capacity proof. Every browser receiver uses a separate authenticated Workspace signaling connection.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, readlinkSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { join as pathJoin } from "node:path";
import { availableParallelism, cpus, freemem, loadavg, networkInterfaces, tmpdir, totalmem } from "node:os";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { chromium, expect } from "@playwright/test";
import { build } from "vite";
import { accountsServer } from "../../apps/api/src/testing.ts";
import { permittedProtocol } from "./meet-network-path.ts";
import { receiverLayout, roomCapacity } from "./meet-room-capacity.ts";
import { videoDelta } from "./meet-video-sample.ts";
import { openSignaling } from "../../modules/meet/client/call/signaling.ts";
import { createMediasoupEngine } from "../../services/media/mediasoup.ts";
import { createMediaService } from "../../services/media/registry.ts";
import { serveMedia } from "../../services/media/server.ts";

function workers() {
  const ticks = process.platform === "linux" ? Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" })) : 0;
  return execFileSync("ps", ["-Ao", "pid=,ppid=,time=,rss=,comm="], { encoding: "utf8" }).split("\n").flatMap(line => {
    const row = /^\s*(\d+)\s+(\d+)\s+([\d:.\-]+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!row || Number(row[2]) !== process.pid) return [];
    // Linux truncates ps comm to 15 bytes. Read the executable of this process’s children.
    let executable = row[5];
    if (process.platform === "linux") {
      try { executable = readlinkSync(`/proc/${row[1]}/exe`); } catch { return []; }
    }
    if (!executable.endsWith("mediasoup-worker")) return [];
    let seconds = row[3].split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
    if (ticks) {
      const stat = readFileSync(`/proc/${row[1]}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      seconds = (Number(fields[11]) + Number(fields[12])) / ticks;
    }
    return [{ pid: Number(row[1]), seconds, rssKiB: Number(row[4]) }];
  });
}

/** A one-second mono 16-bit PCM microphone fixture, looped by Chrome on the native capture thread. */
function microphoneWav() {
  const rate = 48000, dataBytes = rate * 2;
  const file = Buffer.alloc(44 + dataBytes);
  file.write("RIFF", 0); file.writeUInt32LE(file.length - 8, 4); file.write("WAVEfmt ", 8);
  file.writeUInt32LE(16, 16); file.writeUInt16LE(1, 20); file.writeUInt16LE(1, 22); file.writeUInt32LE(rate, 24);
  file.writeUInt32LE(dataBytes, 28); file.writeUInt16LE(2, 32); file.writeUInt16LE(16, 34); file.write("data", 36); file.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < rate; i++) {
    const phase = 2 * Math.PI * i / rate;
    file.writeInt16LE(Math.round(5000 * (Math.sin(440 * phase) + Math.sin(990 * phase))), 44 + i * 2);
  }
  return file;
}

test("distinct signed-in people join one Meet room and receive the same patterned media across native workers", { timeout: process.env.MEET_RECORDS ? 3 * 60_000 : 25 * 60_000 }, async t => {
  const people = Number(process.env.MEET_PEOPLE ?? "8");
  const records = process.env.MEET_RECORDS;
  assert.ok(Number.isInteger(people) && (people >= 4 || (records && people === 2)) && people <= 500);
  const selection = process.env.MEET_MEDIA_PROFILE ?? "audio";
  assert.ok(["audio", "camera", "two-cameras"].includes(selection), "Select an audio, camera or two-camera capacity profile");
  if (records) {
    assert.ok(["configured", "absent"].includes(records), "Select configured or absent recording");
    assert.ok([2, 4, 8, 16].includes(people) && selection === "audio", "The recording qualification uses 2, 4, 8 or 16 people and one microphone");
  }
  const nativeSpeech = process.env.MEET_SPEECH_MODEL_DIRECTORY;
  if (nativeSpeech) assert.ok(records === "configured" && people === 4, "Native CPU speech uses one four-person configured profile");
  const camera = selection !== "audio";
  const senders = selection === "two-cameras" ? 2 : 1;
  const { workerCount, singleRouterReceivers, directConsumers } = roomCapacity(people, selection);
  const route = process.env.MEET_RECEIVER_ROUTE ?? "strict-udp";
  assert.ok(["strict-udp", "service", "udp-only"].includes(route), "Select a supported native network profile");
  // Remote browsers run on dedicated hosts. Their control channels are authenticated tunnels terminating on loopback.
  const controls = (process.env.MEET_RECEIVER_PORTS || "").split(",").filter(Boolean).map(Number);
  const listenIp = process.env.MEET_MEDIA_LAN_IP || "127.0.0.1";
  const explicitCounts = process.env.MEET_RECEIVER_COUNTS;
  assert.ok(explicitCounts === undefined || controls.length, "Explicit counts require ordered receiver control ports");
  const layout = receiverLayout(people, senders, controls.length || 1, explicitCounts);
  if (controls.length) {
    assert.ok(controls.length <= people - senders && controls.length <= 16 && new Set(controls).size === controls.length);
    assert.ok(controls.every(port => Number.isInteger(port) && port >= 1024 && port <= 65535), "Use distinct loopback control ports");
    assert.ok(isIPv4(listenIp) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/.test(listenIp), "Distributed media needs a private IPv4 interface");
    assert.ok(Object.values(networkInterfaces()).flat().some(link => link?.address === listenIp && !link.internal), "The director must own the private media address");
  } else assert.equal(listenIp, "127.0.0.1", "The default profile uses loopback");
  const progress = { requested: people, phase: "starting", join: 0, leave: 0, closedBeforeMeasure: 0, checkpoints: [] };
  if (process.env.MEET_REPORT) t.after(() => writeFile(process.env.MEET_REPORT + ".progress.json", JSON.stringify(progress) + "\n"));
  const clients = new Map();
  let sourceBrowser;
  const receiverBrowsers = [], pages = [];
  const directory = await mkdtemp(pathJoin(tmpdir(), "meet-pattern-"));
  const microphone = pathJoin(directory, "microphone.wav");
  if (nativeSpeech) (await import("./meet-room-speech.mts")).synthesizeMicrophone(microphone);
  else await writeFile(microphone, microphoneWav());
  t.after(async () => {
    for (const client of clients.values()) client.close();
    try {
      await Promise.allSettled(pages.map(page => page.close()));
      await Promise.all([...receiverBrowsers.map(browser => browser.close()), sourceBrowser?.close()]);
    }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  const secret = randomBytes(32).toString("hex");
  const firstPort = 44000 + Math.floor(Math.random() * 2000);
  const media = createMediaService({ engine: await createMediasoupEngine({ workers: workerCount, listenIp, ports: firstPort }),
    nodeId: "capacity", singleRouterReceivers });
  const service = serveMedia({ service: media, secret });
  const mediaPort = await service.listen(0, "127.0.0.1");
  t.after(() => service.close());
  const artifacts = records ? await (await import("./meet-room-recording.mts")).recordingProfile(t, records, people) : undefined;
  const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "organization,authorization,rtc,meet",
    WORKSPACE_RTC_MEETING_PARTICIPANTS: String(people), WORKSPACE_RTC_MEDIA_SECRET: secret, WORKSPACE_RTC_GRANT_KEY: randomBytes(32).toString("hex"), WORKSPACE_RTC_MEDIA_URL: `http://127.0.0.1:${mediaPort}`,
    ...artifacts?.settings }).finally(() => artifacts?.releaseDatabaseAfterServer());
  const address = await app.server.app.listen({ host: "127.0.0.1", port: 0 });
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
  const compiled = await build({ configFile: false, logLevel: "error", build: { write: false, lib: { entry: "tests/perf/meet-room-device.ts", name: "meetingFixture", formats: ["iife"] } } });
  const script = compiled[0].output.find(item => item.type === "chunk").code;
  const flags = ["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"];
  const chrome = { channel: "chrome", executablePath: process.env.MEET_CHROME };
  sourceBrowser = await chromium.launch({ ...chrome, args: [...flags, "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--use-file-for-fake-audio-capture=" + microphone] });
  if (controls.length) {
    for (const port of controls) receiverBrowsers.push(await chromium.connectOverCDP("http://127.0.0.1:" + port));
  } else receiverBrowsers.push(await chromium.launch({ ...chrome, args: flags }));
  const endpoints = new Set(), entered = [];
  const groupOf = person => layout.pageByPerson[person];
  const hostOf = person => layout.browserByPage[groupOf(person)];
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
  const receiverPorts = new Map(), starting = performance.now();
  progress.phase = "joining";
  let callId, epoch;
  const published = [], senderCapabilities = [];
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
    const channel = openSignaling({ callId, endpointId: join.endpoint, mediaEpoch: epoch, onChanges() {}, onClosed() { if (progress.phase === "joining" || progress.phase === "measuring") progress.closedBeforeMeasure++; },
      socket: (route, protocols) => new WebSocket(address.replace(/^http/, "ws") + route, { protocols, headers: members[person] }) });
    clients.set(person, channel);
    const { routerRtpCapabilities } = await channel.request("session.open", { grant: join.grant });
    const page = pages[groupOf(person)];
    if (person < senders) {
      senderCapabilities[person] = routerRtpCapabilities;
      published[person] = await page.evaluate(([id, caps, video, route]) => meetingFixture.publish(id, caps, video, route), [person, routerRtpCapabilities, camera, route]);
    } else await receive(person, routerRtpCapabilities);
    entered.push(Math.round(performance.now() - begin));
    progress.join++;
  }
  for (let person = 0; person < senders; person++) await join(person);
  if (senders > 1) {
    assert.equal(new Set(published.map(track => track.camera)).size, senders, "each presenter published a distinct camera");
    for (let person = 0; person < senders; person++) await receive(person, senderCapabilities[person]);
  }
  for (let i = senders; i < people; i += 4) {
    await Promise.all(Array.from({ length: Math.min(4, people - i) }, (_, offset) => join(i + offset)));
    if ((i - senders) % 64 === 0) {
      const publisher = await pages[0].evaluate(() => meetingFixture.publisherSample());
      const firstListener = (await pages[groupOf(senders)].evaluate(id => meetingFixture.sample(id), senders))[0];
      const host = { load: loadavg()[0], availableBytes: freemem(), apiRss: process.memoryUsage().rss,
        ...(process.platform === "linux" && { apiDescriptors: readdirSync("/proc/self/fd").length,
          cpuPressure: readFileSync("/proc/pressure/cpu", "utf8").trim(), memoryPressure: readFileSync("/proc/pressure/memory", "utf8").trim() }) };
      progress.checkpoints.push({ joined: endpoints.size, ms: Math.round(performance.now() - starting), publisher, firstListener, host });
    }
  }
  const ports = [...new Set(receiverPorts.values())].sort((a, b) => a - b);
  assert.deepEqual(ports, Array.from({ length: workerCount }, (_, index) => firstPort + index), "receivers used every configured native worker port");
  const joinMs = Math.round(performance.now() - starting), describe = await media.handle("node.describe", {});
  assert.equal(describe.rooms, 1);
  assert.deepEqual(describe.capacity, { workers: workerCount, consumersPerWorker: 500 });
  if (senders === 1) {
    const pipedSources = workerCount > 1 ? (camera ? 2 : 1) : 0;
    assert.equal(describe.consumers, directConsumers + pipedSources, "count each listener and any sender-side pipes");
  }
  else assert.ok(describe.consumers >= directConsumers, "listeners subscribe to a microphone and both cameras, and presenters subscribe to each other");
  const full = await request(people, "meet.session.join", { code: meeting.code });
  assert.equal(full.status, 409);
  assert.match(full.body.message, /meeting is full/i);
  const finishRecording = artifacts && await artifacts.begin(app, request, capability, callId, meeting.id,
    path => fetch(new URL(path, address), { headers: members[0] }));
  progress.phase = "measuring";
  const sample = async () => (await Promise.all(pages.map(page => page.evaluate(() => meetingFixture.sample())))).flat();
  const pathsAt = async boundary => (await Promise.all(pages.map(page => page.evaluate(
    ([ip, point]) => meetingFixture.mediaPaths(ip, point), [listenIp, boundary])))).flat();
  const pathKey = (person, direction) => person + "/" + direction;
  const initialPaths = new Map((controls.length ? await pathsAt("before") : []).map(path => [pathKey(path.person, path.direction), path]));
  if (camera) await Promise.all(pages.map(page => page.evaluate(() => meetingFixture.waitForCameraReports())));
  const before = new Map((await sample()).map(row => [row.person, row]));
  const sampleSources = () => Promise.all(pages.slice(0, senders).map(page => page.evaluate(() => meetingFixture.publisherSample())));
  const sourcesBefore = await sampleSources();
  const firstWorkers = workers(), measured = performance.now();
  assert.equal(firstWorkers.length, workerCount);
  await pause(nativeSpeech ? 10_000 : 5000);
  const after = await sample(), elapsed = performance.now() - measured, endWorkers = workers();
  assert.deepEqual(new Set(endWorkers.map(w => w.pid)), new Set(firstWorkers.map(w => w.pid)), "the same native workers survived the sample");
  const sourcesAfter = await sampleSources();
  // Read ICE after the measured window. A failed receiver must still produce evidence and leave the room.
  const paths = await pathsAt(controls.length ? "after" : undefined);
  const pathByPerson = new Map(paths.map(path => [pathKey(path.person, path.direction), path]));
  function pathReceipt(person, port, direction) {
    const key = pathKey(person, direction);
    const path = pathByPerson.get(key), opening = initialPaths.get(key);
    return { offeredPortIndex: ports.indexOf(port), selectedPortIndex: ports.indexOf(path?.port),
      ...(controls.length && { openingPairState: opening?.pairState, openingConnection: opening?.connection,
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
  progress.phase = "leaving";
  const stopped = performance.now();
  for (let person = people - 1; person >= 0; person--) {
    await capability(person, "rtc.call.leave", { call: callId, endpoint: clients.get(person).endpointId });
    clients.get(person).close();
    progress.leave++;
  }
  progress.phase = "finished";
  const publishers = published.map((tracks, person) => {
    const before = sourcesBefore[person], after = sourcesAfter[person];
    return { before, after, path: { ...pathReceipt(person, tracks.port, "send"), connectionBefore: before.connection, connectionAfter: after.connection } };
  });
  const tiles = receipts.flatMap(row => [row.camera, row.secondCamera].filter(Boolean));
  const profile = senders === 2 ? "Two separate camera and microphone publishers see one another and every audience endpoint selects both cameras, "
    : camera ? "One microphone and camera publisher, both tracks selected by every receiver, " : "One two-tone Opus publisher, one selected audio track per receiver, ";
  const receiverCounts = receiverBrowsers.map((_, host) => receipts.filter(receipt => hostOf(receipt.person) === host).length);
  const report = { people, extraJoinStatus: full.status, senders, receivers: receipts.length, callEpoch: epoch, left: progress.leave, joinMs, leaveMs: Math.round(performance.now() - stopped),
    publisher: publishers[0], ...(senders > 1 && { publishers }), routeProfile: route, ...(recording && { recording }),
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
    joined: entered.length, maxJoinMs: Math.max(...entered), receiversWithTones: receipts.filter(r => r.twoTones).length, receipts };
  if (process.env.MEET_REPORT) await writeFile(process.env.MEET_REPORT, JSON.stringify(report, null, 2) + "\n");
  const { receipts: _, ...summary } = report;
  t.diagnostic(JSON.stringify(summary));
  assert.deepEqual(receiverCounts, layout.counts, "every receiver browser must deliver the full assigned audience");
  assert.equal(progress.closedBeforeMeasure, 0, "every admitted person stays connected throughout the sample");
  if (controls.length) {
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
