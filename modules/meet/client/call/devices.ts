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
export const audioConstraints = (microphone?: string): MediaTrackConstraints => ({
  ...(microphone ? { deviceId: { exact: microphone } } : {}), echoCancellation: true, noiseSuppression: true, autoGainControl: true,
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

/** Calls `changed` when a device is plugged in or out. */
export function watchDevices(changed: () => void) {
  navigator.mediaDevices?.addEventListener?.("devicechange", changed);
  return () => navigator.mediaDevices?.removeEventListener?.("devicechange", changed);
}
