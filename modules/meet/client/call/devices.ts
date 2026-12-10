/*
 * Microphones, cameras and speakers (RTC-010). Capture follows the browser's and the system's permission: nothing here
 * turns a device on without the person's own act, and a refusal, a missing device, one in use elsewhere or one
 * unplugged is said as it is. Joining without any device is allowed: the person listens and watches.
 */

import { canCapture, captureSource as captureScreen } from "@open-workspace/client-core/capture";
import type { Captured, LocalChoice, LocalSource } from "./local.ts";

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
  const all = await navigator.mediaDevices?.enumerateDevices?.().catch(() => []) ?? [];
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
export const audioConstraints = (microphone?: string, noiseSuppression = true): MediaTrackConstraints => ({
  ...(microphone ? { deviceId: { exact: microphone } } : {}), echoCancellation: true, noiseSuppression, autoGainControl: true,
});

/** Capture one device so that changing cameras never reopens a stopped microphone. */
export async function capture(constraints: MediaStreamConstraints): Promise<{ stream?: MediaStream; problem?: DeviceProblem }> {
  if (!navigator.mediaDevices?.getUserMedia) return { problem: "unsupported" };
  try {
    return { stream: await navigator.mediaDevices.getUserMedia(constraints) };
  } catch (error) {
    return { problem: problemOf(error) };
  }
}

/** Some audio engines can set processing only when a microphone is opened. Keep the same selected device. */
export async function reopenMicrophone(constraints: MediaTrackConstraints, deviceId: string, value: boolean) {
  const { stream } = await capture({ audio: { ...constraints, deviceId: { exact: deviceId }, noiseSuppression: { exact: value } } });
  return stream?.getAudioTracks()[0];
}

/** Whether this browser can share a screen at all: a phone's cannot. */
export const canShareScreen = () => canCapture();

/**
 * What a call's control asks the browser for (call/local.ts): the microphone, the camera, or a screen with its sound
 * where the capture source offers one. Its picker chooses what is shared, and closing it without choosing is no
 * problem: the person changed their mind.
 */
export async function captureSource(source: LocalSource, choice: LocalChoice, phone: boolean, noiseSuppression = true): Promise<Captured> {
  if (source === "screen") {
    // The workspace's one capture source (CAP-001): the browser's picker here, a shell's own elsewhere.
    const picked = await captureScreen().pick({ purpose: "share", sound: true });
    if ("problem" in picked) return { tracks: {}, ...(picked.problem === "dismissed" ? {} : { problem: picked.problem }) };
    const [screen] = picked.stream.getVideoTracks(), [sound] = picked.stream.getAudioTracks();
    return { tracks: { ...(screen ? { screen } : {}), ...(sound ? { "screen-audio": sound } : {}) } };
  }
  const captured = await capture(source === "microphone" ? { audio: audioConstraints(choice.microphone, noiseSuppression) } : { video: videoConstraints(choice.camera, phone ? choice.facing ?? "user" : undefined) });
  const track = source === "microphone" ? captured.stream?.getAudioTracks()[0] : captured.stream?.getVideoTracks()[0];
  return { tracks: track ? { [source]: track } : {}, ...(captured.problem ? { problem: captured.problem } : {}) };
}

/** Calls `changed` when a device is plugged in or out. */
export function watchDevices(changed: () => void) {
  navigator.mediaDevices?.addEventListener?.("devicechange", changed);
  return () => navigator.mediaDevices?.removeEventListener?.("devicechange", changed);
}
