import type { AgentDelegation } from "@open-workspace/core/agent-delegation";
import type { AgentParticipant, CallView, ListeningState, ParticipantView } from "@open-workspace/core/call";
import type { AgentState, CallAgentStage, Caption } from "@open-workspace/core/call-agent";
import type { VoiceFormat } from "@open-workspace/core/call-voice-service";
import type { ExecutionContext } from "@open-workspace/core/context";
import { token } from "./module.ts";

/*
 * A call's agent and its voice session, as the modules that have a part in them reach each other (MA1 to MA3;
 * requirements-agent-host, AGH-100 to AGH-125; docs/design/agent-host.md, sections 2 and 4). RTC keeps the agent's
 * participant and endpoint, and holds one voice session per call that is heard or spoken into, in one worker process
 * under a fenced lease, with the stream to the call voice service. Meet keeps the appointment and offers its
 * capabilities; the transcription module turns what is heard into captions; Copilot runs the agent on the captions.
 * None imports another, and inside the holding no audio or text crosses a machine between them.
 *
 * - RTC never calls a model, and Copilot never touches audio: it reads captions and says text through
 *   `meet.agent.say`, a capability like its other acts.
 * - A session is handed to its parts when its lease is taken and aborted when it is lost, hearing and speech both end,
 *   or the call does. What a part writes about the call goes through the session, which names its fence, so that a
 *   holder that was replaced writes nothing.
 * - No part names a media object, an address or a key: audio comes by participant and goes back as an utterance.
 */

/** The agent's place in a call, which Meet asks of RTC when an appointment starts, changes and ends (MA1). */
export interface CallAgents {
  /**
   * Makes the agent a participant of the call with an endpoint the server holds, as a co-host for this call and the
   * appointment's time (AGH-100, AGH-103, AGH-104), or answers the one it has. The appointer was checked by the caller.
   */
  join(context: ExecutionContext, call: string, delegation: AgentDelegation, agent: AgentParticipant & { id: string; name: string }): Promise<ParticipantView>;
  /** Ends the agent's part in the call: its endpoint, its voice and, where nobody else needs them, its exits. Leaving twice leaves once. */
  leave(workspace: string, call: string, delegation: string): Promise<void>;
  /** Turns hearing of the room on or off for the call's agent; everyone in the call is told (AGH-110, AGH-111). */
  listening(context: ExecutionContext, call: string, on: boolean): Promise<ListeningState | undefined>;
  /** Turns captions on or off for one participant's own devices (AGH-113). */
  captions(context: ExecutionContext, call: string, on: boolean): Promise<boolean>;
  /** Tells the call the agent's state, as its tile shows it. */
  state(workspace: string, call: string, state: AgentState, detail?: { utterance?: string; reason?: string }): Promise<void>;
  /**
   * Says audio into the call as its agent, from whichever process asked: the holder plays it, and another process
   * hands it over. Refused while the agent is held, its audio is stopped by a host, or another agent speaks (AGH-025).
   */
  say(workspace: string, call: string, utterance: { id: string; format: VoiceFormat; sampleRate?: number; audio: AsyncIterable<Uint8Array>; interrupt?: boolean }): Promise<Spoken>;
  /** Drops what the agent is saying and has queued, at once: a hold, a stop, a newer utterance that interrupts. */
  clear(workspace: string, call: string): Promise<{ utterance?: string; playedMs: number }>;
  /** The final captions of a call after a position, oldest first, for whoever is admitted to it. */
  captionsAfter(context: ExecutionContext, call: string, after?: number, limit?: number): Promise<{ captions: Caption[]; position: number }>;
}

/** How an utterance ended: played to its end, or cut by a person's voice, a hold or a stop, with how much was heard. */
export interface Spoken { utterance: string; playedMs: number; interrupted?: "voice" | "held" | "stopped" | "replaced" }

/** RTC provides it; Meet names it under `optional`, and shows appointing disabled with the reason without it (AGH-105). */
export const CALL_AGENTS = token<CallAgents>("rtc.agents", "the agent's participant, hearing, captions and voice in a call", "on-use");

/** What is heard in a session: audio of one track, that its voice started or ended, or that a track opened or closed. */
export type Heard =
  | { type: "audio"; participant: string; track: string; format: VoiceFormat; payload: Uint8Array; timestamp: number; level?: number; voice: boolean }
  | { type: "voice"; participant: string; track: string; speaking: boolean; at: number }
  | { type: "track"; participant: string; track: string; open: boolean };

interface SessionBase {
  readonly workspace: string;
  readonly call: CallView;
  /** The lease's fencing token: a later holder's is greater. */
  readonly fence: number;
  /** Aborted when the session is no longer this process's: lost, no longer needed, or the call over. */
  readonly signal: AbortSignal;
  /** Records how long a stage of a turn took, in milliseconds. */
  timed(utterance: string, stage: CallAgentStage, ms: number): void;
}

/** What the part that recognizes speech is given (MA2): the transcription module registers it. */
export interface CallHearingSession extends SessionBase {
  /** The format tracks are heard in from now on: PCM where the recognition model streams, Opus as it is otherwise. */
  hearIn(format: VoiceFormat): Promise<void>;
  /** What is heard, until the session ends. A muted track sends nothing (AGH-112). */
  heard(): AsyncIterable<Heard>;
  /** Shows a caption to the endpoints that are to get it, and keeps a final one while the call runs. */
  caption(caption: Caption): Promise<void>;
  /** Whether final captions are to be kept as the meeting's transcript, because the hosting agent takes notes (AGH-114). */
  readonly kept: boolean;
}
export interface CallHearing {
  /** Runs for as long as the session is held and something is heard; returning or throwing gives it back to be run again. */
  run(session: CallHearingSession): Promise<void>;
  /** Whether hearing can start now for this many tracks, and why not: refused when asked for, never thinned out in silence (AGH-304). */
  ready(context: ExecutionContext, tracks: number): Promise<{ ready: true } | { ready: false; reason: string }>;
}

/** What the part that runs the agent is given (MA3): Copilot registers it. It gets text and gives text. */
export interface CallAgentSession extends SessionBase {
  readonly delegation: AgentDelegation;
  /** The agent's own participant in the call. */
  readonly participant: ParticipantView;
  /** The context the agent acts in: its person as the actor, with the agent on it. */
  acting(): Promise<ExecutionContext>;
  /** Captions as they are made, partial and final, an agent's own among them and marked, until the session ends. */
  captions(): AsyncIterable<Caption>;
  /** The final captions kept after a position: the loop's context after it took a session over. */
  captionsAfter(after?: number, limit?: number): Promise<Caption[]>;
  /** When voice starts and ends on a person's track, for turns: a pause after voice ends a turn (AGH-123). */
  voices(): AsyncIterable<{ participant: string; speaking: boolean; at: number }>;
  /** How the agent's utterances end, as RTC played or cut them (AGH-122). */
  spoken(): AsyncIterable<Spoken>;
  /** Whether the agent is held now: it hears and notes, and neither speaks nor acts (AGH-175). */
  held(): boolean;
  state(state: AgentState, detail?: { utterance?: string; reason?: string }): void;
}
export interface CallAgentLoop {
  /** Runs for as long as the session is held; returning or throwing gives the session back to be taken again. */
  run(session: CallAgentSession): Promise<void>;
}

/** Something that makes a hosting agent speak without being named: a later package's agenda or timer (MA5). */
export interface CallPromptSource {
  /** Unique among sources, starting with its module's id. */
  name: string;
  /** Prompts for the agent of one call, until `signal` aborts. Each is data for a run, never an instruction above its rules. */
  prompts(session: Pick<CallAgentSession, "workspace" | "call" | "delegation">, signal: AbortSignal): AsyncIterable<{ id: string; prompt: string }>;
}

export interface CallVoiceSessions {
  /** The one part that recognizes what is heard. A second registration is refused. */
  hearing(part: CallHearing): void;
  /** The one loop agents are run by. A second registration is refused. */
  loop(part: CallAgentLoop): void;
  prompt(source: CallPromptSource): void;
  /** The sources registered, for the loop to follow. */
  prompts(): CallPromptSource[];
}

/** RTC provides it; the transcription module and Copilot name it under `optional` and register while they start. */
export const CALL_VOICE_SESSIONS = token<CallVoiceSessions>("rtc.voice-sessions", "the parts a call's voice session is run by: recognition and the agent's loop", "on-use");
