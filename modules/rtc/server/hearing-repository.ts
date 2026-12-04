import type { Caption } from "@open-workspace/core/call-agent";
import type { VoiceFormat } from "@open-workspace/core/call-voice-service";

/*
 * What RTC keeps of a call's hearing (MA2; docs/design/agent-host.md, section 7): who reads captions, which agents
 * hear the room, and the final captions while the call runs. Audio is kept nowhere. All of it goes when the call
 * ends: nothing here is a record of the meeting, which is the kept transcript's (AGH-114).
 */

/** A participant who turned captions on for their own devices (AGH-113). One row per participant and call. */
export interface CaptionReaderRecord {
  workspace: string;
  call: string;
  participant: string;
  user: string;
  since: number;
}

/** An agent that hears the room, shown to everyone in the call (AGH-110, AGH-111, AGH-191). One row per agent's participant. */
export interface ListeningRecord {
  workspace: string;
  call: string;
  /** The agent's participant. */
  participant: string;
  delegation: string;
  /** Who turned hearing on: the host, or the agent's own person for an attending agent. */
  by: string;
  since: number;
  /** The live transcript is kept as the host's while this holds (AGH-114). */
  notes: boolean;
}

/** One final caption, kept while the call runs (AGH-114): for `meet.captions.list` and for the agent after a takeover. */
export interface CaptionRecord extends Caption {
  workspace: string;
  call: string;
  /** Its place in the call, rising by one from 1. */
  position: number;
  final: true;
}

/**
 * An utterance handed to the holder of a call's voice session (MA3, migration 334): written when an utterance is
 * asked for on a machine that does not hold the session (or tracked while playing), cleared of audio bytes as soon as
 * the holder claims it, and deleted when the call ends. Audio is never kept after playing (AGH-114).
 */
export interface VoiceUtteranceRecord {
  workspace: string;
  call: string;
  id: string;
  delegation: string;
  participant: string;
  text?: string;
  language?: string;
  format: VoiceFormat;
  sampleRate?: number;
  /** Temporary base64 audio for cross-machine handoff only; cleared to `undefined` immediately when claimed. */
  audioBase64?: string;
  interrupt: boolean;
  state: "queued" | "playing" | "done" | "interrupted" | "cancelled";
  interrupted?: "voice" | "held" | "stopped" | "replaced";
  playedMs: number;
  createdAt: number;
  updatedAt: number;
}

/** A participant's own live caption translation language and spoken interpretation toggle (MA11; AGH-195 to AGH-197). */
export interface CaptionPreferenceRecord {
  workspace: string;
  call: string;
  participant: string;
  user: string;
  /** Target BCP 47 language tag, or `undefined` when reading captions in their original language. */
  language?: string;
  /** Whether private spoken interpretation audio is enabled for this participant alone. */
  interpretation: boolean;
  updatedAt: number;
}

/** A per-(call, caption, targetLanguage) translated caption cached while the call runs (MA11 deduplication). */
export interface CaptionTranslationRecord {
  workspace: string;
  call: string;
  captionId: string;
  targetLanguage: string;
  sourceLanguage?: string;
  text: string;
  createdAt: number;
}

export interface RtcHearingRepository {
  captionReaders(workspace: string, call: string): Promise<CaptionReaderRecord[]>;
  putCaptionReader(reader: CaptionReaderRecord): Promise<void>;
  removeCaptionReader(workspace: string, call: string, participant: string): Promise<void>;

  captionPreferences(workspace: string, call: string): Promise<CaptionPreferenceRecord[]>;
  captionPreference(workspace: string, call: string, participant: string): Promise<CaptionPreferenceRecord | undefined>;
  putCaptionPreference(preference: CaptionPreferenceRecord): Promise<void>;

  captionTranslation(workspace: string, call: string, captionId: string, targetLanguage: string): Promise<CaptionTranslationRecord | undefined>;
  putCaptionTranslation(translation: CaptionTranslationRecord): Promise<void>;

  listening(workspace: string, call: string): Promise<ListeningRecord[]>;
  putListening(listening: ListeningRecord): Promise<void>;
  removeListening(workspace: string, call: string, participant: string): Promise<void>;

  /** The final captions after a position, oldest first, of those that started at or after `since`. */
  captions(workspace: string, call: string, after: number, limit: number, since?: number): Promise<CaptionRecord[]>;
  /** The caption of this id, for a final caption given twice. */
  caption(workspace: string, call: string, id: string): Promise<CaptionRecord | undefined>;
  /** The highest position kept in the call, 0 before any. */
  lastCaptionPosition(workspace: string, call: string): Promise<number>;
  /** Keeps a final caption at its position. Inside a transaction that read the last position. */
  putCaption(caption: CaptionRecord): Promise<void>;

  /** Utterances handed to the voice session's holder (MA3, migration 334). */
  putVoiceUtterance(utterance: VoiceUtteranceRecord): Promise<void>;
  voiceUtterance(workspace: string, call: string, id: string): Promise<VoiceUtteranceRecord | undefined>;
  queuedVoiceUtterances(workspace: string, call: string): Promise<VoiceUtteranceRecord[]>;

  /** Forgets a call's captions, its readers, its listening and its handed-over utterances: the call is over. */
  forgetHearing(workspace: string, call: string): Promise<void>;
  /** Calls that are over and still have something of their hearing kept, of every organization: what the sweep forgets. */
  heardCallsOver(limit: number): Promise<{ workspace: string; call: string }[]>;
}
