import { captureSource, stopCapture, type CaptureProblem } from "@open-workspace/client-core/capture";
import { SCREEN_BITS, startRecording, type ActiveRecording, type Recording } from "@open-workspace/client-core/recorder";

/*
 * The composer's screen recording (CHAT-168). One recording at a time for the page, kept here and not in a composer:
 * the person may open another conversation or another app of the workspace while it runs, and finds it where they
 * started it when they come back. Whatever ends it, the person's own Stop, the limit, or the browser's "Stop
 * sharing", it ends in a review: nothing is added to a message until the person says so.
 */

export interface RecordingPlace { conversation: string; thread?: string }

export type ScreenRecordingState =
  | { phase: "idle" }
  | ({ phase: "failed" } & RecordingPlace)
  | ({ phase: "starting" } & RecordingPlace)
  | ({ phase: "countdown"; left: number } & RecordingPlace)
  | ({ phase: "recording"; seconds: number; paused: boolean; maxSeconds: number; narrated: boolean } & RecordingPlace)
  | ({ phase: "review"; recording: Recording; url: string; atLimit: boolean } & RecordingPlace);

export interface ScreenRecordingOptions extends RecordingPlace {
  /** Record the person's microphone with the picture. */
  narrate: boolean;
  /** Record the sound of what is shared, where the capture source has it. */
  sound: boolean;
  maxSeconds: number;
}

export type StartOutcome = { started: true; narrated: boolean } | { started: false; problem?: CaptureProblem | "recording" };

export const COUNTDOWN_SECONDS = 3;

let state: ScreenRecordingState = { phase: "idle" };
let active: ActiveRecording | undefined;
let pending: { picture: MediaStream; narration?: MediaStream; timer?: ReturnType<typeof setInterval> } | undefined;
const listeners = new Set<() => void>();
// The places a composer is shown for now: where the recording's own panel is in view (CAP-003).
const shown: RecordingPlace[] = [];
const tell = () => { for (const listener of listeners) listener(); };

function set(next: ScreenRecordingState) {
  if (state.phase === "review" && (next.phase !== "review" || next.url !== state.url)) URL.revokeObjectURL(state.url);
  state = next;
  for (const listener of listeners) listener();
}

export const screenRecording = {
  state: () => state,
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },

  async start(options: ScreenRecordingOptions): Promise<StartOutcome> {
    if (state.phase !== "idle") return { started: false, problem: "recording" };
    const place: RecordingPlace = { conversation: options.conversation, ...(options.thread ? { thread: options.thread } : {}) };
    const starting = { phase: "starting", ...place } as const;
    set(starting);
    // Open the picker within the click. Waiting for microphone permission first can lose user activation.
    const picked = await captureSource().pick({ purpose: "record", sound: options.sound, excludeSelf: false });
    if (screenRecording.state() !== starting) {
      if ("stream" in picked) stopCapture(picked.stream);
      return { started: false };
    }
    if ("problem" in picked) {
      set({ phase: "idle" });
      return { started: false, ...(picked.problem === "dismissed" ? {} : { problem: picked.problem }) };
    }
    const picture = picked.stream;
    const video = picture.getVideoTracks()[0];
    if (!video || video.readyState !== "live") {
      stopCapture(picture);
      set({ phase: "idle" });
      return { started: false, problem: "failed" };
    }
    // A cancelled microphone prompt or countdown must never revive a discarded capture.
    const abandon = () => { if (pending?.picture === picture) screenRecording.discard(); };
    pending = { picture };
    video.addEventListener("ended", abandon);
    let narration: MediaStream | undefined;
    if (options.narrate) {
      try {
        narration = await navigator.mediaDevices?.getUserMedia?.({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      } catch { /* The recording can continue without narration. */ }
      if (pending?.picture !== picture) {
        stopCapture(narration);
        return { started: false };
      }
      if (narration) pending.narration = narration;
    }
    const begin = () => {
      clearInterval(pending?.timer);
      pending = undefined;
      active = startRecording(picture, narration ? [narration] : [], {
        maxSeconds: options.maxSeconds, videoBitsPerSecond: SCREEN_BITS,
        onTick: (seconds) => { if (state.phase === "recording") set({ ...state, seconds, paused: active?.paused() ?? false }); },
      });
      const mine = active;
      set({ phase: "recording", seconds: 0, paused: false, maxSeconds: options.maxSeconds, narrated: Boolean(narration), ...place });
      void mine.done.then((recording) => {
        if (active !== mine) return;
        active = undefined;
        if (!recording) { set({ phase: "failed", ...place }); return; }
        set({ phase: "review", recording, url: URL.createObjectURL(recording.blob), atLimit: recording.seconds >= options.maxSeconds, ...place });
      });
    };
    let left = COUNTDOWN_SECONDS;
    set({ phase: "countdown", left, ...place });
    pending.timer = setInterval(() => {
      left -= 1;
      if (left > 0) { if (state.phase === "countdown") set({ ...state, left }); return; }
      video.removeEventListener("ended", abandon);
      begin();
    }, 1000);
    return { started: true, narrated: Boolean(narration) };
  },

  pause() { active?.pause(); if (state.phase === "recording") set({ ...state, paused: true }); },
  resume() { active?.resume(); if (state.phase === "recording") set({ ...state, paused: false }); },
  stop() { void active?.stop(); },

  /** Ends whatever there is and keeps nothing: a countdown, a recording, or one under review. */
  discard() {
    if (pending) {
      clearInterval(pending.timer);
      stopCapture(pending.picture);
      stopCapture(pending.narration);
      pending = undefined;
    }
    const running = active;
    active = undefined;
    running?.discard();
    set({ phase: "idle" });
  },

  /** The recording under review, handed over to be added to a message; the review is over. */
  take(): Recording | undefined {
    if (state.phase !== "review") return undefined;
    const { recording } = state;
    set({ phase: "idle" });
    return recording;
  },

  /** A composer for `place` is shown until the function this answers is called. */
  show(place: RecordingPlace): () => void {
    shown.push(place);
    tell();
    return () => { const at = shown.indexOf(place); if (at >= 0) shown.splice(at, 1); tell(); };
  },
  /** Whether the composer the recording belongs to is shown, so that its panel is in view. */
  inView(): boolean { return state.phase !== "idle" && shown.some((place) => sameRecordingPlace(place, state as RecordingPlace)); },
};

/** Where a recording's conversation, or its thread, is. */
export const recordingHref = (place: RecordingPlace) =>
  `#/chat/c/${encodeURIComponent(place.conversation)}${place.thread ? `/t/${encodeURIComponent(place.thread)}` : ""}`;

/** 75 seconds as "1:15". */
export function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

export const sameRecordingPlace = (a: RecordingPlace, b: RecordingPlace) => a.conversation === b.conversation && (a.thread ?? "") === (b.thread ?? "");
