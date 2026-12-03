import type { AgentDelegation } from "@open-workspace/core/agent-delegation";
import type { VoiceFormat } from "@open-workspace/core/agent-voice-service";
import type { AgentSpeechState, CallAgentStage, Caption } from "@open-workspace/core/call-agent";
import type { CallView, ListeningState, ParticipantView } from "@open-workspace/core/call";
import type { ExecutionContext } from "@open-workspace/core/context";
import { token } from "./module.ts";

/*
 * A call's agent session, as the module that carries its audio and the module that thinks reach each other (MA2,
 * MA3; docs/design/agent-host.md, section 4). RTC holds one session per call with an appointed agent, in one worker
 * process under a fenced lease, and with it the stream to the call voice service. Copilot registers the live loop,
 * which RTC runs inside that holding: hearing, captions, whose turn it is, the run and the speech are the loop's, and
 * packets, leases and the media service are RTC's. Neither imports the other, and no audio crosses a machine between
 * them.
 *
 * - A session is handed to the loop when its lease is taken and aborted when it is lost, the agent is stopped or the
 *   call ends. What the loop writes about the call names the session's fence, so that a holder that was replaced
 *   writes nothing.
 * - The loop never names a media object, an address or a key: it is given audio by participant and gives audio back.
 */

/** What is heard on the session's stream: audio of one microphone, or that its voice started or ended. */
export type Heard =
  | { type: "audio"; participant: string; track: string; format: VoiceFormat; payload: Uint8Array; timestamp: number; level?: number; voice: boolean }
  | { type: "voice"; participant: string; track: string; speaking: boolean; at: number }
  /** A microphone was turned on or off, or its participant left: what the loop keeps per speaker starts or ends. */
  | { type: "track"; participant: string; track: string; open: boolean };

/** One utterance on its way into the call. */
export interface SpeechSink {
  readonly utterance: string;
  /** Opus packets, one per call, or PCM in pieces of any length. */
  write(audio: Uint8Array): void;
  /** No more audio follows. Resolves once it was played to its end, or cleared, with how much was played. */
  end(): Promise<{ playedMs: number; interrupted: boolean }>;
  /** Drops what is queued, at once. */
  clear(): Promise<{ playedMs: number }>;
}

export interface CallAgentSession {
  readonly workspace: string;
  readonly call: CallView;
  readonly delegation: AgentDelegation;
  /** The agent's own participant in the call. */
  readonly participant: ParticipantView;
  /** The lease's fencing token: a later holder's is greater. */
  readonly fence: number;
  /** Aborted when the session is no longer this process's: lost, stopped or over. */
  readonly signal: AbortSignal;
  /** The context the agent acts in: its person as the actor, with the agent on it. */
  acting(): Promise<ExecutionContext>;
  /** Whether the room is listened to now, and who turned it on. */
  listening(): ListeningState | undefined;
  /** The format the microphones are heard in from now on: Opus as it is, or PCM where the recognition model streams. */
  hearIn(format: VoiceFormat): Promise<void>;
  /** What is heard, until the session ends. Nothing comes while listening is off. */
  heard(): AsyncIterable<Heard>;
  /** Shows a caption to everyone admitted to the call, and keeps a final one while the call runs. */
  caption(caption: Caption): Promise<void>;
  /** The final captions kept after a position, oldest first: the loop's context after it took a session over. */
  captions(after?: number, limit?: number): Promise<Caption[]>;
  /** Tells the call the agent's speech state. */
  speech(state: AgentSpeechState, utterance?: string): void;
  /** Starts an utterance. Refused while the agent's audio is stopped by a host or its appointment does not let it speak. */
  say(utterance: string, format: VoiceFormat, sampleRate?: number): Promise<SpeechSink>;
  /** Records how long a stage of a turn took, in milliseconds. */
  timed(utterance: string, stage: CallAgentStage, ms: number): void;
}

export interface CallAgentLoop {
  /** Runs for as long as the session is held; returning or throwing gives the session back to be taken again. */
  run(session: CallAgentSession): Promise<void>;
}

/** Something that makes a hosting agent speak without being addressed: a later package's agenda or timer (MA5). */
export interface CallPromptSource {
  /** Unique among sources, starting with its module's id. */
  name: string;
  /** Prompts for the agent of one call, until `signal` aborts. Each is data for a run, never an instruction above its rules. */
  prompts(session: Pick<CallAgentSession, "workspace" | "call" | "delegation">, signal: AbortSignal): AsyncIterable<{ id: string; prompt: string }>;
}

export interface CallAgentLoops {
  /** The one loop sessions are run by: Copilot's. A second registration is refused. */
  register(loop: CallAgentLoop): void;
  prompt(source: CallPromptSource): void;
  /** The sources registered, for the loop to follow. */
  prompts(): CallPromptSource[];
}

/** RTC provides it; Copilot names it under `optional` and registers its loop while it starts. */
export const CALL_AGENT_LOOPS = token<CallAgentLoops>("rtc.agent-loops", "the live loop a call's agent session is run by", "on-use");
