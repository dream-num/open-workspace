import { withWebmDuration } from "./webm.ts";

/*
 * The one recorder of the client (CHAT-167): any picture, with any sounds mixed into one track, written by the
 * browser's own MediaRecorder into a file. A video message records a camera with it and a screen recording a tab, a
 * window or a screen; a desktop shell may replace this folder with an encoder of its own (scripts/capture.mjs keeps
 * MediaRecorder out of every other folder).
 *
 * Nothing is converted on a server (decision 0016), so the format is chosen for where it plays: MP4 with H.264 and
 * AAC where the browser records it, since every browser and phone plays that; any MP4 next, which carries its length;
 * WebM last, with its length written into the header here, because a browser's recorder leaves it out and a player
 * then shows no length and cannot seek.
 */

export interface RecordingType { mimeType: string; extension: "mp4" | "webm" }

export const RECORDING_TYPES: readonly RecordingType[] = [
  { mimeType: "video/mp4;codecs=avc1.42E01E,mp4a.40.2", extension: "mp4" },
  { mimeType: "video/mp4;codecs=avc1,mp4a.40.2", extension: "mp4" },
  { mimeType: "video/mp4", extension: "mp4" },
  { mimeType: "video/webm;codecs=vp9,opus", extension: "webm" },
  { mimeType: "video/webm;codecs=vp8,opus", extension: "webm" },
  { mimeType: "video/webm", extension: "webm" },
];

/** The first format this browser records, in the order above. */
export const recordingTypeOf = (isSupported: (mimeType: string) => boolean): RecordingType | undefined =>
  RECORDING_TYPES.find((type) => isSupported(type.mimeType));

type RecorderClass = typeof MediaRecorder;
const recorderClass = (): RecorderClass | undefined => (globalThis as { MediaRecorder?: RecorderClass }).MediaRecorder;

export function recordingType(): RecordingType | undefined {
  const Recorder = recorderClass();
  return Recorder ? recordingTypeOf((type) => Recorder.isTypeSupported(type)) : undefined;
}

export const canRecord = () => Boolean(recordingType());

/** Bits a second: enough for a face at 720p and for text on a screen at 1080p to stay readable. */
export const CAMERA_BITS = 1_500_000, SCREEN_BITS = 2_500_000, SOUND_BITS = 96_000;

export interface Recording { blob: Blob; mediaType: string; extension: "mp4" | "webm"; seconds: number; width: number; height: number }
export type RecordingEnd = "stopped" | "limit" | "ended";

export interface RecordingOptions {
  /** The recording stops by itself at this length. */
  maxSeconds: number;
  videoBitsPerSecond: number;
  /** Called about four times a second with the length so far. */
  onTick?(seconds: number): void;
  /** Called once when the recording stops, with why: asked to, at the limit, or because what was captured ended. */
  onEnd?(reason: RecordingEnd): void;
}

export interface ActiveRecording {
  pause(): void;
  resume(): void;
  paused(): boolean;
  seconds(): number;
  /** Stops and answers the recording. */
  stop(): Promise<Recording | undefined>;
  /** Stops and keeps nothing. */
  discard(): void;
  /** The recording, however it stopped; nothing after a discard or a failure. */
  done: Promise<Recording | undefined>;
}

const HEADER_BYTES = 64 * 1024;

/** A WebM gets its length written into its first bytes; the rest of the file is not read again. */
async function finished(chunks: Blob[], type: RecordingType, mediaType: string, milliseconds: number): Promise<Blob> {
  const blob = new Blob(chunks, { type: mediaType });
  if (type.extension !== "webm") return blob;
  const head = new Uint8Array(await blob.slice(0, HEADER_BYTES).arrayBuffer());
  const patched = withWebmDuration(head, milliseconds);
  return patched === head ? blob : new Blob([patched as BlobPart, blob.slice(head.length)], { type: mediaType });
}

// A browser can advertise a codec but reject it for this window's dimensions or audio tracks.
function openRecorder(Recorder: RecorderClass, stream: MediaStream, videoBitsPerSecond: number) {
  for (const type of RECORDING_TYPES) {
    if (!Recorder.isTypeSupported(type.mimeType)) continue;
    try {
      const recorder = new Recorder(stream, { mimeType: type.mimeType, videoBitsPerSecond, audioBitsPerSecond: SOUND_BITS });
      recorder.start(1000);
      return { recorder, type };
    } catch { /* Try the next supported format before giving up the stream. */ }
  }
}

/**
 * Records `picture` with every sound of `picture` and of `sounds` (a narration) in one track. All the streams given
 * are stopped when the recording ends, however it ends: a recording never leaves a camera, a microphone or a shared
 * screen on behind it.
 */
export function startRecording(picture: MediaStream, sounds: MediaStream[], options: RecordingOptions): ActiveRecording {
  const Recorder = recorderClass();
  const streams = [picture, ...sounds];
  const release = () => { for (const stream of streams) for (const track of stream.getTracks()) track.stop(); };
  let mixer: AudioContext | undefined;
  function failed(): ActiveRecording {
    release();
    void mixer?.close().catch(() => {});
    return { pause() {}, resume() {}, paused: () => false, seconds: () => 0, stop: async () => undefined, discard() {}, done: Promise.resolve(undefined) };
  }

  const [video] = picture.getVideoTracks();
  if (!Recorder || !video || video.readyState !== "live") return failed();
  const begun = video.getSettings();
  const voices = streams.flatMap((stream) => stream.getAudioTracks());
  let sound: MediaStreamTrack | undefined = voices[0];
  let opened: ReturnType<typeof openRecorder>;
  try {
    if (voices.length > 1) {
      mixer = new AudioContext();
      const out = mixer.createMediaStreamDestination();
      for (const track of voices) mixer.createMediaStreamSource(new MediaStream([track])).connect(out);
      sound = out.stream.getAudioTracks()[0];
    }
    const stream = new MediaStream(sound ? [video, sound] : [video]);
    opened = openRecorder(Recorder, stream, options.videoBitsPerSecond);
  } catch {
    return failed();
  }
  if (!opened) return failed();
  const { recorder, type } = opened;
  const chunks: Blob[] = [];
  let ran = 0, since = performance.now(), paused = false, kept = true, ended = false, reason: RecordingEnd = "stopped";
  const milliseconds = () => ran + (paused || ended ? 0 : performance.now() - since);
  let settle!: (recording: Recording | undefined) => void;
  const done = new Promise<Recording | undefined>((resolve) => { settle = resolve; });

  const timer = setInterval(() => {
    const seconds = milliseconds() / 1000;
    options.onTick?.(seconds);
    if (seconds >= options.maxSeconds) end("limit");
  }, 250);

  function end(why: RecordingEnd) {
    if (ended) return;
    ran = milliseconds();
    ended = true;
    reason = why;
    clearInterval(timer);
    // Stop sharing can make the recorder inactive before it delivers its last data and stop events.
    if (recorder.state !== "inactive") recorder.stop();
  }

  async function close() {
    // An ended track says nothing of its size: read it while it is live, or as it was when the recording began.
    const settings = video.readyState === "live" ? video.getSettings() : begun;
    release();
    void mixer?.close().catch(() => {});
    try {
      settle(kept && chunks.length ? {
        blob: await finished(chunks, type, recorder.mimeType || type.mimeType, ran),
        mediaType: (recorder.mimeType || type.mimeType).split(";")[0]!, extension: type.extension,
        seconds: Math.max(1, Math.round(ran / 1000)), width: settings?.width ?? 0, height: settings?.height ?? 0,
      } : undefined);
    } catch {
      settle(undefined);
    }
    if (kept) options.onEnd?.(reason);
  }

  recorder.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
  recorder.onstop = () => { end("ended"); void close(); };
  recorder.onerror = () => { kept = false; end("stopped"); };
  // The browser's own "Stop sharing", an unplugged camera or a closed window ends what is captured: so does this.
  video.addEventListener("ended", () => end("ended"));

  return {
    pause() { if (!paused && !ended) { ran = milliseconds(); paused = true; recorder.pause(); } },
    resume() { if (paused && !ended) { paused = false; since = performance.now(); recorder.resume(); } },
    paused: () => paused,
    seconds: () => milliseconds() / 1000,
    stop() { end("stopped"); return done; },
    // Nothing is kept, so nothing waits for the recorder's last piece: what was captured is let go in this very call,
    // and the browser's "sharing your screen" goes with it.
    discard() { kept = false; release(); end("stopped"); },
    done,
  };
}
