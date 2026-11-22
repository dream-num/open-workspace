/*
 * Microphones, cameras and speakers (RTC-010). Capture follows the browser's and the system's permission: nothing here
 * turns a device on without the person's own act, and a refusal, a missing device, one in use elsewhere or one
 * unplugged is said as it is. Joining without any device is allowed: the person listens and watches.
 */

export type DeviceProblem = "denied" | "missing" | "busy" | "unsupported" | "failed";
export interface Devices { microphones: MediaDeviceInfo[]; cameras: MediaDeviceInfo[]; speakers: MediaDeviceInfo[] }

/** What went wrong getting a device, as one of the cases a person can do something about. */
export function problemOf(error: unknown): DeviceProblem {
  const name = (error as { name?: string })?.name;
  if (name === "NotAllowedError" || name === "SecurityError") return "denied";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "missing";
  if (name === "NotReadableError" || name === "AbortError") return "busy";
  if (name === "TypeError" && !navigator.mediaDevices) return "unsupported";
  return "failed";
}

export async function listDevices(): Promise<Devices> {
  const all = navigator.mediaDevices ? await navigator.mediaDevices.enumerateDevices() : [];
  return {
    microphones: all.filter((device) => device.kind === "audioinput"),
    cameras: all.filter((device) => device.kind === "videoinput"),
    speakers: all.filter((device) => device.kind === "audiooutput"),
  };
}

/** The camera's constraints: the chosen device, or the front or back camera of a phone. */
export const videoConstraints = (camera?: string, facing?: "user" | "environment"): MediaTrackConstraints => ({
  ...(camera ? { deviceId: { exact: camera } } : facing ? { facingMode: facing } : {}), width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 },
});
export const audioConstraints = (microphone?: string): MediaTrackConstraints => ({
  ...(microphone ? { deviceId: { exact: microphone } } : {}), echoCancellation: true, noiseSuppression: true, autoGainControl: true,
});

/**
 * Asks for the microphone and the camera, each on its own, so that one refused or missing still lets the other work.
 * Answers the stream with what was given, and what went wrong with each.
 */
export async function capture(options: { audio: boolean; video: boolean; microphone?: string; camera?: string; facing?: "user" | "environment" }) {
  const stream = new MediaStream();
  const problems: { audio?: DeviceProblem; video?: DeviceProblem } = {};
  if (!navigator.mediaDevices?.getUserMedia) return { stream, problems: { audio: "unsupported" as const, video: "unsupported" as const } };
  if (options.audio) {
    try {
      for (const track of (await navigator.mediaDevices.getUserMedia({ audio: audioConstraints(options.microphone) })).getAudioTracks()) stream.addTrack(track);
    } catch (error) { problems.audio = problemOf(error); }
  }
  if (options.video) {
    try {
      for (const track of (await navigator.mediaDevices.getUserMedia({ video: videoConstraints(options.camera, options.facing) })).getVideoTracks()) stream.addTrack(track);
    } catch (error) { problems.video = problemOf(error); }
  }
  return { stream, problems };
}

/** Asks for one device again, as when the person picks another or turns it back on. */
export async function captureOne(kind: "audio" | "video", device?: string, facing?: "user" | "environment"): Promise<MediaStreamTrack> {
  const stream = await navigator.mediaDevices.getUserMedia(kind === "audio" ? { audio: audioConstraints(device) } : { video: videoConstraints(device, facing) });
  return kind === "audio" ? stream.getAudioTracks()[0] : stream.getVideoTracks()[0];
}

/** Whether the browser lets the page choose the speaker audio plays through. */
export const speakerChoice = () => typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype;

/** The screen, a window or a tab, as the person picks in the browser's own dialog (RTC-011). */
export async function captureScreen(): Promise<MediaStream> {
  return navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15 } }, audio: false });
}

/** Calls `changed` when a device is plugged in or out. */
export function watchDevices(changed: () => void) {
  navigator.mediaDevices?.addEventListener?.("devicechange", changed);
  return () => navigator.mediaDevices?.removeEventListener?.("devicechange", changed);
}
