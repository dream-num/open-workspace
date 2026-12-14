import { actionOfSource, type TrackSource } from "@open-workspace/core/call";
import type { DeviceProblem } from "./devices.ts";
import type { ReplaceMicrophone } from "./noise.ts";
import type { CallMedia } from "./session.ts";

/*
 * What this device captures for a call, and what becomes of it (RTC-010, RTC-011, RTC-012, RTC-058). The session
 * (session.ts) decides what is asked of the server; this decides when a microphone, a camera or a screen is open.
 *
 * - A device is asked for only by the person's own act: pressing its control, or joining with it turned on before
 *   joining. Nothing here runs when the page loads, and nothing a server or another person says opens a device.
 * - The camera and a shared screen are closed when they are turned off: the track is stopped, the camera's light
 *   goes out, and turning it on again asks the browser again.
 * - The microphone is paused when it is muted: nothing of it is sent, and the server forwards nothing, but the track
 *   stays open so that unmuting loses no first word, as in Google Meet. The browser goes on showing that the page
 *   holds the microphone. It is closed when a host stops it, when the call ends and when the page leaves.
 * - What a host stopped, or the call's rules no longer allow, is closed here as soon as the session says so, and
 *   stays off: turning it on again is the person's own act, which the server may refuse (RTC-012).
 * - What the browser suspends, as a phone does with capture in the background, is sent as paused and said to be
 *   paused, and goes on by itself when the browser delivers again (RTC-058).
 * - A track that ends on its own, a device unplugged or a share stopped from the browser's own bar, closes its
 *   producer (RTC-011).
 * - Choosing another microphone or camera in the call (R4; RTC-010) is the person's own act too: the device in use
 *   is closed first, as a phone opens one camera at a time, the chosen one is opened and goes out through the same
 *   producer, and a muted microphone stays muted. A choice made while a source is off is used when it is turned on.
 *   Where the chosen device cannot be opened, the source is off and the page says why. The speaker is the page's
 *   to play through; nothing is captured for it.
 * - A track lives no longer than the session it was published in: when the call ends, the media session is replaced
 *   or the page leaves, everything captured is stopped, and what was being opened meanwhile is closed as it arrives.
 */

export type LocalSource = "microphone" | "camera" | "screen";
/** Which devices to open: what was chosen before joining, and on a phone which way the camera faces. */
export interface LocalChoice { microphone?: string; camera?: string; speaker?: string; facing?: "user" | "environment" }
/** What the browser gave: the tracks by what they are, or why there are none. Neither: the person changed their mind. */
export interface Captured { tracks: Partial<Record<TrackSource, MediaStreamTrack>>; problem?: DeviceProblem }
/** Why something did not work: a message of the page by its id, or the server's own words. */
export interface LocalProblem { source: LocalSource; id?: string; text?: string }

export interface LocalMediaState {
  /** `muted`: open, and nothing of it is sent. */
  microphone: "off" | "on" | "muted";
  camera: "off" | "on";
  screen: "off" | "on";
  /** What is being turned on or off right now: its control waits. */
  busy: LocalSource[];
  /** What the browser stopped delivering for now. */
  suspended: ("microphone" | "camera")[];
  /** Local capture tracks for the preview and this device's audio controls. */
  tracks: { microphone?: MediaStreamTrack; camera?: MediaStreamTrack; screen?: MediaStreamTrack };
  /** Which way the camera faces, where that was chosen. */
  facing?: "user" | "environment";
  /** The devices chosen, by the browser's id: what is opened next, and the speaker the call is played through. */
  chosen: { microphone?: string; camera?: string; speaker?: string };
  problem?: LocalProblem;
}

export interface LocalMediaOptions {
  /** Asks the browser for a device or a screen. Called only from the person's own act. */
  capture(source: LocalSource, choice: LocalChoice): Promise<Captured>;
  /** Derive a track for the sender. The physical camera remains the owner of mute and ended events. */
  processCamera?(input: MediaStreamTrack): { track: MediaStreamTrack; stop(): void } | undefined;
  /**
   * Whether the call's rules let this person publish a source now, where the page knows them (`rtc.call.get`). A
   * device is not opened only to have the server refuse it. Unknown: what the session was told when it opened.
   */
  allowed?(source: LocalSource): boolean | undefined;
}
export interface LocalMedia {
  state(): LocalMediaState;
  subscribe(listener: () => void): () => void;
  /** The call's media session, or none. What was captured for an earlier one is stopped. */
  attach(session: CallMedia | undefined): void;
  /** The person joins with these turned on and these devices chosen: they are opened once the call's media is live. */
  join(on: { microphone: boolean; camera: boolean }, choice?: LocalChoice): void;
  /** Turns the microphone or the camera on or off. */
  toggle(source: "microphone" | "camera"): Promise<void>;
  /** Swap processing on the current microphone without replacing or unmuting its producer. */
  replaceMicrophone: ReplaceMicrophone;
  refreshCamera(): Promise<void>;
  /** Starts or stops sharing a screen. */
  share(): Promise<void>;
  /** Turns a phone's camera to face the other way, in the same producer. */
  flip(): Promise<void>;
  /** Chooses the microphone, the camera or the speaker by the browser's id; a source that is on switches to it at once. */
  choose(kind: "microphone" | "camera" | "speaker", device: string): Promise<void>;
  /** The call ended or the page leaves: everything captured is stopped, and nothing is captured until a session is attached again. */
  stop(): void;
}

/** The tracks a control stands for: a shared screen may come with its sound. */
const sourcesOf = (source: LocalSource): TrackSource[] => source === "screen" ? ["screen", "screen-audio"] : [source];
const controlOf = (source: TrackSource): LocalSource => source === "screen-audio" ? "screen" : source;

function problemOf(source: LocalSource, error: unknown): LocalProblem {
  // A refusal carries the server's code and reason (signaling.ts); anything else is the browser's engine failing.
  const refused = error as { reason?: string; code?: string; message?: string } | undefined;
  if (refused?.reason === "stopped") return { source, id: "meet.call.publishNotAllowed" };
  if (refused?.reason === "unsupported_codec") return { source, id: "meet.call.cannotSend" };
  return { source, ...(refused?.code && refused.message ? { text: refused.message } : { id: "meet.device.failed" }) };
}

export function createLocalMedia(options: LocalMediaOptions): LocalMedia {
  const listeners = new Set<() => void>();
  const tracks = new Map<TrackSource, MediaStreamTrack>();
  let effect: ReturnType<NonNullable<LocalMediaOptions["processCamera"]>>;
  function stopEffect() {
    effect?.stop();
    effect = undefined;
  }
  function output(source: LocalSource, track: MediaStreamTrack) {
    if (source !== "camera") return track;
    effect = options.processCamera?.(track);
    return effect?.track ?? track;
  }
  const unwatch = new Map<MediaStreamTrack, () => void>();
  const busy = new Set<LocalSource>();
  const suspended = new Set<"microphone" | "camera">();
  /** The stops of the session this has acted on already, so that turning a source on again is not taken for one. */
  const acted: Partial<Record<TrackSource, string>> = {};
  let session: CallMedia | undefined;
  let unsubscribe: (() => void) | undefined;
  let muted = false;
  let wanted: ("microphone" | "camera")[] = [];
  let choice: LocalChoice = {};
  let problem: LocalProblem | undefined;
  let snapshot: LocalMediaState | undefined;
  const changed = () => { snapshot = undefined; for (const listener of [...listeners]) listener(); };

  /** Stops capturing what a control stands for. */
  function release(source: LocalSource) {
    if (source === "camera") stopEffect();
    for (const key of sourcesOf(source)) {
      const track = tracks.get(key);
      if (!track) continue;
      unwatch.get(track)?.();
      unwatch.delete(track);
      tracks.delete(key);
      try { track.stop(); } catch { /* Ended already. */ }
    }
    if (source !== "screen") suspended.delete(source);
    if (source === "microphone") muted = false;
  }
  const releaseAll = () => { for (const source of ["microphone", "camera", "screen"] as const) release(source); };

  /** Whether a source is to be sent as paused: muted by the person, or suspended by the browser. */
  const paused = (source: TrackSource) => (source === "microphone" && muted) || ((source === "microphone" || source === "camera") && suspended.has(source));
  /** Brings what the session sends in line with that. */
  async function settle(source: "microphone" | "camera", using = session) {
    const sent = using?.state().local[source];
    if (!using || !sent || sent.paused === paused(source)) return;
    if (paused(source)) await using.pause(source); else await using.resume(source);
  }

  function watch(key: TrackSource, track: MediaStreamTrack) {
    const source = controlOf(key);
    const ended = () => {
      if (tracks.get(key) !== track) return;
      // The device was unplugged, or the browser's own bar stopped the share: its producer is closed (RTC-011).
      const using = session;
      if (key === "screen-audio") { unwatch.get(track)?.(); unwatch.delete(track); tracks.delete(key); }
      else {
        release(source);
        if (source !== "screen") problem = { source, id: source === "camera" ? "meet.camera.ended" : "meet.microphone.ended" };
      }
      changed();
      for (const gone of key === "screen-audio" ? [key] : sourcesOf(source)) void using?.unpublish(gone).catch(() => undefined);
    };
    const suspend = (event: Event) => {
      if (tracks.get(key) !== track || (key !== "microphone" && key !== "camera")) return;
      if (event.type === "mute") suspended.add(key); else suspended.delete(key);
      changed();
      void settle(key).catch((error: unknown) => { problem = problemOf(key, error); changed(); });
    };
    track.addEventListener("ended", ended);
    track.addEventListener("mute", suspend);
    track.addEventListener("unmute", suspend);
    unwatch.set(track, () => {
      track.removeEventListener("ended", ended);
      track.removeEventListener("mute", suspend);
      track.removeEventListener("unmute", suspend);
    });
  }

  /** Opens a device or a screen and publishes it. Whatever does not get published is closed again. */
  async function turnOn(source: LocalSource, using: CallMedia) {
    const captured = await options.capture(source, choice);
    const mine = sourcesOf(source).flatMap((key) => captured.tracks[key] ? [[key, captured.tracks[key]] as const] : []);
    // The call went on without this meanwhile: what was opened for it is closed.
    if (session !== using || !captured.tracks[source]) {
      for (const [, track] of mine) track.stop();
      if (session === using && captured.problem) problem = { source, id: `meet.device.${captured.problem}` };
      return;
    }
    for (const [key, track] of mine) { tracks.set(key, track); watch(key, track); }
    try {
      const sent = output(source, tracks.get(source)!);
      changed();
      await using.publish(source, sent);
    } catch (error) {
      if (session === using) release(source);
      throw error;
    }
    // A screen's sound goes with it where the browser gave one and the call takes it; the screen is shared either way.
    const sound = source === "screen" ? tracks.get("screen-audio") : undefined;
    if (sound) await using.publish("screen-audio", sound).catch(() => {
      if (tracks.get("screen-audio") !== sound) return;
      unwatch.get(sound)?.(); unwatch.delete(sound); tracks.delete("screen-audio"); sound.stop();
    });
  }
  async function turnOff(source: LocalSource, using: CallMedia) {
    const sent = sourcesOf(source).filter((key) => tracks.has(key));
    release(source);
    changed();
    for (const key of sent) await using.unpublish(key);
  }

  /**
   * Sends another device's track through a source's producer: the one in use is closed first, as a phone opens one
   * camera at a time, then the chosen one is opened and replaces it. A muted microphone stays muted.
   */
  async function switchTo(source: "microphone" | "camera", change: LocalChoice, using: CallMedia) {
    const before = tracks.get(source);
    if (!before) return;
    unwatch.get(before)?.();
    unwatch.delete(before);
    if (source === "camera") stopEffect();
    before.stop();
    const merged: LocalChoice = { ...choice, ...change };
    for (const key of Object.keys(merged) as (keyof LocalChoice)[]) if (merged[key] === undefined) delete merged[key];
    const captured = await options.capture(source, merged);
    const next = captured.tracks[source];
    if (session !== using || tracks.get(source) !== before) { next?.stop(); return; }
    if (!next) {
      // The chosen device could not be opened, and the one before is closed: the source is off, and the page says why.
      tracks.delete(source);
      suspended.delete(source);
      if (source === "microphone") muted = false;
      problem = { source, id: `meet.device.${captured.problem ?? "failed"}` };
      await using.unpublish(source);
      return;
    }
    choice = merged;
    tracks.set(source, next);
    suspended.delete(source);
    watch(source, next);
    try {
      const sent = output(source, next);
      changed();
      await using.replace(source, sent);
    } catch (error) {
      release(source);
      await using.unpublish(source).catch(() => undefined);
      throw error;
    }
    await settle(source, using);
  }

  /** One act at a time on a control: a second press while the first is under way does nothing. */
  async function act(source: LocalSource, work: (using: CallMedia) => Promise<void>) {
    const using = session;
    if (!using || busy.has(source)) return;
    busy.add(source);
    problem = undefined;
    changed();
    try { await work(using); } catch (error) { problem = problemOf(source, error); }
    busy.delete(source);
    changed();
  }

  function follow() {
    const using = session;
    if (!using) return;
    const state = using.state();
    let released = false;
    // What stopped without this person's asking is no longer captured either (RTC-012).
    for (const key of ["microphone", "camera", "screen", "screen-audio"] as const) {
      const reason = state.stopped[key];
      if (!reason) { delete acted[key]; continue; }
      if (acted[key] === reason) continue;
      acted[key] = reason;
      if (tracks.has(key)) { release(controlOf(key)); released = true; }
    }
    // Nothing is sent any more: nothing is captured any more.
    if (state.phase === "ended" && tracks.size) { releaseAll(); released = true; }
    if (released) changed();
    // Joining with a device turned on opens it once the media is live, where the call lets this person publish it.
    if (state.phase === "live" && wanted.length) {
      const open = wanted;
      wanted = [];
      for (const source of open) {
        const may = options.allowed?.(source) ?? state.actions.includes(actionOfSource(source));
        if (may && !tracks.has(source)) void act(source, (current) => turnOn(source, current));
      }
    }
  }

  return {
    state() {
      snapshot ??= {
        microphone: !tracks.has("microphone") ? "off" : muted ? "muted" : "on",
        camera: tracks.has("camera") ? "on" : "off",
        screen: tracks.has("screen") ? "on" : "off",
        busy: [...busy], suspended: [...suspended],
        tracks: { ...(tracks.has("microphone") ? { microphone: tracks.get("microphone") } : {}), ...(tracks.has("camera") ? { camera: effect?.track ?? tracks.get("camera") } : {}), ...(tracks.has("screen") ? { screen: tracks.get("screen") } : {}) },
        ...(choice.facing ? { facing: choice.facing } : {}),
        chosen: { ...(choice.microphone ? { microphone: choice.microphone } : {}), ...(choice.camera ? { camera: choice.camera } : {}), ...(choice.speaker ? { speaker: choice.speaker } : {}) },
        ...(problem ? { problem } : {}),
      };
      return snapshot;
    },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    attach(next) {
      if (next === session) return;
      unsubscribe?.();
      unsubscribe = undefined;
      if (tracks.size) releaseAll();
      for (const key of Object.keys(acted) as TrackSource[]) delete acted[key];
      session = next;
      changed();
      if (!next) return;
      unsubscribe = next.subscribe(follow);
      follow();
    },
    join(on, chosen = {}) {
      choice = { ...chosen };
      wanted = (["microphone", "camera"] as const).filter((source) => on[source]);
      changed();
      follow();
    },
    toggle: (source) => act(source, async (using) => {
      if (!tracks.has(source)) return turnOn(source, using);
      if (source === "camera") return turnOff(source, using);
      // Muting takes effect here at once; unmuting only once the server agreed.
      muted = !muted;
      changed();
      try { await settle(source, using); } catch (error) { if (tracks.has(source)) muted = true; throw error; }
    }),
    refreshCamera: () => act("camera", async using => {
      const input = tracks.get("camera");
      if (!input) return;
      // Block the original sender until the protected track takes over, including on replacement failure.
      input.enabled = false;
      stopEffect();
      try {
        const next = output("camera", input);
        changed();
        await using.replace("camera", next);
        if (tracks.get("camera") === input) input.enabled = true;
      } catch (error) {
        if (tracks.get("camera") === input) await turnOff("camera", using);
        throw error;
      }
    }),
    async replaceMicrophone(before, open) {
      let installed: MediaStreamTrack | undefined;
      await act("microphone", async using => {
        const current = () => session === using && tracks.get("microphone") === before && !!using.state().local.microphone;
        if (!current() || before.readyState === "ended") return;
        unwatch.get(before)?.();
        unwatch.delete(before);
        const enabled = before.enabled;
        before.stop();
        const next = await open(current);
        if (!current()) { next?.stop(); return; }
        if (!next) {
          release("microphone");
          await using.unpublish("microphone");
          return;
        }
        next.enabled = enabled;
        try {
          await using.replace("microphone", next);
        } catch (error) {
          next.stop();
          if (current()) { release("microphone"); await using.unpublish("microphone"); }
          throw error;
        }
        if (!current()) { next.stop(); return; }
        installed = next;
        tracks.set("microphone", next);
        watch("microphone", next);
        if (next.muted) suspended.add("microphone"); else suspended.delete("microphone");
        await settle("microphone", using);
      });
      return installed;
    },
    share: () => act("screen", (using) => tracks.has("screen") ? turnOff("screen", using) : turnOn("screen", using)),
    flip: () => act("camera", (using) => switchTo("camera", { camera: undefined, facing: choice.facing === "environment" ? "user" : "environment" }, using)),
    async choose(kind, device) {
      if (kind === "speaker") { choice = { ...choice, speaker: device }; changed(); return; }
      if (choice[kind] === device && !tracks.has(kind)) return;
      if (!tracks.has(kind)) { choice = { ...choice, [kind]: device }; changed(); return; }
      await act(kind, (using) => switchTo(kind, { [kind]: device }, using));
    },
    stop() {
      wanted = [];
      unsubscribe?.();
      unsubscribe = undefined;
      releaseAll();
      session = undefined;
      changed();
    },
  };
}
