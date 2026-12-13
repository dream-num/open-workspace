// Synthetic inputs only. A local admission cookie protects the rehearsal feed, which never leaves loopback.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { expect, type Browser, type Page } from "@playwright/test";
import { createLiveEdge } from "../../services/recorder/live-edge.ts";
import { createLiveWindow } from "../../services/recorder/live-window.ts";

declare const meetingFixture: Pick<typeof import("./meet-room-device.ts"), "startProgram" | "stopProgram">;

export async function broadcast(program: Page, browser: Browser, requests: number, players = 1) {
  assert.ok(Number.isInteger(requests) && requests >= 1 && requests <= 100000);
  assert.ok(Number.isInteger(players) && players >= 1 && players <= 8);
  const token = randomBytes(32).toString("hex");
  let upstream = "", originReads = 0, originBytes = 0, served = 0, servedBytes = 0;
  const edge = createLiveEdge(async name => {
    const response = await fetch(upstream + "/" + name, { headers: { authorization: "Bearer " + token } });
    if (response.status === 404) return;
    if (!response.ok) throw new Error("Program origin unavailable");
    return Buffer.from(await response.arrayBuffer());
  });
  const live = createLiveWindow(edge.update);
  const source = createServer((request, response) => {
    if (request.headers.authorization !== "Bearer " + token) { response.writeHead(403).end(); return; }
    const bytes = live.read(request.url?.slice(1) ?? "");
    if (!bytes) { response.writeHead(404).end(); return; }
    originReads++;
    originBytes += bytes.length;
    response.writeHead(200, { "cache-control": "private, no-store" }).end(bytes);
  });
  const cookie = "viewer=" + randomBytes(32).toString("hex");
  const server = createServer(async (request, response) => {
    response.setHeader("cache-control", "private, no-store");
    if (request.headers.cookie !== cookie) { response.writeHead(403).end(); return; }
    if (request.url === "/") { response.writeHead(200, { "content-type": "text/html" }).end("<video muted playsinline></video>"); return; }
    const path = request.url?.slice(1) ?? "";
    const bytes = await edge.read(path).catch(error => { failure = error; return undefined; });
    if (!bytes) { response.writeHead(404).end(); return; }
    served++;
    servedBytes += bytes.length;
    response.writeHead(200, { "content-type": path.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp4" }).end(bytes);
  });
  const viewers: Page[] = [];
  let failure: unknown;
  try {
    source.listen(0, "127.0.0.1");
    await once(source, "listening");
    const bound = source.address();
    assert.ok(bound && typeof bound !== "string");
    upstream = "http://127.0.0.1:" + bound.port;
    assert.equal((await fetch(upstream + "/index.m3u8")).status, 403);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = "http://127.0.0.1:" + address.port;
    assert.equal((await fetch(origin + "/index.m3u8")).status, 403);
    for (let i = 0; i < players; i++) {
      const viewer = await browser.newPage();
      viewers.push(viewer);
      await viewer.context().addCookies([{ name: "viewer", value: cookie.slice(7), url: origin, httpOnly: true, sameSite: "Strict" }]);
      await viewer.goto(origin);
    }
    await program.exposeFunction("appendProgram", (base64: string) => {
      try { live.append(Buffer.from(base64, "base64")); } catch (error) { failure = error; }
    });
    const mime = "video/mp4;codecs=avc1.42E01F,mp4a.40.2";
    await program.evaluate(type => meetingFixture.startProgram(type), mime);
    await expect.poll(() => {
      if (failure) throw failure;
      return live.read("index.m3u8")?.toString().match(/\.m4s/g)?.length ?? 0;
    }, { timeout: 20000 }).toBeGreaterThanOrEqual(4);
    const playbacks = await Promise.all(viewers.map(viewer => viewer.evaluate(async type => {
      const video = document.querySelector("video")!;
      const media = new MediaSource();
      const opened = new Promise(resolve => media.onsourceopen = resolve);
      video.src = URL.createObjectURL(media);
      await opened;
      const buffer = media.addSourceBuffer(type);
      const manifest = await (await fetch("/index.m3u8")).text();
      const segments = manifest.split("\n").filter(line => line.endsWith(".m4s")).slice(-4);
      const started = performance.now();
      const audio = new AudioContext();
      await audio.resume();
      const levels = audio.createAnalyser();
      audio.createMediaElementSource(video).connect(levels);
      video.muted = false;
      for (const item of ["init.mp4", ...segments]) {
        const response = await fetch("/" + item);
        if (!response.ok) throw new Error("Missing broadcast fragment");
        const bytes = await response.arrayBuffer();
        const appended = new Promise<void>((resolve, reject) => {
          buffer.onupdateend = () => resolve();
          buffer.onerror = () => reject(new Error("Cannot decode broadcast fragment"));
        });
        buffer.appendBuffer(bytes);
        await appended;
      }
      video.currentTime = video.buffered.start(0);
      await video.play();
      const firstMs = Math.round(performance.now() - started);
      const frames = video.getVideoPlaybackQuality().totalVideoFrames;
      await new Promise(resolve => setTimeout(resolve, 1000));
      const bins = new Float32Array(levels.frequencyBinCount);
      levels.getFloatFrequencyData(bins);
      const tones = [440, 990].every(hz => bins[Math.round(hz * levels.fftSize / audio.sampleRate)] > -65);
      await audio.close();
      return { firstMs, width: video.videoWidth, height: video.videoHeight, tones,
        frames: video.getVideoPlaybackQuality().totalVideoFrames - frames, fragments: segments.length };
    }, mime)));
    for (const playback of playbacks) assert.ok(playback.frames > 0 && playback.tones && playback.height >= 720, JSON.stringify(playback));
    const playbackTraffic = { originReads, originBytes, served, servedBytes };
    assert.equal((await fetch(origin + "/init.mp4")).status, 403, "a cached part still requires admission");
    // Repeated playlist reads exercise the edge separately from real player traffic.
    let sent = 0, bytes = 0;
    const start = performance.now();
    await Promise.all(Array.from({ length: Math.min(16, requests) }, async () => {
      while (sent < requests) {
        sent++;
        const response = await fetch(origin + "/index.m3u8", { headers: { cookie } });
        assert.equal(response.status, 200);
        const manifest = await response.text();
        assert.match(manifest, /^#EXTM3U\n/);
        bytes += Buffer.byteLength(manifest);
      }
    }));
    const elapsedMs = Math.round(performance.now() - start);
    if (failure) throw failure;
    live.close();
    assert.equal((await fetch(origin + "/init.mp4", { headers: { cookie } })).status, 404);
    if (requests >= 100) assert.ok(originReads < served, "shared reads reached the cache");
    return { playback: playbacks[0], playbacks, playbackTraffic, playlistRequests: sent, bytes, elapsedMs,
      playlistOriginReads: originReads - playbackTraffic.originReads, playlistOriginBytes: originBytes - playbackTraffic.originBytes };
  } finally {
    await program.evaluate(() => meetingFixture.stopProgram()).catch(() => undefined);
    live.close();
    await Promise.allSettled(viewers.map(viewer => viewer.close()));
    for (const listener of [server, source]) {
      listener.closeAllConnections();
      await new Promise(resolve => listener.close(resolve));
    }
  }
}
