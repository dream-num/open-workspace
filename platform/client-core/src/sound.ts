/*
 * Unified Web Audio acoustic cue synthesizer for Open Workspace.
 * Ships three built-in sound packs with distinct timbres, harmonic keys, and melodies:
 * - `crystal` (default): C-major airy crystalline chimes with dynamic filter sweeps and studio air.
 * - `marimba`: F-major organic felt-mallet wooden percussion with warm resonant attack.
 * - `rhodes`: D-major silky electric-piano chords with lush chorus warmth.
 *
 * Administrators choose the organization's active pack in Admin > Account > Brand,
 * propagated live to every browser via the root element's sound dataset attribute.
 * Zero external audio assets, zero third-party licenses, zero initial entry-bundle footprint.
 */

export const SOUND_PACKS = ["crystal", "marimba", "rhodes"] as const;
export type SoundPackId = (typeof SOUND_PACKS)[number];
export const DEFAULT_SOUND_PACK: SoundPackId = "crystal";

export type SoundChannel = "voice" | "meet";

export type WorkspaceSoundId =
  | "voice-start"
  | "voice-send"
  | "voice-cancel"
  | "call-ring"
  | "call-ringback"
  | "call-join"
  | "call-leave"
  | "call-peer-join"
  | "call-peer-leave"
  | "call-hand"
  | "call-knock"
  | "call-chat"
  | "call-record-start"
  | "call-record-stop";

export type LoopingSoundId = "call-ring" | "call-ringback";

interface OvertoneSpec {
  ratio: number;
  gain: number;
  decayScale: number;
}

interface PackTimbre {
  wave: OscillatorType;
  overtones: readonly OvertoneSpec[];
  attack: number;
  filterStart: number;
  filterEnd: number;
  detuneCents: number;
  reverbWet: number;
}

interface NoteSpec {
  freq: number;
  freqEnd?: number;
  glide?: number;
  at?: number;
  dur: number;
  gain: number;
  attack?: number;
  wave?: OscillatorType;
  rich?: boolean;
  filterStart?: number;
  filterEnd?: number;
  overtones?: readonly OvertoneSpec[];
}

const MASTER_LEVEL = 0.62;

const PACK_TIMBRES: Record<SoundPackId, PackTimbre> = {
  crystal: {
    wave: "sine",
    overtones: [
      { ratio: 2, gain: 0.16, decayScale: 0.45 },
      { ratio: 3, gain: 0.045, decayScale: 0.25 },
    ],
    attack: 0.011,
    filterStart: 4.4,
    filterEnd: 1.8,
    detuneCents: 2.5,
    reverbWet: 0.15,
  },
  marimba: {
    wave: "sine",
    overtones: [
      { ratio: 4, gain: 0.11, decayScale: 0.15 },
      { ratio: 2, gain: 0.08, decayScale: 0.28 },
    ],
    attack: 0.005,
    filterStart: 2.6,
    filterEnd: 1.15,
    detuneCents: 1.0,
    reverbWet: 0.1,
  },
  rhodes: {
    wave: "triangle",
    overtones: [
      { ratio: 2, gain: 0.22, decayScale: 0.55 },
      { ratio: 3, gain: 0.06, decayScale: 0.35 },
    ],
    attack: 0.016,
    filterStart: 3.0,
    filterEnd: 1.35,
    detuneCents: 4.2,
    reverbWet: 0.19,
  },
};

// Musical pitch table in Hz across C major, F major, and D major families.
const P = {
  C4: 261.63,
  D4: 293.66,
  F4: 349.23,
  Fs4: 369.99,
  G4: 392.0,
  A4: 440.0,
  B4: 493.88,
  C5: 523.25,
  D5: 587.33,
  E5: 659.25,
  F5: 698.46,
  Fs5: 739.99,
  G5: 783.99,
  A5: 880.0,
  Bb5: 932.33,
  B5: 987.77,
  C6: 1046.5,
  Cs6: 1108.73,
  D6: 1174.66,
  E6: 1318.51,
} as const;

const SOUND_CHANNEL: Record<WorkspaceSoundId, SoundChannel> = {
  "voice-start": "voice",
  "voice-send": "voice",
  "voice-cancel": "voice",
  "call-ring": "meet",
  "call-ringback": "meet",
  "call-join": "meet",
  "call-leave": "meet",
  "call-peer-join": "meet",
  "call-peer-leave": "meet",
  "call-hand": "meet",
  "call-knock": "meet",
  "call-chat": "meet",
  "call-record-start": "meet",
  "call-record-stop": "meet",
};

const LOOP_INTERVAL_MS: Record<LoopingSoundId, number> = {
  "call-ring": 2900,
  "call-ringback": 2800,
};

// Pack 1: Crystal (C major — airy, bright Google Meet / Gemini acoustic style).
const CRYSTAL_SCORES: Record<WorkspaceSoundId, readonly NoteSpec[]> = {
  "voice-start": [
    { freq: P.D5, at: 0, dur: 0.135, gain: 0.12 },
    { freq: P.A5, at: 0.055, dur: 0.22, gain: 0.145, rich: true },
    { freq: P.E6, at: 0.065, dur: 0.15, gain: 0.03, wave: "sine", overtones: [] },
  ],
  "voice-send": [
    { freq: P.G4, at: 0, dur: 0.28, gain: 0.065, wave: "sine", overtones: [] },
    { freq: P.G5, at: 0, dur: 0.125, gain: 0.115 },
    { freq: P.B5, at: 0.05, dur: 0.145, gain: 0.125 },
    { freq: P.D6, at: 0.1, dur: 0.26, gain: 0.14, rich: true },
  ],
  "voice-cancel": [
    { freq: P.E5, at: 0, dur: 0.115, gain: 0.095, filterStart: 2.4 },
    { freq: P.B4, at: 0.06, dur: 0.18, gain: 0.085, filterStart: 2.0 },
  ],
  "call-ring": [
    { freq: P.C4, at: 0, dur: 0.72, gain: 0.075, wave: "sine", overtones: [] },
    { freq: P.C5, at: 0, dur: 0.34, gain: 0.13 },
    { freq: P.E5, at: 0.11, dur: 0.36, gain: 0.14 },
    { freq: P.G5, at: 0.22, dur: 0.4, gain: 0.15, rich: true },
    { freq: P.B5, at: 0.34, dur: 0.56, gain: 0.13, rich: true },
    { freq: P.E5, at: 0.96, dur: 0.3, gain: 0.11 },
    { freq: P.G5, at: 1.07, dur: 0.34, gain: 0.13 },
    { freq: P.C6, at: 1.18, dur: 0.62, gain: 0.14, rich: true },
  ],
  "call-ringback": [
    { freq: P.G4, at: 0, dur: 0.75, gain: 0.085, attack: 0.09, wave: "sine", filterStart: 1.8, filterEnd: 1.2, overtones: [] },
    { freq: P.B4, at: 0, dur: 0.75, gain: 0.058, attack: 0.11, wave: "sine", filterStart: 1.8, filterEnd: 1.2, overtones: [] },
    { freq: P.D5, at: 0.04, dur: 0.62, gain: 0.032, attack: 0.12, wave: "sine", filterStart: 1.8, filterEnd: 1.2, overtones: [] },
  ],
  "call-join": [
    { freq: P.C4, at: 0, dur: 0.52, gain: 0.085, wave: "sine", overtones: [] },
    { freq: P.C5, at: 0, dur: 0.22, gain: 0.13 },
    { freq: P.E5, at: 0.085, dur: 0.26, gain: 0.14 },
    { freq: P.G5, at: 0.17, dur: 0.44, gain: 0.165, rich: true },
    { freq: P.C6, at: 0.18, dur: 0.36, gain: 0.05, wave: "sine", overtones: [] },
  ],
  "call-leave": [
    { freq: P.G5, at: 0, dur: 0.16, gain: 0.13 },
    { freq: P.E5, at: 0.08, dur: 0.18, gain: 0.13 },
    { freq: P.C5, at: 0.16, dur: 0.34, gain: 0.14, rich: true },
    { freq: P.C4, at: 0.16, dur: 0.36, gain: 0.075, wave: "sine", overtones: [] },
  ],
  "call-peer-join": [
    { freq: P.E5, at: 0, dur: 0.11, gain: 0.1 },
    { freq: P.G5, at: 0.065, dur: 0.2, gain: 0.12 },
  ],
  "call-peer-leave": [
    { freq: P.G5, at: 0, dur: 0.1, gain: 0.095, filterStart: 2.6 },
    { freq: P.D5, at: 0.065, dur: 0.19, gain: 0.105, filterStart: 2.1 },
  ],
  "call-hand": [
    { freq: P.C5, at: 0, dur: 0.1, gain: 0.11 },
    { freq: P.F5, at: 0.065, dur: 0.11, gain: 0.13 },
    { freq: P.A5, at: 0.13, dur: 0.24, gain: 0.145, rich: true },
  ],
  "call-knock": [
    {
      freq: 420, freqEnd: 290, glide: 0.032, at: 0, dur: 0.075, gain: 0.2,
      attack: 0.003, wave: "sine", filterStart: 2.2, filterEnd: 1.0,
      overtones: [{ ratio: 2.75, gain: 0.12, decayScale: 0.28 }],
    },
    {
      freq: 480, freqEnd: 340, glide: 0.032, at: 0.145, dur: 0.075, gain: 0.23,
      attack: 0.003, wave: "sine", filterStart: 2.2, filterEnd: 1.0,
      overtones: [{ ratio: 2.75, gain: 0.12, decayScale: 0.28 }],
    },
  ],
  "call-chat": [
    {
      freq: 620, freqEnd: 940, glide: 0.048, at: 0, dur: 0.14, gain: 0.13,
      attack: 0.005, wave: "sine", filterStart: 3.5, filterEnd: 2.0,
      overtones: [{ ratio: 2, gain: 0.1, decayScale: 0.35 }],
    },
  ],
  "call-record-start": [
    { freq: P.F4, at: 0, dur: 0.22, gain: 0.13, filterStart: 2.4 },
    { freq: P.C5, at: 0.11, dur: 0.36, gain: 0.15, rich: true, filterStart: 2.8 },
    { freq: P.A5, at: 0.12, dur: 0.26, gain: 0.036, wave: "sine", overtones: [] },
  ],
  "call-record-stop": [
    { freq: P.C5, at: 0, dur: 0.18, gain: 0.13, filterStart: 2.5 },
    { freq: P.F4, at: 0.11, dur: 0.32, gain: 0.14, rich: true, filterStart: 2.2 },
  ],
};

// Pack 2: Marimba (F major pentatonic — organic wooden mallet melodies, crisp and warm).
const MARIMBA_SCORES: Record<WorkspaceSoundId, readonly NoteSpec[]> = {
  "voice-start": [
    { freq: P.F5, at: 0, dur: 0.11, gain: 0.145 },
    { freq: P.C6, at: 0.055, dur: 0.19, gain: 0.155 },
  ],
  "voice-send": [
    { freq: P.F4, at: 0, dur: 0.2, gain: 0.085, overtones: [] },
    { freq: P.F5, at: 0, dur: 0.1, gain: 0.13 },
    { freq: P.A5, at: 0.055, dur: 0.11, gain: 0.14 },
    { freq: P.C6, at: 0.11, dur: 0.22, gain: 0.16 },
  ],
  "voice-cancel": [
    { freq: P.A5, at: 0, dur: 0.095, gain: 0.11 },
    { freq: P.F5, at: 0.06, dur: 0.15, gain: 0.105 },
  ],
  "call-ring": [
    // Syncopated warm wooden F6/9 marimba motif.
    { freq: P.F4, at: 0, dur: 0.45, gain: 0.09, overtones: [] },
    { freq: P.F5, at: 0, dur: 0.17, gain: 0.15 },
    { freq: P.A5, at: 0.12, dur: 0.17, gain: 0.155 },
    { freq: P.C6, at: 0.24, dur: 0.2, gain: 0.16 },
    { freq: P.A5, at: 0.38, dur: 0.15, gain: 0.13 },
    { freq: P.D6, at: 0.5, dur: 0.34, gain: 0.16 },
    { freq: P.C6, at: 1.04, dur: 0.18, gain: 0.14 },
    { freq: P.A5, at: 1.16, dur: 0.18, gain: 0.14 },
    { freq: P.F5, at: 1.28, dur: 0.36, gain: 0.15 },
  ],
  "call-ringback": [
    { freq: P.F4, at: 0, dur: 0.65, gain: 0.095, attack: 0.07, filterStart: 1.7, filterEnd: 1.1, overtones: [] },
    { freq: P.A4, at: 0.02, dur: 0.63, gain: 0.065, attack: 0.09, filterStart: 1.7, filterEnd: 1.1, overtones: [] },
  ],
  "call-join": [
    { freq: P.F4, at: 0, dur: 0.38, gain: 0.1, overtones: [] },
    { freq: P.F5, at: 0, dur: 0.12, gain: 0.135 },
    { freq: P.G5, at: 0.065, dur: 0.12, gain: 0.14 },
    { freq: P.A5, at: 0.13, dur: 0.14, gain: 0.15 },
    { freq: P.C6, at: 0.2, dur: 0.34, gain: 0.17 },
  ],
  "call-leave": [
    { freq: P.C6, at: 0, dur: 0.12, gain: 0.14 },
    { freq: P.A5, at: 0.075, dur: 0.14, gain: 0.14 },
    { freq: P.F5, at: 0.15, dur: 0.28, gain: 0.15 },
    { freq: P.F4, at: 0.15, dur: 0.3, gain: 0.095, overtones: [] },
  ],
  "call-peer-join": [
    { freq: P.A5, at: 0, dur: 0.095, gain: 0.12 },
    { freq: P.C6, at: 0.065, dur: 0.17, gain: 0.135 },
  ],
  "call-peer-leave": [
    { freq: P.C6, at: 0, dur: 0.095, gain: 0.11 },
    { freq: P.G5, at: 0.065, dur: 0.17, gain: 0.12 },
  ],
  "call-hand": [
    { freq: P.F5, at: 0, dur: 0.09, gain: 0.13 },
    { freq: P.Bb5, at: 0.065, dur: 0.1, gain: 0.14 },
    { freq: P.D6, at: 0.13, dur: 0.21, gain: 0.16 },
  ],
  "call-knock": [
    {
      freq: 340, freqEnd: 230, glide: 0.03, at: 0, dur: 0.075, gain: 0.22,
      attack: 0.003, filterStart: 2.1, filterEnd: 1.0,
      overtones: [{ ratio: 3.1, gain: 0.13, decayScale: 0.22 }],
    },
    {
      freq: 390, freqEnd: 270, glide: 0.03, at: 0.15, dur: 0.075, gain: 0.24,
      attack: 0.003, filterStart: 2.1, filterEnd: 1.0,
      overtones: [{ ratio: 3.1, gain: 0.13, decayScale: 0.22 }],
    },
  ],
  "call-chat": [
    { freq: P.F5, at: 0, dur: 0.065, gain: 0.125 },
    { freq: P.A5, at: 0.045, dur: 0.11, gain: 0.135 },
  ],
  "call-record-start": [
    { freq: P.D5, at: 0, dur: 0.16, gain: 0.145 },
    { freq: P.A5, at: 0.11, dur: 0.28, gain: 0.16 },
  ],
  "call-record-stop": [
    { freq: P.A5, at: 0, dur: 0.14, gain: 0.14 },
    { freq: P.D5, at: 0.11, dur: 0.26, gain: 0.15 },
  ],
};

// Pack 3: Warm Rhodes (D major / Major-9th — smooth electric-piano chord melodies).
const RHODES_SCORES: Record<WorkspaceSoundId, readonly NoteSpec[]> = {
  "voice-start": [
    { freq: P.E5, at: 0, dur: 0.12, gain: 0.105 },
    { freq: P.Fs5, at: 0.045, dur: 0.16, gain: 0.12 },
    { freq: P.A5, at: 0.09, dur: 0.26, gain: 0.135, rich: true },
  ],
  "voice-send": [
    { freq: P.D4, at: 0, dur: 0.38, gain: 0.08, wave: "sine", overtones: [] },
    { freq: P.Fs5, at: 0, dur: 0.18, gain: 0.11 },
    { freq: P.A5, at: 0.055, dur: 0.22, gain: 0.12 },
    { freq: P.Cs6, at: 0.11, dur: 0.24, gain: 0.115 },
    { freq: P.D6, at: 0.16, dur: 0.34, gain: 0.13, rich: true },
  ],
  "voice-cancel": [
    { freq: P.Fs5, at: 0, dur: 0.15, gain: 0.095 },
    { freq: P.D5, at: 0.075, dur: 0.22, gain: 0.09, rich: true },
  ],
  "call-ring": [
    // Smooth Dmaj9 electric piano two-chord motif.
    { freq: P.D4, at: 0, dur: 0.78, gain: 0.085, wave: "sine", overtones: [] },
    { freq: P.D5, at: 0, dur: 0.48, gain: 0.11, rich: true },
    { freq: P.Fs5, at: 0.05, dur: 0.48, gain: 0.12, rich: true },
    { freq: P.A5, at: 0.1, dur: 0.52, gain: 0.125, rich: true },
    { freq: P.E5, at: 0.52, dur: 0.46, gain: 0.105 },
    { freq: P.A5, at: 0.57, dur: 0.48, gain: 0.115 },
    { freq: P.Cs6, at: 0.62, dur: 0.56, gain: 0.12, rich: true },
    { freq: P.Fs5, at: 1.18, dur: 0.34, gain: 0.105 },
    { freq: P.A5, at: 1.28, dur: 0.38, gain: 0.115 },
    { freq: P.D6, at: 1.38, dur: 0.64, gain: 0.13, rich: true },
  ],
  "call-ringback": [
    { freq: P.D4, at: 0, dur: 0.82, gain: 0.085, attack: 0.1, wave: "sine", filterStart: 1.9, filterEnd: 1.2, overtones: [] },
    { freq: P.Fs4, at: 0.02, dur: 0.8, gain: 0.065, attack: 0.12, wave: "sine", filterStart: 1.9, filterEnd: 1.2, overtones: [] },
    { freq: P.A4, at: 0.05, dur: 0.76, gain: 0.048, attack: 0.14, wave: "sine", filterStart: 1.9, filterEnd: 1.2, overtones: [] },
  ],
  "call-join": [
    { freq: P.D4, at: 0, dur: 0.62, gain: 0.09, wave: "sine", overtones: [] },
    { freq: P.Fs5, at: 0, dur: 0.28, gain: 0.115 },
    { freq: P.A5, at: 0.09, dur: 0.34, gain: 0.125, rich: true },
    { freq: P.D6, at: 0.18, dur: 0.5, gain: 0.14, rich: true },
  ],
  "call-leave": [
    { freq: P.A5, at: 0, dur: 0.2, gain: 0.115 },
    { freq: P.Fs5, at: 0.095, dur: 0.24, gain: 0.115 },
    { freq: P.D5, at: 0.19, dur: 0.42, gain: 0.13, rich: true },
    { freq: P.D4, at: 0.19, dur: 0.46, gain: 0.085, wave: "sine", overtones: [] },
  ],
  "call-peer-join": [
    { freq: P.Fs5, at: 0, dur: 0.14, gain: 0.095 },
    { freq: P.A5, at: 0.075, dur: 0.24, gain: 0.115, rich: true },
  ],
  "call-peer-leave": [
    { freq: P.A5, at: 0, dur: 0.13, gain: 0.09 },
    { freq: P.E5, at: 0.075, dur: 0.23, gain: 0.1, rich: true },
  ],
  "call-hand": [
    { freq: P.D5, at: 0, dur: 0.13, gain: 0.1 },
    { freq: P.G5, at: 0.075, dur: 0.15, gain: 0.115 },
    { freq: P.B5, at: 0.15, dur: 0.3, gain: 0.13, rich: true },
  ],
  "call-knock": [
    {
      freq: 370, freqEnd: 260, glide: 0.035, at: 0, dur: 0.085, gain: 0.19,
      attack: 0.004, wave: "sine", filterStart: 2.0, filterEnd: 1.0,
      overtones: [{ ratio: 2.5, gain: 0.11, decayScale: 0.28 }],
    },
    {
      freq: 440, freqEnd: 310, glide: 0.035, at: 0.15, dur: 0.085, gain: 0.21,
      attack: 0.004, wave: "sine", filterStart: 2.0, filterEnd: 1.0,
      overtones: [{ ratio: 2.5, gain: 0.11, decayScale: 0.28 }],
    },
  ],
  "call-chat": [
    { freq: P.A5, at: 0, dur: 0.09, gain: 0.1 },
    { freq: P.D6, at: 0.05, dur: 0.17, gain: 0.115, rich: true },
  ],
  "call-record-start": [
    { freq: P.G4, at: 0, dur: 0.26, gain: 0.115 },
    { freq: P.D5, at: 0.12, dur: 0.4, gain: 0.135, rich: true },
    { freq: P.Fs5, at: 0.14, dur: 0.3, gain: 0.05, wave: "sine", overtones: [] },
  ],
  "call-record-stop": [
    { freq: P.D5, at: 0, dur: 0.22, gain: 0.115 },
    { freq: P.G4, at: 0.12, dur: 0.36, gain: 0.125, rich: true },
  ],
};

const PACK_SCORES: Record<SoundPackId, Record<WorkspaceSoundId, readonly NoteSpec[]>> = {
  crystal: CRYSTAL_SCORES,
  marimba: MARIMBA_SCORES,
  rhodes: RHODES_SCORES,
};

export function normalizeSoundPack(value: unknown): SoundPackId {
  return value === "marimba" || value === "rhodes" || value === "crystal" ? value : DEFAULT_SOUND_PACK;
}

/** Returns the active organization sound pack written onto `document.documentElement.dataset.sound` by `applyBrand`. */
export function getActiveSoundPack(): SoundPackId {
  if (typeof document === "undefined") return DEFAULT_SOUND_PACK;
  return normalizeSoundPack(document.documentElement?.dataset?.sound);
}

const STORAGE_KEYS: Record<SoundChannel, string> = {
  voice: "ow.copilot.voiceSummonSound",
  meet: "ow.meet.sounds",
};

const channelListeners: Record<SoundChannel, Set<() => void>> = {
  voice: new Set(),
  meet: new Set(),
};

function readChannelPreference(channel: SoundChannel): boolean {
  try {
    if (typeof localStorage === "undefined") return true;
    return localStorage.getItem(STORAGE_KEYS[channel]) !== "off";
  } catch {
    return true;
  }
}

const channelEnabled: Record<SoundChannel, boolean> = {
  voice: readChannelPreference("voice"),
  meet: readChannelPreference("meet"),
};

interface AudioRig {
  context: AudioContext;
  dryBus: AudioNode;
  wetBus?: AudioNode;
  wetReturn?: GainNode;
}

let sharedRig: AudioRig | undefined;

export function isSoundChannelEnabled(channel: SoundChannel): boolean {
  return channelEnabled[channel];
}

export function setSoundChannelEnabled(channel: SoundChannel, enabled: boolean): void {
  const normalized = Boolean(enabled);
  if (channelEnabled[channel] === normalized) return;
  channelEnabled[channel] = normalized;
  try {
    if (typeof localStorage !== "undefined") {
      if (normalized) localStorage.removeItem(STORAGE_KEYS[channel]);
      else localStorage.setItem(STORAGE_KEYS[channel], "off");
    }
  } catch {
    // Ignore storage failures in restricted browsing contexts.
  }
  for (const listener of channelListeners[channel]) listener();
}

export function subscribeSoundChannel(channel: SoundChannel, listener: () => void): () => void {
  channelListeners[channel].add(listener);
  return () => { channelListeners[channel].delete(listener); };
}

function resolveAudioContextCtor(): (new () => AudioContext) | undefined {
  const host = globalThis as unknown as {
    AudioContext?: new () => AudioContext;
    webkitAudioContext?: new () => AudioContext;
  };
  return host.AudioContext ?? host.webkitAudioContext;
}

function ensureRig(): AudioRig | undefined {
  if (sharedRig && sharedRig.context.state !== "closed") return sharedRig;
  const Ctor = resolveAudioContextCtor();
  if (!Ctor) return undefined;
  try {
    const context = new Ctor();
    const canProcess = typeof context.createBiquadFilter === "function"
      && typeof context.createDelay === "function"
      && typeof context.createDynamicsCompressor === "function";

    if (!canProcess) {
      sharedRig = { context, dryBus: context.destination };
      return sharedRig;
    }

    const compressor = context.createDynamicsCompressor();
    compressor.threshold.value = -16;
    compressor.ratio.value = 3;

    const master = context.createGain();
    master.gain.value = MASTER_LEVEL;

    const dryBus = context.createGain();
    dryBus.gain.value = 1;

    // Dual prime-ms filtered feedback taps for subtle studio room air.
    const wetBus = context.createGain();
    const wetReturn = context.createGain();
    wetReturn.gain.value = PACK_TIMBRES[DEFAULT_SOUND_PACK].reverbWet;

    const delayA = context.createDelay(0.2);
    delayA.delayTime.value = 0.029;
    const delayB = context.createDelay(0.2);
    delayB.delayTime.value = 0.047;
    const damp = context.createBiquadFilter();
    damp.type = "lowpass";
    damp.frequency.value = 2700;
    const feedback = context.createGain();
    feedback.gain.value = 0.28;

    wetBus.connect(delayA);
    delayA.connect(delayB);
    delayB.connect(damp);
    damp.connect(feedback);
    feedback.connect(delayA);
    delayA.connect(wetReturn);
    damp.connect(wetReturn);

    dryBus.connect(compressor);
    wetReturn.connect(compressor);
    compressor.connect(master);
    master.connect(context.destination);

    sharedRig = { context, dryBus, wetBus, wetReturn };
    return sharedRig;
  } catch {
    return undefined;
  }
}

function scheduleNote(rig: AudioRig, note: NoteSpec, timbre: PackTimbre): void {
  const { context, dryBus, wetBus } = rig;
  const start = context.currentTime + 0.006 + (note.at ?? 0);
  const stop = start + note.dur;
  const attack = note.attack ?? timbre.attack;
  const wave = note.wave ?? timbre.wave;

  const envelope = context.createGain();
  envelope.gain.setValueAtTime(0.0001, start);
  envelope.gain.linearRampToValueAtTime(note.gain, start + attack);
  envelope.gain.exponentialRampToValueAtTime(0.0001, stop);

  let voiceTarget: AudioNode = envelope;
  if (typeof context.createBiquadFilter === "function") {
    const filter = context.createBiquadFilter();
    filter.type = "lowpass";
    filter.Q.value = 0.9;
    const fStart = Math.min(9000, note.freq * (note.filterStart ?? timbre.filterStart));
    const fEnd = Math.max(320, note.freq * (note.filterEnd ?? timbre.filterEnd));
    filter.frequency.setValueAtTime(fStart, start);
    filter.frequency.exponentialRampToValueAtTime(fEnd, stop);
    filter.connect(envelope);
    voiceTarget = filter;
  }

  envelope.connect(dryBus);
  if (wetBus) envelope.connect(wetBus);

  const detunes = note.rich ? [-timbre.detuneCents, timbre.detuneCents] : [0];
  for (const cents of detunes) {
    const osc = context.createOscillator();
    osc.type = wave;
    if (osc.detune && typeof osc.detune.value === "number") osc.detune.value = cents;
    osc.frequency.setValueAtTime(note.freq, start);
    if (note.freqEnd && note.freqEnd !== note.freq && typeof osc.frequency.exponentialRampToValueAtTime === "function") {
      osc.frequency.exponentialRampToValueAtTime(note.freqEnd, start + (note.glide ?? note.dur * 0.5));
    }
    if (detunes.length > 1) {
      const split = context.createGain();
      if (split.gain && typeof split.gain.value === "number") split.gain.value = 1 / detunes.length;
      osc.connect(split);
      split.connect(voiceTarget);
    } else {
      osc.connect(voiceTarget);
    }
    osc.start(start);
    osc.stop(stop + 0.025);
  }

  const overtones = note.overtones ?? timbre.overtones;
  for (const overtone of overtones) {
    const ovFreq = note.freq * overtone.ratio;
    if (ovFreq > 11000) continue;
    const ovDur = Math.max(0.035, note.dur * overtone.decayScale);
    const osc = context.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(ovFreq, start);
    if (note.freqEnd && note.freqEnd !== note.freq && typeof osc.frequency.exponentialRampToValueAtTime === "function") {
      osc.frequency.exponentialRampToValueAtTime(note.freqEnd * overtone.ratio, start + (note.glide ?? ovDur));
    }
    const ovGain = context.createGain();
    ovGain.gain.setValueAtTime(0.0001, start);
    ovGain.gain.linearRampToValueAtTime(note.gain * overtone.gain, start + Math.min(attack, 0.008));
    ovGain.gain.exponentialRampToValueAtTime(0.0001, start + ovDur);
    osc.connect(ovGain);
    ovGain.connect(dryBus);
    osc.start(start);
    osc.stop(start + ovDur + 0.02);
  }
}

function scheduleScore(rig: AudioRig, id: WorkspaceSoundId, pack: SoundPackId): void {
  const timbre = PACK_TIMBRES[pack];
  if (rig.wetReturn && typeof rig.wetReturn.gain.setValueAtTime === "function") {
    rig.wetReturn.gain.setValueAtTime(timbre.reverbWet, rig.context.currentTime);
  }
  for (const note of PACK_SCORES[pack][id]) scheduleNote(rig, note, timbre);
}

/**
 * Unlocks the shared AudioContext inside an active user gesture so subsequent cues play with zero latency.
 */
export function warmSoundEngine(channel?: SoundChannel): void {
  if (channel && !channelEnabled[channel]) return;
  const rig = ensureRig();
  if (!rig || rig.context.state === "running") return;
  void rig.context.resume?.().catch(() => undefined);
}

/**
 * Plays a workspace acoustic cue if its channel is enabled (or always when `packOverride` is given for Admin preview).
 * Returns true if the cue was scheduled or queued for immediate playback on resume.
 */
export function playWorkspaceSound(id: WorkspaceSoundId, packOverride?: SoundPackId): boolean {
  const channel = SOUND_CHANNEL[id];
  if (!packOverride && !channelEnabled[channel]) return false;
  const pack = packOverride ? normalizeSoundPack(packOverride) : getActiveSoundPack();
  const rig = ensureRig();
  if (!rig) return false;
  try {
    if (rig.context.state === "running") {
      scheduleScore(rig, id, pack);
      return true;
    }
    if (typeof rig.context.resume === "function") {
      void rig.context.resume().then(() => {
        if (rig.context.state === "running" && (packOverride || channelEnabled[channel])) {
          scheduleScore(rig, id, pack);
        }
      }, () => undefined);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Plays a looping acoustic cue (such as an incoming ringtone or outgoing ringback) until the returned
 * stop function is invoked. Respects live mute toggles and unlocks cleanly if autoplay initially blocked.
 */
export function startWorkspaceSoundLoop(id: LoopingSoundId, packOverride?: SoundPackId): () => void {
  const channel = SOUND_CHANNEL[id];
  let stopped = false;
  let playedSinceUnlock = false;

  const beat = () => {
    if (stopped || (!packOverride && !channelEnabled[channel])) return;
    const pack = packOverride ? normalizeSoundPack(packOverride) : getActiveSoundPack();
    const rig = ensureRig();
    if (!rig) return;
    try {
      if (rig.context.state === "running") {
        playedSinceUnlock = true;
        scheduleScore(rig, id, pack);
      } else if (typeof rig.context.resume === "function") {
        void rig.context.resume().then(() => {
          if (!stopped && !playedSinceUnlock && rig.context.state === "running" && (packOverride || channelEnabled[channel])) {
            playedSinceUnlock = true;
            scheduleScore(rig, id, pack);
          }
        }, () => undefined);
      }
    } catch {
      // Never block call UI if audio hardware is unavailable.
    }
  };

  beat();
  const timer = setInterval(beat, LOOP_INTERVAL_MS[id]);

  // If the browser suspended autoplay on arrival, resume on the first gesture while still ringing.
  const unlock = () => {
    if (stopped || playedSinceUnlock) return;
    beat();
  };
  if (typeof window !== "undefined") {
    window.addEventListener("pointerdown", unlock, { passive: true });
    window.addEventListener("keydown", unlock, { passive: true });
  }

  return () => {
    stopped = true;
    clearInterval(timer);
    if (typeof window !== "undefined") {
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
    }
  };
}

/** Resets audio engine and preference caches for deterministic unit tests. */
export function resetSoundEngineForTest(): void {
  if (sharedRig && typeof sharedRig.context.close === "function") {
    void sharedRig.context.close().catch(() => undefined);
  }
  sharedRig = undefined;
  channelEnabled.voice = readChannelPreference("voice");
  channelEnabled.meet = readChannelPreference("meet");
}
