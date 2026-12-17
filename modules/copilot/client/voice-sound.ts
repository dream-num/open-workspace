import {
  isSoundChannelEnabled,
  playWorkspaceSound,
  resetSoundEngineForTest,
  setSoundChannelEnabled,
  subscribeSoundChannel,
  warmSoundEngine,
  type WorkspaceSoundId,
} from "@open-workspace/client-core/sound";

/*
 * Copilot quick voice summon acoustic cues, backed by the shared client-core Web Audio
 * synthesizer with an independent device-local preference toggle.
 */

export type VoiceCueKind = "start" | "send" | "cancel";

const CUE_MAP: Record<VoiceCueKind, WorkspaceSoundId> = {
  start: "voice-start",
  send: "voice-send",
  cancel: "voice-cancel",
};

export function isVoiceSoundEnabled(): boolean {
  return isSoundChannelEnabled("voice");
}

export function setVoiceSoundEnabled(next: boolean): void {
  setSoundChannelEnabled("voice", next);
}

export function subscribeVoiceSound(listener: () => void): () => void {
  return subscribeSoundChannel("voice", listener);
}

export function warmVoiceAudio(): void {
  warmSoundEngine("voice");
}

export function playVoiceCue(kind: VoiceCueKind): boolean {
  return playWorkspaceSound(CUE_MAP[kind]);
}

export function resetVoiceAudioState(): void {
  resetSoundEngineForTest();
}
