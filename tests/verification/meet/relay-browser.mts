import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "@playwright/test";
import type { JoinAnswer } from "../../../platform/core/src/call.ts";
import { CORE, freshServer, makeAdministrator } from "../../support/first-run.ts";

/** Run explicitly against a test media service and relay, using only credentials issued to a real meeting join. */
test("RAT-16: Chromium exchanges audio and data over each configured TURN transport", { timeout: 150_000 }, async t => {
  const urls = (process.env.WORKSPACE_RTC_TURN_URLS ?? "").split(",").map(value => value.trim()).filter(Boolean);
  const secret = process.env.WORKSPACE_RTC_TURN_SECRET;
  assert.ok(urls.length && secret && process.env.WORKSPACE_RTC_MEDIA_URL, "Provide the test TURN URLs, shared secret and a running media service.");
  const server = await freshServer(CORE + ",rtc,meet");
  t.after(() => server.stop());
  const browser = await chromium.launch({ channel: process.env.WORKSPACE_BROWSER_CHANNEL || undefined, args: ["--autoplay-policy=no-user-gesture-required", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(server.link); await makeAdministrator(page);
  await page.getByRole("button", { name: "Open the workspace" }).click();
  async function call<T>(id: string, input: object): Promise<T> {
    const answer = await page.request.post(server.origin + "/workspace-api/capabilities/" + id, { headers: { origin: server.origin }, data: input });
    assert.equal(answer.status(), 200, id);
    return answer.json();
  }
  const { versions } = await call<{ versions: object }>("rtc.relay.get", {});
  await call("rtc.relay.update", { versions, urls, secret, lifetime: 600 });
  const report = await call<{ checks: { id: string; state: string }[] }>("rtc.deployment.check", {});
  assert.equal(report.checks.find(check => check.id === "relay")?.state, "ok");
  const { meeting } = await call<{ meeting: { code: string } }>("meet.session.create", {});
  const { join } = await call<{ join: JoinAnswer }>("meet.session.join", { code: meeting.code, clientKind: "page" });
  for (const url of urls) {
    const relay = join.iceServers?.find(entry => entry.urls.includes(url));
    assert.ok(relay?.username && relay.credential);
    const result = await page.evaluate(async ice => {
      const first = new RTCPeerConnection({ iceServers: [ice], iceTransportPolicy: "relay" });
      const second = new RTCPeerConnection({ iceServers: [ice], iceTransportPolicy: "relay" });
      const microphone = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
      const [track] = microphone.getAudioTracks(); first.addTrack(track, microphone);
      const player = document.createElement("audio"); player.autoplay = true;
      document.body.append(player);
      second.ontrack = event => { player.srcObject = event.streams[0]; void player.play(); };
      const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
      async function gather(peer: RTCPeerConnection) {
        for (let i = 0; i < 150 && peer.iceGatheringState !== "complete"; i++) await pause(100);
        if (peer.iceGatheringState !== "complete") throw new Error("TURN candidate gathering timed out.");
      }
      try {
        let echoed = false;
        const channel = first.createDataChannel("relay-check");
        second.ondatachannel = event => { event.channel.onmessage = message => event.channel.send(message.data); };
        channel.onopen = () => channel.send("workspace");
        channel.onmessage = message => { echoed = message.data === "workspace"; };
        await first.setLocalDescription(await first.createOffer()); await gather(first);
        await second.setRemoteDescription(first.localDescription!);
        await second.setLocalDescription(await second.createAnswer()); await gather(second);
        await first.setRemoteDescription(second.localDescription!);
        let packets = 0, energy = 0;
        for (let i = 0; i < 150 && (!echoed || packets === 0 || energy === 0); i++) {
          await pause(100);
          const inbound = [...(await second.getStats()).values()].find(row => row.type === "inbound-rtp" && row.kind === "audio");
          packets = inbound?.packetsReceived ?? 0;
          energy = inbound?.totalAudioEnergy ?? 0;
        }
        const stats = await first.getStats();
        const transport = [...stats.values()].find(row => row.type === "transport" && row.selectedCandidatePairId);
        const pair = transport && stats.get(transport.selectedCandidatePairId);
        if (!pair) throw new Error("No selected ICE candidate pair.");
        return { echoed, packets, energy, local: stats.get(pair.localCandidateId).candidateType,
          remote: stats.get(pair.remoteCandidateId).candidateType, transport: stats.get(pair.localCandidateId).relayProtocol };
      } finally { track.stop(); player.remove(); first.close(); second.close(); }
    }, { urls: [url], username: relay.username, credential: relay.credential });
    t.diagnostic(JSON.stringify(result));
    assert.equal(result.local, "relay"); assert.equal(result.remote, "relay"); assert.equal(result.echoed, true);
    assert.ok(result.packets > 0, "The remote browser received audio RTP packets.");
    assert.ok(result.energy > 0, "The receiver decoded audio from the test microphone.");
    assert.equal(result.transport, url.startsWith("turns:") ? "tls" : url.includes("transport=tcp") ? "tcp" : "udp");
  }
});
