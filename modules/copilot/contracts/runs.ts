import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { UsedSkill } from "@open-workspace/core/skills";
import type { ContentRef, ContextEnvelope } from "@open-workspace/core/surface";

/*
 * Sessions, runs and what a run says while it works (COP-05, COP-08, COP-11, COP-12; docs/design/copilot.md, section 5).
 * A session is a conversation; a run is one turn of it, from a person's prompt to Copilot's answer, with the tool calls
 * made on the way. The events of a run are Copilot's own meaning of an interaction: the panel shows them, and an
 * interaction adapter such as AG-UI's maps them, so turning an adapter off touches nothing else (SAT-05). They are not
 * business events and do not enter the bus.
 */

/** What Copilot sees of a surface, after the server checked the page's claim. */
export type Sight =
  /** A context provider said what is selected, and content can be read on demand. */
  | "content"
  /** The app has no provider: Copilot knows which file is open, not what is selected in it. */
  | "file"
  /** The app has no provider and no file is open: Copilot knows which app and page, nothing of what they show. */
  | "page";

/** A resource of an envelope that the caller may reach. */
export interface ContextResource {
  ref: ResourceRef;
  name?: string;
  /** For a file, its kind: `sheet`, `doc`. */
  kind?: string;
  /** The revision of its content the server read. */
  revision?: number;
  may: { read: boolean; edit: boolean };
}

/** An envelope as the server took it: what of it the caller may reach, and what Copilot sees. */
export interface ResolvedContext {
  contextId: string;
  moduleId: string;
  surfaceId: string;
  providerId: string;
  sight: Sight;
  resources: ContextResource[];
  /** What was named and is out of the caller's reach, or does not exist, with why. */
  refused: { ref: ResourceRef; reason: string }[];
  selection?: unknown;
  viewState?: unknown;
  /** Only for the resources kept. */
  contentRefs: ContentRef[];
  /** What Copilot sees here, in a sentence. */
  note: string;
}

export const runStates = ["running", "waiting", "done", "failed", "cancelled"] as const;
export type RunState = (typeof runStates)[number];
export const endedStates: readonly RunState[] = ["done", "failed", "cancelled"];

/**
 * The resource a run works on and the revision it read. It stays the run's while the person moves to another page
 * (COP-05, SAT-02); before a call changes it, its revision is compared again.
 */
export interface RunTarget { resource: ResourceRef; name?: string; revision?: number }

export const stepOutcomes = ["running", "waiting", "done", "failed", "refused", "declined", "conflict", "proposed"] as const;
/** How a tool call ended: `refused` by the gate, `declined` by the person, `conflict` when the target moved on, `proposed` to the person by a run of the agent on its own (WA2). */
export type StepOutcome = (typeof stepOutcomes)[number];

/** One capability Copilot called during a run, as the conversation shows it. */
export interface RunStep {
  call: string;
  capability: string;
  effect: CapabilityDefinition["effect"];
  /** The capability's first sentence. */
  title: string;
  /** Whether the call named the run's target. */
  target: boolean;
  outcome: StepOutcome;
  reason?: string;
  at: number;
  endedAt?: number;
}

/**
 * How a person gave a prompt (VOI-020; docs/design/voice-input.md, section 7): typed, or spoken into the composer's
 * voice input. A spoken prompt is a prompt like any other, with the same context and the same delegation; the
 * conversation only shows that it was said. A run keeps `voice` and leaves a typed prompt unmarked.
 */
export const promptInputs = ["text", "voice"] as const;
export type PromptInput = (typeof promptInputs)[number];
/** The use of a speech model the composer's voice input asks by; the server's manifest declares it (VOI-001). */
export const COPILOT_VOICE_USE = "copilot.voice";

/** A question the run waits on: may it make this call? (Confirmation before what cannot be undone or leaves the workspace.) */
export interface RunAsk { id: string; call: string; capability: string; effect: CapabilityDefinition["effect"]; question: string }

export interface RunView {
  id: string;
  session: string;
  state: RunState;
  prompt: string;
  /** `voice` when the person said the prompt; left out for a typed one. */
  input?: "voice";
  /** The answer as far as it is written. */
  answer: string;
  target?: RunTarget;
  /** What Copilot saw when the run started. */
  context?: Pick<ResolvedContext, "moduleId" | "surfaceId" | "providerId" | "sight" | "note"> & { resources: ResourceRef[] };
  /** The version of the profile in effect the run used. */
  profileVersion: string;
  /** The agent provider that ran it, and the use of a model it asked for. */
  provider: string;
  use: string;
  startedAt: number;
  endedAt?: number;
  error?: string;
  steps: RunStep[];
  ask?: RunAsk;
  /** The person's skills the run was given (WA6): named with @ or given, then those whose line fitted. */
  skills?: UsedSkill[];
}

export interface SessionSummary { id: string; title: string; createdAt: number; updatedAt: number; runs: number }
export interface SessionView extends SessionSummary { turns: RunView[] }

type RunEventOf<Type extends string, Data> = { type: Type; seq: number; run: string; at: number } & Data;
/** What a run says while it works, in order, each with its number in the run. */
export type RunEvent =
  | RunEventOf<"run.started", { session: string; prompt: string; input?: "voice"; target?: RunTarget; skills?: UsedSkill[] }>
  | RunEventOf<"text.delta", { message: string; delta: string }>
  | RunEventOf<"text.done", { message: string; text: string }>
  | RunEventOf<"tool.started", { call: string; capability: string; title: string; effect: RunStep["effect"]; input: unknown; target: boolean }>
  | RunEventOf<"tool.ended", { call: string; outcome: StepOutcome; reason?: string; summary?: string }>
  | RunEventOf<"ask", { ask: RunAsk }>
  | RunEventOf<"answered", { ask: string; allowed: boolean }>
  | RunEventOf<"steered", { text: string; input?: "voice" }>
  | RunEventOf<"state", { state: RunState }>
  | RunEventOf<"run.finished", { state: "done" | "failed" | "cancelled"; error?: string }>;
export type RunEventType = RunEvent["type"];

/**
 * What an agent provider really does (COP-08). Where it lacks something, the client steps down and says so: without
 * `resume`, a run cut off by a restart is ended, not continued.
 */
export interface AgentSupports { streaming: boolean; tools: boolean; state: boolean; cancel: boolean; resume: boolean }

export interface StartRun {
  prompt: string;
  /** How the prompt was given; `text` when left out. */
  input?: PromptInput;
  /** The conversation to continue; one the caller does not have yet starts under this id. Left out, a new one starts. */
  session?: string;
  context?: ContextEnvelope;
  /** Skills of the caller's to apply, by id, as the composer's @ chose them (WA6); `@name` in the prompt names them too. */
  skills?: string[];
}

/**
 * Copilot's runs, for the ways in that show them: the panel's stream and the interaction adapters. Every method
 * acts as the context's caller, on their own runs only.
 */
export interface CopilotRuns {
  supports(): AgentSupports;
  start(input: StartRun, context: ExecutionContext): Promise<RunView>;
  read(run: string, context: ExecutionContext): Promise<RunView>;
  /** The events after `after`, and whether the run has ended. */
  events(run: string, after: number, context: ExecutionContext): Promise<{ events: RunEvent[]; ended: boolean }>;
  /** The events after `after` as they come, until the run ends or `signal` stops it. */
  follow(run: string, after: number, context: ExecutionContext, signal: AbortSignal): AsyncIterable<RunEvent>;
  answer(run: string, ask: string, allow: boolean, context: ExecutionContext): Promise<RunView>;
  /** `input` says how the person gave it, as for a prompt. */
  steer(run: string, text: string, context: ExecutionContext, input?: PromptInput): Promise<RunView>;
  cancel(run: string, context: ExecutionContext): Promise<RunView>;
}

/**
 * The handle the server modules find `CopilotRuns` by: the shape of server-core's service tokens, which contracts may
 * not import. The Copilot module provides it; an interaction adapter requires it.
 */
export const COPILOT_RUNS: { readonly key: string; readonly description: string; readonly type?: CopilotRuns } = {
  key: "copilot.runs", description: "Copilot's runs, for the ways in that show them",
};

/** The page's stream of a run's events, as server-sent events. */
export const runEventsRoute = (run: string) => `/workspace-api/copilot/runs/${encodeURIComponent(run)}/events`;
