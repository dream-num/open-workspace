import type { VoiceState } from "@open-workspace/core/voice";

/*
 * Lightweight in-page coordination between Copilot's voice settings modal and the global VoiceSummon overlay so
 * changing a push-to-talk shortcut takes effect immediately and recording a shortcut never triggers capture.
 */

const configListeners = new Set<(state?: VoiceState) => void>();
let recordingShortcut = false;

export function notifyVoiceConfigChanged(state?: VoiceState): void {
  for (const listener of configListeners) listener(state);
}

export function onVoiceConfigChanged(listener: (state?: VoiceState) => void): () => void {
  configListeners.add(listener);
  return () => configListeners.delete(listener);
}

export function setShortcutRecording(active: boolean): void {
  recordingShortcut = active;
}

export function isShortcutRecording(): boolean {
  return recordingShortcut;
}
