import { reopenMicrophone } from "./devices.ts";

export type OpenMicrophone = (current: () => boolean) => Promise<MediaStreamTrack | undefined>;
export type ReplaceMicrophone = (before: MediaStreamTrack, open: OpenMicrophone) => Promise<MediaStreamTrack | undefined>;

/** A choice made with the microphone off opens nothing. Live changes keep the same input and producer. */
export function createNoisePreference(reopen = reopenMicrophone) {
  let state: { preferred: boolean; pending: boolean; failed?: boolean } = { preferred: true, pending: false };
  const listeners = new Set<() => void>();
  function update(next: typeof state) {
    state = next;
    for (const listener of listeners) listener();
  }
  return {
    state: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
    async set(value: boolean, track?: MediaStreamTrack, replace?: ReplaceMicrophone) {
      if (state.pending) return;
      if (!track) { update({ preferred: value, pending: false }); return; }
      const before = track.getSettings();
      const constraints = track.getConstraints();
      update({ preferred: state.preferred, pending: true });
      try {
        await track.applyConstraints({ ...constraints, noiseSuppression: { exact: value } }).catch(() => undefined);
        if (track.readyState === "ended") { update({ preferred: state.preferred, pending: false }); return; }
        let active: MediaStreamTrack | undefined = track;
        const { deviceId, noiseSuppression } = before;
        if (track.getSettings().noiseSuppression !== value && replace && deviceId && typeof noiseSuppression === "boolean") {
          active = await replace(track, async current => {
            // Chrome can change audio processing only after this input has stopped. If refused, restore it as it was.
            for (const choice of [value, noiseSuppression]) {
              if (!current()) return;
              const next = await reopen(constraints, deviceId, choice);
              if (next && current() && next.getSettings().noiseSuppression === choice) return next;
              next?.stop();
            }
          });
        }
        if (active?.getSettings().noiseSuppression === value) update({ preferred: value, pending: false });
        else update({ preferred: state.preferred, pending: false, failed: true });
      } catch {
        update({ preferred: state.preferred, pending: false, failed: true });
      }
    },
  };
}
export type NoisePreference = ReturnType<typeof createNoisePreference>;

export function noiseAvailable(supported: boolean, track?: MediaStreamTrack) {
  if (!supported || !track) return supported;
  if (track.readyState === "ended" || typeof track.getSettings?.().noiseSuppression !== "boolean") return false;
  const choices = track.getCapabilities?.().noiseSuppression;
  return !choices || choices.includes(false) && choices.includes(true);
}
