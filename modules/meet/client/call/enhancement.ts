import { useCallback, useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import {
  DEFAULT_MEET_USER_PREFERENCES,
  type AppearanceTouchUp,
  type MeetUserPreferences,
} from "@open-workspace/core/call-management";
import type { RecordingQuality } from "@open-workspace/core/call-artifacts";
import type { NoisePreference } from "./noise";

/*
 * Client-side audio/video enhancement and persisted Meet device preferences (BP27; S9 & S10):
 * - Studio sound: WebRTC voice processing constraints + optional Web Audio high-pass & dynamics compressor chain.
 * - Video lighting & appearance touch-up: live CSS/Canvas filter applied to preview and self-view tiles.
 * - Persisted via the Meet preferences capabilities with fast localStorage hydration.
 */

const STORAGE_KEY = "ow:meet:media-preferences:v1";

export type MediaPreferencesState = Omit<MeetUserPreferences, "updatedAt">;

function readLocal(): MediaPreferencesState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_MEET_USER_PREFERENCES };
    const parsed = JSON.parse(raw) as Partial<MediaPreferencesState>;
    return {
      noiseSuppression: typeof parsed.noiseSuppression === "boolean" ? parsed.noiseSuppression : DEFAULT_MEET_USER_PREFERENCES.noiseSuppression,
      studioSound: typeof parsed.studioSound === "boolean" ? parsed.studioSound : DEFAULT_MEET_USER_PREFERENCES.studioSound,
      appearanceTouchUp: parsed.appearanceTouchUp === "subtle" || parsed.appearanceTouchUp === "smooth" ? parsed.appearanceTouchUp : "off",
      lightingAdjustment: typeof parsed.lightingAdjustment === "boolean" ? parsed.lightingAdjustment : DEFAULT_MEET_USER_PREFERENCES.lightingAdjustment,
      recordingQuality: parsed.recordingQuality === "high" || parsed.recordingQuality === "screen_hd" ? parsed.recordingQuality : "standard",
    };
  } catch {
    return { ...DEFAULT_MEET_USER_PREFERENCES };
  }
}

function writeLocal(prefs: MediaPreferencesState) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs)); } catch { /* ignore storage quota errors */ }
}

/** Computes the live CSS/Canvas filter string for lighting adjustment and appearance touch-up. */
export function videoFilterOf(appearance: AppearanceTouchUp, lighting: boolean): string | undefined {
  const parts: string[] = [];
  if (lighting) parts.push("brightness(1.16)", "contrast(1.06)");
  if (appearance === "subtle") parts.push("contrast(0.97)", "saturate(1.04)", "blur(0.4px)");
  else if (appearance === "smooth") parts.push("contrast(0.95)", "saturate(1.06)", "blur(0.8px)");
  return parts.length ? parts.join(" ") : undefined;
}

/**
 * Optional Web Audio API studio voice enhancement chain (80Hz high-pass + vocal presence + compressor).
 * Safely degrades to undefined in environments without AudioContext or MediaStreamAudioDestinationNode.
 */
export function createStudioAudioChain(track: MediaStreamTrack): { track: MediaStreamTrack; close(): void } | undefined {
  if (typeof AudioContext === "undefined") return undefined;
  try {
    const ctx = new AudioContext();
    const source = ctx.createMediaStreamSource(new MediaStream([track]));
    const highpass = ctx.createBiquadFilter();
    highpass.type = "highpass";
    highpass.frequency.value = 80;
    const presence = ctx.createBiquadFilter();
    presence.type = "peaking";
    presence.frequency.value = 3200;
    presence.gain.value = 2.5;
    presence.Q.value = 1.2;
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -24;
    compressor.ratio.value = 3;
    const dest = ctx.createMediaStreamDestination();
    source.connect(highpass);
    highpass.connect(presence);
    presence.connect(compressor);
    compressor.connect(dest);
    const processed = dest.stream.getAudioTracks()[0];
    if (!processed) { void ctx.close(); return undefined; }
    return {
      track: processed,
      close() {
        processed.stop();
        source.disconnect();
        void ctx.close().catch(() => undefined);
      },
    };
  } catch {
    return undefined;
  }
}

/** Loads and persists Meet device, enhancement and recording quality preferences via meet.preferences.* capabilities. */
export function useMediaPreferences(noise: NoisePreference) {
  const [prefs, setPrefs] = useState<MediaPreferencesState>(readLocal);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    void callCapability<{ preferences: MeetUserPreferences }>("meet.preferences.get", {}).then(({ preferences }) => {
      if (!active) return;
      const next: MediaPreferencesState = {
        noiseSuppression: preferences.noiseSuppression,
        studioSound: preferences.studioSound,
        appearanceTouchUp: preferences.appearanceTouchUp,
        lightingAdjustment: preferences.lightingAdjustment,
        recordingQuality: preferences.recordingQuality,
      };
      setPrefs(next);
      writeLocal(next);
      // Hydrate initial noise suppression preference when no live track is open yet.
      if (noise.state().preferred !== next.noiseSuppression) {
        void noise.set(next.noiseSuppression);
      }
    }, () => undefined);
    return () => { active = false; };
  }, [noise]);

  const update = useCallback(async (patch: Partial<MediaPreferencesState>) => {
    setPrefs((prev) => {
      const merged = { ...prev, ...patch };
      writeLocal(merged);
      return merged;
    });
    setSaving(true);
    try {
      const { preferences } = await callCapability<{ preferences: MeetUserPreferences }>("meet.preferences.update", patch);
      const next: MediaPreferencesState = {
        noiseSuppression: preferences.noiseSuppression,
        studioSound: preferences.studioSound,
        appearanceTouchUp: preferences.appearanceTouchUp,
        lightingAdjustment: preferences.lightingAdjustment,
        recordingQuality: preferences.recordingQuality,
      };
      setPrefs(next);
      writeLocal(next);
    } catch {
      // Keep local choice if offline or unauthenticated.
    } finally {
      setSaving(false);
    }
  }, []);

  const setRecordingQuality = useCallback((recordingQuality: RecordingQuality) => {
    void update({ recordingQuality });
  }, [update]);

  return { prefs, saving, update, setRecordingQuality };
}
