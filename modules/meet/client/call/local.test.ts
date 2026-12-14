import assert from "node:assert/strict";
import { test } from "node:test";
import type { CallAction, TrackSource } from "@open-workspace/core/call";
import type { DeviceProblem } from "./devices.ts";
import { createLocalMedia, type Captured, type LocalChoice, type LocalSource } from "./local.ts";
import type { CallMedia, CallMediaState } from "./session.ts";

/*
 * What a device captures for a call, against a session a test plays and a browser that hands out tracks a test can
 * look at (RTC-010, RTC-011, RTC-012, RTC-058; RAT-07 and RAT-34 on the page's side): when a device is opened, when
 * it is closed, and what is asked of the session. No browser is involved.
 */

const settled = async () => { for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve)); };
const everything: CallAction[] = ["call.join", "media.subscribe", "media.publishAudio", "media.publishVideo", "media.publishScreen"];

/** A captured track: live until it is stopped, and able to say what a browser says of one. */
function trackOf(id: string) {
  const events = new EventTarget();
  const track = {
    id, readyState: "live" as "live" | "ended",
    stop() { track.readyState = "ended"; },
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
    /** The browser's own word: `ended`, `mute` or `unmute`. */
    say(type: string) { if (type === "ended") track.readyState = "ended"; events.dispatchEvent(new Event(type)); },
  };
  return track;
}
type Track = ReturnType<typeof trackOf>;

/** The browser: every capture it was asked for, and what it answers. */
function browser() {
  const asked: [LocalSource, LocalChoice][] = [];
  const made: Track[] = [];
  const answer: { problem?: DeviceProblem; cancelled?: boolean; sound?: boolean; before?(): void; wait?: Promise<void> } = {};
  async function capture(source: LocalSource, choice: LocalChoice): Promise<Captured> {
    asked.push([source, { ...choice }]);
    answer.before?.();
    await answer.wait;
    if (answer.problem) return { tracks: {}, problem: answer.problem };
    if (answer.cancelled) return { tracks: {} };
    const tracks: Partial<Record<TrackSource, Track>> = { [source]: trackOf(`${source}-${made.length + 1}`) };
    if (source === "screen" && answer.sound) tracks["screen-audio"] = trackOf(`screen-audio-${made.length + 1}`);
    made.push(...Object.values(tracks));
    return { tracks: tracks as unknown as Captured["tracks"] };
  }
  return { capture, asked, made, answer };
}

/** A call's media session as the page sees one: what it was asked, and a state a test changes as the server would. */
function sessionOf(initial: Partial<CallMediaState> = {}) {
  const did: string[] = [];
  const listeners = new Set<() => void>();
  const refuse = new Map<string, unknown>();
  let state: CallMediaState = { phase: "live", producers: [], remote: [], local: {}, stopped: {}, actions: everything, ...initial };
  const set = (patch: Partial<CallMediaState>) => { state = { ...state, ...patch }; for (const listener of [...listeners]) listener(); };
  const refused = (what: string) => { if (refuse.has(what)) throw refuse.get(what); };
  const without = <T,>(record: Partial<Record<TrackSource, T>>, source: TrackSource) => { const next = { ...record }; delete next[source]; return next; };
  const pausing = (source: TrackSource, paused: boolean) => set({ local: { ...state.local, [source]: { ...state.local[source]!, paused } } });
  const session: CallMedia = {
    state: () => state,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async publish(source, track) {
      did.push(`publish ${source} ${track.id}`);
      refused("publish " + source);
      set({ local: { ...state.local, [source]: { producer: "p-" + source, paused: false } }, stopped: without(state.stopped, source) });
    },
    async unpublish(source) { did.push("unpublish " + source); set({ local: without(state.local, source) }); },
    async pause(source) { did.push("pause " + source); pausing(source, true); },
    async resume(source) { did.push("resume " + source); refused("resume " + source); pausing(source, false); },
    async replace(source, track) { did.push(`replace ${source} ${track.id}`); refused("replace " + source); },
    async leave() { did.push("leave"); },
  };
  return {
    session, did, set, refuse, listeners,
    /** The server closed a source without this device's asking: a host stopped it, or the rules changed. */
    stop(source: TrackSource, reason: string) { set({ local: without(state.local, source), stopped: { ...state.stopped, [source]: reason } }); },
  };
}
const forbidden = Object.assign(new Error("A host stopped this, and the call's rules do not let you turn it on again."), { code: "forbidden", reason: "stopped" });

test("no device is opened until the person acts, and joining with devices on opens them once the media is live (RTC-010)", async () => {
  const { capture, asked, made } = browser();
  const call = sessionOf({ phase: "connecting" });
  const local = createLocalMedia({ capture });
  local.attach(call.session);
  call.set({ producers: [] });
  await settled();
  assert.deepEqual([asked, local.state().microphone, local.state().camera], [[], "off", "off"], "a page that loaded, and a call that changed, open nothing");
  // Controls do nothing while there is no session to publish in.
  const alone = createLocalMedia({ capture });
  await alone.toggle("microphone");
  assert.deepEqual(asked, []);

  // The person pressed Join with both turned on and a camera chosen: that is the act, and it waits for the media.
  local.join({ microphone: true, camera: true }, { camera: "usb-camera" });
  await settled();
  assert.deepEqual(asked, []);
  call.set({ phase: "live" });
  await settled();
  assert.deepEqual(asked, [["microphone", { camera: "usb-camera" }], ["camera", { camera: "usb-camera" }]]);
  assert.deepEqual(call.did, ["publish microphone microphone-1", "publish camera camera-2"]);
  assert.deepEqual([local.state().microphone, local.state().camera, (local.state().tracks.camera as unknown as Track).id, local.state().busy], ["on", "on", "camera-2", []]);
  // It is asked once: the media being set up again later opens nothing by itself.
  call.set({ phase: "reconnecting" });
  call.set({ phase: "live" });
  await settled();
  assert.equal(made.length, 2);

  // Where the call's rules do not let this person publish video, the camera is not even opened.
  const strict = browser();
  const limited = sessionOf({ actions: ["call.join", "media.subscribe", "media.publishAudio"] });
  const guest = createLocalMedia({ capture: strict.capture });
  guest.join({ microphone: true, camera: true });
  guest.attach(limited.session);
  await settled();
  assert.deepEqual([strict.asked.map(([source]) => source), limited.did], [["microphone"], ["publish microphone microphone-1"]]);

  // The page knows the call's rules better than a session that opened earlier: what a host once stopped is not left
  // out by them, since joining with it on is the person's own act, and what they forbid now is not opened.
  const again = browser();
  const stale = sessionOf({ actions: ["call.join", "media.subscribe", "media.publishVideo"] });
  const back = createLocalMedia({ capture: again.capture, allowed: (source) => source === "microphone" });
  back.join({ microphone: true, camera: true });
  back.attach(stale.session);
  await settled();
  assert.deepEqual([again.asked.map(([source]) => source), stale.did], [["microphone"], ["publish microphone microphone-1"]]);
});

test("muting pauses the microphone and keeps it open; turning the camera off closes it (RTC-010, RTC-012)", async () => {
  const { capture, asked, made } = browser();
  const call = sessionOf();
  const local = createLocalMedia({ capture });
  local.attach(call.session);
  let told = 0;
  local.subscribe(() => { told++; });

  // Two presses at once are one act.
  await Promise.all([local.toggle("microphone"), local.toggle("microphone")]);
  assert.deepEqual([asked.length, call.did, local.state().microphone], [1, ["publish microphone microphone-1"], "on"]);
  assert.ok(told >= 2);
  await local.toggle("microphone");
  assert.deepEqual([call.did.at(-1), local.state().microphone, made[0].readyState], ["pause microphone", "muted", "live"]);
  // The rules changed while it was muted: the server refuses, it stays muted, and the page says why.
  call.refuse.set("resume microphone", forbidden);
  await local.toggle("microphone");
  assert.deepEqual([local.state().microphone, local.state().problem], ["muted", { source: "microphone", id: "meet.call.publishNotAllowed" }]);
  call.refuse.clear();
  await local.toggle("microphone");
  assert.deepEqual([call.did.at(-1), local.state().microphone, local.state().problem, asked.length], ["resume microphone", "on", undefined, 1]);

  await local.toggle("camera");
  assert.deepEqual([local.state().camera, !!local.state().tracks.camera], ["on", true]);
  await local.toggle("camera");
  assert.deepEqual([call.did.at(-1), local.state().camera, local.state().tracks.camera, made[1].readyState], ["unpublish camera", "off", undefined, "ended"]);
  // Turning it on again asks the browser again.
  await local.toggle("camera");
  assert.deepEqual([asked.map(([source]) => source), made[2].readyState], [["microphone", "camera", "camera"], "live"]);
});

test("what a host stopped is closed and stays off until the person turns it on, which the server may refuse (RTC-012, RAT-07)", async () => {
  const { capture, asked, made } = browser();
  const call = sessionOf();
  const local = createLocalMedia({ capture });
  local.attach(call.session);
  await local.toggle("microphone");
  await local.toggle("camera");

  call.stop("microphone", "stopped");
  assert.deepEqual([local.state().microphone, made[0].readyState, local.state().camera, asked.length], ["off", "ended", "on", 2], "the microphone is closed at once, and nothing opens it again");
  call.set({ producers: [] });
  await settled();
  assert.equal(asked.length, 2);

  // Turning it on again is the person's own act. The rules do not allow it: what was opened for it is closed again.
  call.refuse.set("publish microphone", forbidden);
  await local.toggle("microphone");
  assert.deepEqual([asked.length, made[2].readyState, local.state().microphone, local.state().problem], [3, "ended", "off", { source: "microphone", id: "meet.call.publishNotAllowed" }]);
  // Once they do, the same act publishes, and the stop that was acted on is not taken for a new one.
  call.refuse.clear();
  await local.toggle("microphone");
  assert.deepEqual([local.state().microphone, made[3].readyState, call.did.at(-1), local.state().problem], ["on", "live", "publish microphone microphone-4", undefined]);
  // A host stops it a second time, and the rules take the camera away.
  call.stop("microphone", "stopped");
  call.stop("camera", "policy");
  assert.deepEqual([local.state().microphone, local.state().camera, made[3].readyState, made[1].readyState], ["off", "off", "ended", "ended"]);
});

test("a device that cannot be opened says why, and a picker that was closed says nothing (RTC-010, RAT-06)", async () => {
  const { capture, answer } = browser();
  const call = sessionOf();
  const local = createLocalMedia({ capture });
  local.attach(call.session);
  for (const problem of ["denied", "missing", "busy"] as const) {
    answer.problem = problem;
    await local.toggle("camera");
    assert.deepEqual([local.state().camera, local.state().problem, call.did], ["off", { source: "camera", id: "meet.device." + problem }, []]);
  }
  answer.problem = undefined;
  answer.cancelled = true;
  await local.share();
  assert.deepEqual([local.state().screen, local.state().problem, call.did], ["off", undefined, []]);
  // What is not the server's word is not shown as if it were.
  answer.cancelled = false;
  call.refuse.set("publish camera", new Error("track ended"));
  await local.toggle("camera");
  assert.deepEqual(local.state().problem, { source: "camera", id: "meet.device.failed" });
  call.refuse.set("publish camera", Object.assign(new Error("The call did not answer in time."), { code: "unavailable" }));
  await local.toggle("camera");
  assert.deepEqual(local.state().problem, { source: "camera", text: "The call did not answer in time." });
  call.refuse.set("publish camera", Object.assign(new Error("No format."), { code: "unsupported", reason: "unsupported_codec" }));
  await local.toggle("camera");
  assert.deepEqual(local.state().problem, { source: "camera", id: "meet.call.cannotSend" });
});

test("a shared screen goes with its sound, and closes its producers when the browser stops the share (RTC-011)", async () => {
  const { capture, made, answer } = browser();
  answer.sound = true;
  const call = sessionOf();
  const local = createLocalMedia({ capture });
  local.attach(call.session);
  await local.toggle("camera");
  await local.share();
  assert.deepEqual(call.did.slice(1), ["publish screen screen-2", "publish screen-audio screen-audio-2"]);
  assert.deepEqual([local.state().screen, (local.state().tracks.screen as unknown as Track).id, local.state().camera], ["on", "screen-2", "on"], "camera and screen are shared at once");
  // The browser's own bar stopped the share.
  made[1].say("ended");
  await settled();
  assert.deepEqual([local.state().screen, made[2].readyState, call.did.slice(-2), local.state().camera, local.state().problem], ["off", "ended", ["unpublish screen", "unpublish screen-audio"], "on", undefined]);

  // Stopping from the page closes both as well. A call that does not take the sound still shares the screen.
  call.refuse.set("publish screen-audio", forbidden);
  await local.share();
  assert.deepEqual([local.state().screen, made[3].readyState, made[4].readyState, local.state().problem], ["on", "live", "ended", undefined]);
  await local.share();
  assert.deepEqual([local.state().screen, made[3].readyState, call.did.at(-1)], ["off", "ended", "unpublish screen"]);

  // A camera that is unplugged closes its producer too, and the page says that it stopped.
  made[0].say("ended");
  await settled();
  assert.deepEqual([local.state().camera, call.did.at(-1), local.state().problem], ["off", "unpublish camera", { source: "camera", id: "meet.camera.ended" }]);
});

test("what the browser suspends is sent as paused and goes on by itself; a muted microphone stays muted (RTC-058, RAT-34)", async () => {
  const { capture, made } = browser();
  const call = sessionOf();
  const local = createLocalMedia({ capture });
  local.attach(call.session);
  await local.toggle("camera");
  await local.toggle("microphone");
  const [camera, microphone] = made;

  // A phone's browser in the background stops delivering: the camera is not shown as if it were on.
  camera.say("mute");
  await settled();
  assert.deepEqual([local.state().suspended, call.did.at(-1), local.state().camera, camera.readyState], [["camera"], "pause camera", "on", "live"]);
  camera.say("unmute");
  await settled();
  assert.deepEqual([local.state().suspended, call.did.at(-1)], [[], "resume camera"]);

  // The person muted, the browser suspended, the browser delivers again: the person's own mute still holds.
  await local.toggle("microphone");
  microphone.say("mute");
  microphone.say("unmute");
  await settled();
  assert.deepEqual([local.state().microphone, call.did.filter((what) => what.endsWith("microphone")).at(-1), call.session.state().local.microphone?.paused], ["muted", "pause microphone", true]);
  // The person unmutes, and then the browser suspends: nothing is sent until the browser delivers again.
  await local.toggle("microphone");
  microphone.say("mute");
  await settled();
  assert.deepEqual([local.state().microphone, local.state().suspended, call.session.state().local.microphone?.paused], ["on", ["microphone"], true]);
  microphone.say("unmute");
  await settled();
  assert.equal(call.session.state().local.microphone?.paused, false);
});

test("a phone turns to its other camera in the same producer, one camera open at a time (RTC-011, RTC-058, RAT-34)", async () => {
  const { capture, asked, made, answer } = browser();
  const call = sessionOf();
  const local = createLocalMedia({ capture });
  local.attach(call.session);
  local.join({ microphone: false, camera: true }, { facing: "user" });
  await settled();
  assert.deepEqual([asked, local.state().facing], [[["camera", { facing: "user" }]], "user"]);

  // A phone does not open both at once: the first is closed before the browser is asked for the second.
  answer.before = () => { assert.equal(made[0].readyState, "ended"); };
  await local.flip();
  assert.deepEqual([asked.at(-1), call.did.slice(1), local.state().facing, (local.state().tracks.camera as unknown as Track).id, local.state().camera], [["camera", { facing: "environment" }], ["replace camera camera-2"], "environment", "camera-2", "on"]);
  answer.before = undefined;
  await local.flip();
  assert.deepEqual([asked.at(-1)?.[1], call.did.at(-1), made[1].readyState], [{ facing: "user" }, "replace camera camera-3", "ended"]);

  // The other camera cannot be opened: the camera is off, said so, and its producer closed, since the first is gone.
  answer.problem = "busy";
  await local.flip();
  assert.deepEqual([local.state().camera, local.state().facing, local.state().problem, call.did.at(-1)], ["off", "user", { source: "camera", id: "meet.device.busy" }, "unpublish camera"]);
  // With the camera off there is nothing to turn.
  const before = asked.length;
  await local.flip();
  assert.equal(asked.length, before);
});

test("capture ends with the session it was for: an ended or replaced session, the call's end and the page leaving (RTC-010)", async () => {
  const { capture, made, answer } = browser();
  const call = sessionOf();
  const local = createLocalMedia({ capture });
  local.attach(call.session);
  await local.toggle("microphone");
  await local.toggle("camera");
  await local.share();
  // The session is over for this device: nothing is sent, so nothing is captured.
  call.set({ phase: "ended" });
  assert.deepEqual([made.map((track) => track.readyState), local.state().microphone, local.state().camera, local.state().screen], [["ended", "ended", "ended"], "off", "off", "off"]);

  // A new session takes its place: what was captured for the earlier one is not carried over.
  const second = sessionOf();
  local.attach(second.session);
  await local.toggle("camera");
  const third = sessionOf();
  local.attach(third.session);
  assert.deepEqual([made[3].readyState, call.listeners.size, second.listeners.size, third.listeners.size, third.did], ["ended", 0, 0, 1, []]);

  // The page leaves while the browser is still being asked: what arrives is closed at once, and nothing is published.
  let arrive!: () => void;
  answer.wait = new Promise((resolve) => { arrive = resolve; });
  const pressed = local.toggle("microphone");
  await settled();
  local.stop();
  arrive();
  await pressed;
  assert.deepEqual([made[4].readyState, third.did, local.state().microphone, local.state().busy, third.listeners.size], ["ended", [], "off", [], 0]);
  // Stopped, it opens nothing until a session is attached again.
  answer.wait = undefined;
  await local.toggle("camera");
  assert.equal(made.length, 5);
});

test("another microphone or camera chosen in the call goes out through the same producer; an unplugged or refused one is said (RTC-010, RAT-06)", async () => {
  const { capture, asked, made, answer } = browser();
  const call = sessionOf();
  const local = createLocalMedia({ capture });
  local.attach(call.session);
  local.join({ microphone: true, camera: false }, { microphone: "mic-a" });
  await settled();
  assert.deepEqual(asked, [["microphone", { microphone: "mic-a" }]]);

  // Muted, then switched: the new microphone replaces the old in its producer, the old is closed, and it stays muted.
  await local.toggle("microphone");
  answer.before = () => { assert.equal(made[0].readyState, "ended", "the microphone in use is closed first"); };
  await local.choose("microphone", "mic-b");
  answer.before = undefined;
  assert.deepEqual(asked.at(-1), ["microphone", { microphone: "mic-b" }]);
  assert.deepEqual([call.did.at(-1), local.state().microphone, local.state().chosen.microphone], ["replace microphone microphone-2", "muted", "mic-b"]);
  assert.equal(call.did.filter((entry) => entry.startsWith("publish")).length, 1, "no second producer");

  // A camera chosen while it is off opens nothing; it is the one opened when the person turns the camera on.
  const before = asked.length;
  await local.choose("camera", "cam-b");
  assert.deepEqual([asked.length, local.state().camera, local.state().chosen.camera], [before, "off", "cam-b"]);
  await local.toggle("camera");
  assert.deepEqual(asked.at(-1), ["camera", { microphone: "mic-b", camera: "cam-b" }]);
  // The speaker is only remembered: nothing is captured for it.
  await local.choose("speaker", "speaker-b");
  assert.deepEqual([asked.length, local.state().chosen.speaker], [before + 1, "speaker-b"]);

  // The chosen camera is in use elsewhere: the camera is off, the page says why, and its producer is closed.
  answer.problem = "busy";
  await local.choose("camera", "cam-c");
  assert.deepEqual([local.state().camera, local.state().problem, call.did.at(-1)], ["off", { source: "camera", id: "meet.device.busy" }, "unpublish camera"]);
  answer.problem = undefined;

  // The microphone is unplugged: its track ends, its producer is closed, and the page says so.
  const mic = made.find((track) => track.id === "microphone-2")!;
  mic.say("ended");
  await settled();
  assert.deepEqual([local.state().microphone, local.state().problem, call.did.at(-1)], ["off", { source: "microphone", id: "meet.microphone.ended" }, "unpublish microphone"]);
  // Permission refused: nothing is opened, and no agent or server act gets around it.
  answer.problem = "denied";
  await local.toggle("microphone");
  assert.deepEqual([local.state().microphone, local.state().problem], ["off", { source: "microphone", id: "meet.device.denied" }]);
});

test("the speakers chosen in the lobby are the call's, and open nothing (RTC-010)", async () => {
  const { capture, asked } = browser();
  const call = sessionOf();
  const local = createLocalMedia({ capture });
  local.attach(call.session);
  local.join({ microphone: false, camera: false }, { speaker: "speaker-b" });
  await settled();
  assert.deepEqual([asked, local.state().chosen], [[], { speaker: "speaker-b" }]);
});

test("changing a muted microphone's processing keeps its producer and refuses a replacement after host stop", async () => {
  const { capture } = browser();
  const call = sessionOf();
  const local = createLocalMedia({ capture });
  local.attach(call.session);
  await local.toggle("microphone");
  await local.toggle("microphone");
  await local.share();
  const screen = local.state().tracks.screen;
  const before = local.state().tracks.microphone!;
  const next = trackOf("quiet") as unknown as MediaStreamTrack;
  assert.equal(await local.replaceMicrophone(before, async () => next), next);
  assert.equal(before.readyState, "ended");
  assert.equal(local.state().microphone, "muted");
  assert.equal(local.state().tracks.microphone, next);
  assert.deepEqual(call.did, ["publish microphone microphone-1", "pause microphone", "publish screen screen-2", "replace microphone quiet"]);
  assert.deepEqual(call.session.state().local.microphone, { producer: "p-microphone", paused: true });
  assert.equal(local.state().tracks.screen, screen);
  assert.equal(screen?.readyState, "live");
  call.stop("microphone", "host");
  assert.equal(await local.replaceMicrophone(next, () => assert.fail("a stopped mic must stay off")), undefined);
  assert.equal(local.state().microphone, "off");
});

test("the camera processor follows hardware switches, browser suspension and host stop (RTC-010, RTC-012)", async () => {
  const { capture, made } = browser();
  const call = sessionOf();
  const outputs: Track[] = [];
  const local = createLocalMedia({ capture, processCamera(input) {
    const track = trackOf("protected-" + input.id);
    outputs.push(track);
    return { track: track as unknown as MediaStreamTrack, stop: track.stop };
  } });
  local.attach(call.session);
  await local.toggle("camera");
  assert.equal(local.state().tracks.camera?.id, "protected-camera-1");
  made[0].say("mute");
  made[0].say("unmute");
  await local.choose("camera", "second");
  assert.deepEqual(call.did, ["publish camera protected-camera-1", "pause camera", "resume camera", "replace camera protected-camera-2"]);
  assert.equal(outputs[0].readyState, "ended");
  call.stop("camera", "host");
  assert.equal(local.state().camera, "off");
  assert.ok([...made, ...outputs].every(track => track.readyState === "ended"));
});

test("enabling effects never reopens a camera or sends it unprotected if replacement fails", async () => {
  const { capture, made } = browser();
  const call = sessionOf();
  const processed = trackOf("protected");
  let enabled = false;
  const local = createLocalMedia({ capture, processCamera: () => enabled
    ? { track: processed as unknown as MediaStreamTrack, stop: processed.stop } : undefined });
  local.attach(call.session);
  await local.toggle("camera");
  enabled = true;
  call.refuse.set("replace camera", forbidden);
  await local.refreshCamera();
  assert.deepEqual(call.did, ["publish camera camera-1", "replace camera protected", "unpublish camera"]);
  assert.deepEqual(made.map(track => track.readyState), ["ended"]);
  assert.equal(processed.readyState, "ended");
  assert.equal(local.state().camera, "off");
});
