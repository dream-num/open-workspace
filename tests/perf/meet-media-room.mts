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
import { chromium } from "@playwright/test";
import { build } from "vite";
import { accountsServer } from "../../apps/api/src/testing.ts";
import { permittedProtocol } from "./meet-network-path.ts";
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

test("distinct signed-in people join one Meet room and receive the same patterned media across native workers", { timeout: 25 * 60_000 }, async t => {
  const people = Number(process.env.MEET_PEOPLE ?? "8"), workersCount = 2;
  assert.ok(Number.isInteger(people) && people >= 4 && people <= 500);
  const selection = process.env.MEET_MEDIA_PROFILE ?? "audio";
  assert.ok(["audio", "camera"].includes(selection), "Select the audio or camera capacity profile");
  const camera = selection === "camera";
  const route = process.env.MEET_RECEIVER_ROUTE ?? "strict-udp";
  assert.ok(["strict-udp", "service", "udp-only"].includes(route), "Select a supported native network profile");
  // Remote browsers run on dedicated hosts. Their control channels are authenticated tunnels terminating on loopback.
  const controls = (process.env.MEET_RECEIVER_PORTS || "").split(",").filter(Boolean).map(Number);
  const listenIp = process.env.MEET_MEDIA_LAN_IP || "127.0.0.1";
  if (controls.length) {
    assert.ok(controls.length <= people - 1 && controls.length <= 16 && new Set(controls).size === controls.length);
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
  await writeFile(microphone, microphoneWav());
  t.after(async () => {
    for (const client of clients.values()) client.close();
    try {
      await Promise.allSettled(pages.map(page => page.close()));
      await Promise.all([...receiverBrowsers.map(browser => browser.close()), sourceBrowser?.close()]);
    }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  const secret = randomBytes(32).toString("hex");
  const media = createMediaService({ engine: await createMediasoupEngine({ workers: workersCount, listenIp, ports: 44000 + Math.floor(Math.random() * 2000) }),
    nodeId: "capacity", singleRouterReceivers: Math.min(16, people - 2) });
  const service = serveMedia({ service: media, secret });
  const mediaPort = await service.listen(0, "127.0.0.1");
  t.after(() => service.close());
  const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "organization,authorization,rtc,meet",
    WORKSPACE_RTC_MEETING_PARTICIPANTS: String(people), WORKSPACE_RTC_MEDIA_SECRET: secret, WORKSPACE_RTC_GRANT_KEY: randomBytes(32).toString("hex"), WORKSPACE_RTC_MEDIA_URL: `http://127.0.0.1:${mediaPort}` });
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
  sourceBrowser = await chromium.launch({ channel: "chrome", args: [...flags, "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--use-file-for-fake-audio-capture=" + microphone] });
  if (controls.length) {
    for (const port of controls) receiverBrowsers.push(await chromium.connectOverCDP("http://127.0.0.1:" + port));
  } else receiverBrowsers.push(await chromium.launch({ channel: "chrome", args: flags }));
  const endpoints = new Set(), entered = [];
  const hosts = receiverBrowsers.length;
  // Round-robin listeners across hosts, retaining at most 32 independent receivers on any page.
  const hostOf = person => (person - 1) % hosts;
  const groupOf = person => person === 0 ? 0 : 1 + hostOf(person) + hosts * Math.floor((person - 1) / (32 * hosts));
  const lastGroup = Math.max(...Array.from({ length: people }, (_, person) => groupOf(person)));
  for (let i = 0; i <= lastGroup; i++) {
    const page = await (i === 0 ? sourceBrowser : receiverBrowsers[(i - 1) % hosts]).newPage();
    const group = i;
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
  let callId, epoch, producer;
  async function join(person) {
    const begin = performance.now();
    const { join } = await capability(person, "meet.session.join", { code: meeting.code });
    assert.equal(join.admission.outcome, "admit"); assert.equal(join.media.state, "ready");
    callId ??= join.call.id; epoch ??= join.call.mediaEpoch;
    assert.equal(join.call.id, callId); assert.equal(join.call.mediaEpoch, epoch);
    assert.ok(join.endpoint && !endpoints.has(join.endpoint)); endpoints.add(join.endpoint);
    const channel = openSignaling({ callId, endpointId: join.endpoint, mediaEpoch: epoch, onChanges() {}, onClosed() { if (progress.phase === "joining" || progress.phase === "measuring") progress.closedBeforeMeasure++; },
      socket: (route, protocol) => new WebSocket(address.replace(/^http/, "ws") + route, { protocols: [protocol], headers: members[person] }) });
    clients.set(person, channel);
    const { routerRtpCapabilities } = await channel.request("session.open", { grant: join.grant });
    const page = pages[groupOf(person)];
    if (person === 0) producer = await page.evaluate(([caps, video, route]) => meetingFixture.publish(caps, video, route), [routerRtpCapabilities, camera, route]);
    else receiverPorts.set(person, await page.evaluate(([id, caps, track, route]) => meetingFixture.listen(id, caps, track, route), [person, routerRtpCapabilities, producer, route]));
    entered.push(Math.round(performance.now() - begin));
    progress.join++;
  }
  await join(0);
  for (let i = 1; i < people; i += 4) {
    await Promise.all(Array.from({ length: Math.min(4, people - i) }, (_, offset) => join(i + offset)));
    if ((i - 1) % 64 === 0) {
      const publisher = await pages[0].evaluate(() => meetingFixture.publisherSample());
      const firstListener = (await pages[1].evaluate(() => meetingFixture.sample(1)))[0];
      const host = { load: loadavg()[0], availableBytes: freemem(), apiRss: process.memoryUsage().rss,
        ...(process.platform === "linux" && { apiDescriptors: readdirSync("/proc/self/fd").length,
          cpuPressure: readFileSync("/proc/pressure/cpu", "utf8").trim(), memoryPressure: readFileSync("/proc/pressure/memory", "utf8").trim() }) };
      progress.checkpoints.push({ joined: endpoints.size, ms: Math.round(performance.now() - starting), publisher, firstListener, host });
    }
  }
  const ports = [...new Set(receiverPorts.values())].sort((a, b) => a - b);
  assert.equal(ports.length, 2, "real ICE candidates came from both native workers");
  const joinMs = Math.round(performance.now() - starting), describe = await media.handle("node.describe", {});
  assert.equal(describe.rooms, 1); assert.equal(describe.consumers, people * (camera ? 2 : 1), "each source has one consumer per listener and one sender-side pipe");
  const full = await request(people, "meet.session.join", { code: meeting.code });
  assert.equal(full.status, 409);
  assert.match(full.body.message, /meeting is full/i);
  progress.phase = "measuring";
  const sample = async () => (await Promise.all(pages.map(page => page.evaluate(() => meetingFixture.sample())))).flat();
  const pathsAt = async boundary => (await Promise.all(pages.map(page => page.evaluate(
    ([ip, point]) => meetingFixture.mediaPaths(ip, point), [listenIp, boundary])))).flat();
  const initialPaths = new Map((controls.length ? await pathsAt("before") : []).map(path => [path.person, path]));
  if (camera) await Promise.all(pages.map(page => page.evaluate(() => meetingFixture.waitForCameraReports())));
  const before = new Map((await sample()).map(row => [row.person, row]));
  const sourceBefore = await pages[0].evaluate(() => meetingFixture.publisherSample());
  const firstWorkers = workers(), measured = performance.now();
  assert.equal(firstWorkers.length, workersCount);
  await pause(5000);
  const after = await sample(), elapsed = performance.now() - measured, endWorkers = workers();
  const sourceAfter = await pages[0].evaluate(() => meetingFixture.publisherSample());
  // Read ICE after the measured window. A failed receiver must still produce evidence and leave the room.
  const paths = await pathsAt(controls.length ? "after" : undefined);
  const pathByPerson = new Map(paths.map(path => [path.person, path]));
  function pathReceipt(person, port) {
    const path = pathByPerson.get(person), opening = initialPaths.get(person);
    return { offeredPortIndex: ports.indexOf(port), selectedPortIndex: ports.indexOf(path?.port),
      ...(controls.length && { openingPairState: opening?.pairState, openingConnection: opening?.connection,
        openingMatched: opening?.matchesOffer === true && permittedProtocol(route, opening.protocol) && opening.port === port,
        samePair: path?.samePair }),
      pairState: path?.pairState ?? "unavailable", protocol: path?.protocol ?? "unavailable",
      matchesMediaAddress: path?.matchesAddress ?? false, matchesOffer: path?.matchesOffer ?? false };
  }
  const receipts = after.map(row => {
    const initial = before.get(row.person);
    let video;
    if (camera) {
      const { frames, ...counts } = videoDelta(initial.camera, row.camera);
      video = { ...counts, framesDecoded: frames, width: row.camera.width, height: row.camera.height, codec: row.camera.codec, playing: row.camera.playing };
    }
    return { person: row.person, browser: hostOf(row.person), page: groupOf(row.person),
      ...pathReceipt(row.person, receiverPorts.get(row.person)), connectionBefore: initial.connection, connectionAfter: row.connection,
      packets: row.packets - initial.packets, bytes: row.bytes - initial.bytes, twoTones: row.twoTones,
      ...(video && { camera: video }) };
  });
  progress.phase = "leaving";
  const stopped = performance.now();
  for (let person = people - 1; person >= 0; person--) {
    await capability(person, "rtc.call.leave", { call: callId, endpoint: clients.get(person).endpointId });
    clients.get(person).close();
    progress.leave++;
  }
  progress.phase = "finished";
  const publisherPath = { ...pathReceipt(0, producer.port), connectionBefore: sourceBefore.connection, connectionAfter: sourceAfter.connection };
  const report = { people, extraJoinStatus: full.status, senders: 1, receivers: receipts.length, callEpoch: epoch, left: progress.leave, joinMs, leaveMs: Math.round(performance.now() - stopped),
    publisher: { before: sourceBefore, after: sourceAfter, path: publisherPath }, routeProfile: route,
    profile: (camera ? "One microphone and camera publisher, both tracks selected by every receiver, " : "One two-tone Opus publisher, one selected audio track per receiver, ")
      + (controls.length ? "private LAN" : "loopback") + (route === "service" ? " service offer (UDP preferred, TCP fallback)" : " UDP"),
    ...(camera && { cameraReceivers: receipts.filter(row => row.camera.continuous && row.camera.framesDecoded > 0 && row.camera.playing).length,
      cameraRtpBitsPerSecond: receipts.every(row => row.camera.bytes !== null)
        ? Math.round(receipts.reduce((sum, row) => sum + row.camera.bytes, 0) * 8000 / elapsed) : null }),
    node: process.version, browser: sourceBrowser.version(),
    receiverBrowsers: receiverBrowsers.map((browser, index) => ({ version: browser.version(), receivers: receipts.filter(r => hostOf(r.person) === index).length })),
    hardware: { cpu: cpus()[0].model, cores: availableParallelism(), ramBytes: totalmem() }, workerCount: endWorkers.length, mediaPorts: ports.length,
    sampleMs: Math.round(elapsed), rtpBitsPerSecond: Math.round(receipts.reduce((sum, r) => sum + r.bytes, 0) * 8000 / elapsed),
    workerCpuPercent: endWorkers.map(w => Math.round(100_000 * (w.seconds - firstWorkers.find(p => p.pid === w.pid).seconds) / elapsed)), workerRssKiB: endWorkers.map(w => w.rssKiB),
    joined: entered.length, maxJoinMs: Math.max(...entered), receiversWithTones: receipts.filter(r => r.twoTones).length, receipts };
  if (process.env.MEET_REPORT) await writeFile(process.env.MEET_REPORT, JSON.stringify(report, null, 2) + "\n");
  const { receipts: _, ...summary } = report;
  t.diagnostic(JSON.stringify(summary));
  assert.equal(progress.closedBeforeMeasure, 0, "every admitted person stays connected throughout the sample");
  if (controls.length) {
    assert.equal(pathByPerson.size, people);
    assert.ok([publisherPath, ...receipts].every(row => row.openingPairState === "succeeded" && row.openingConnection === "connected" && row.openingMatched && row.samePair
      && row.connectionBefore === "connected" && row.connectionAfter === "connected" && row.pairState === "succeeded" && permittedProtocol(route, row.protocol)
      && row.matchesMediaAddress && row.matchesOffer && row.offeredPortIndex >= 0 && row.selectedPortIndex === row.offeredPortIndex),
      "Every endpoint must keep its connected candidate pair on the actual service offer, assigned native worker port and selected network profile");
  }
  assert.ok(sourceAfter.bytes > sourceBefore.bytes && sourceAfter.packets > sourceBefore.packets, "the publishing browser sent new RTP during the final window");
  if (camera) {
    const source = videoDelta(sourceBefore.camera, sourceAfter.camera);
    assert.ok(sourceAfter.camera.trackState === "live" && source.continuous && (source.frames ?? 0) > 0
      && (source.packets ?? 0) > 0 && (source.bytes ?? 0) > 0,
      "the camera captured, encoded and sent fresh video during the same window");
    assert.ok(receipts.every(row => row.camera.continuous && row.camera.framesDecoded > 0 && row.camera.sampleMs > 0 && row.camera.packets > 0 && row.camera.bytes > 0
      && row.camera.width > 0 && row.camera.height > 0 && row.camera.playing),
      "every receiver must play a native camera tile and receive and decode fresh video in the common window");
  }
  assert.equal(receipts.length, people - 1);
  assert.ok(receipts.every(row => row.packets > 0 && row.bytes > 0 && row.twoTones), "each person decoded both source frequencies and received fresh RTP during the same final window");
});
