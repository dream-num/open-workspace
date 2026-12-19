import type { ContextSources } from "@open-workspace/server-core/agent-access";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { AgentSupports, StepOutcome } from "@open-workspace/copilot-contracts";

/*
 * What Copilot asks of an agent runtime (COP-08; docs/design/copilot.md, sections 3 and 9). A provider runs one turn of
 * a conversation: it is given the instructions, the conversation so far, the prompt and the tools, and asks the hooks
 * before and after each tool call. It calls models only through the function Copilot hands it, which goes through the
 * models module (decision 0041). Copilot keeps the run; the provider keeps nothing between runs.
 *
 * Declared here rather than in the contracts because its model port is the server core's; it moves to the contracts
 * when a provider from outside this module needs it (DESIGN.md, Open).
 */

/** A capability as a tool of one run. */
export interface AgentTool {
  /** The name the model calls it by: the capability's id as MCP names it. */
  name: string;
  capability: string;
  description: string;
  input: JsonSchema;
  effect: CapabilityDefinition["effect"];
  /**
   * What the capability is called with, from what the model gave, where the two differ: an outside service's
   * operation is offered as a tool of its own and called through the connection's capability (X8). A proposal keeps
   * this, so that accepting it calls the same.
   */
  request?(input: unknown): unknown;
  /** How a proposal or a question names the call, where the capability's own description would not say which. */
  title?: string;
  /** An approved outside search operation, distinct from fetch and extraction. */
  searchProvider?: string;
  searchOperation?: string;
  /** Runs the capability as the run's person; the text is what the model reads of the answer. */
  execute(call: string, input: unknown, signal: AbortSignal): Promise<{ text: string; isError: boolean; readback?: string; pending?: { source: string; offset: number }; incompleteSource?: true }>;
}

export type GateAnswer = { allow: true } | { allow: false; outcome: Exclude<StepOutcome, "running" | "waiting" | "done" | "failed">; reason: string };

export interface AgentHooks {
  /** Asked before every tool call, after its arguments were checked against its schema. */
  before(call: { id: string; tool: AgentTool; input: unknown }, signal?: AbortSignal): Promise<GateAnswer>;
  /** Told after every tool call that ran. */
  after(call: { id: string; tool: AgentTool; input: unknown }, result: { text: string; isError: boolean }): Promise<void>;
  /** What the run does, as it does it. */
  event(event: ProviderEvent): void;
}

export type ProviderEvent =
  | { type: "text.delta"; message: string; delta: string }
  | { type: "text.done"; message: string; text: string }
  | { type: "tool.started"; call: string; tool: AgentTool; input: unknown }
  | { type: "tool.ended"; call: string; tool: AgentTool; isError: boolean; text: string };

export interface ReadSkill { name: string; instructions: string; text: string }

export interface AgentTask {
  /** The instructions: policy, profile, rules, and what is open. */
  system: string;
  /** The conversation so far, as text. */
  history: { prompt: string; answer: string }[];
  prompt: string;
  /** A single source sentence shared by the entire series of records. */
  historyTopic?: string;
  /** A self-contained chat request eligible for a final, tool-free factual edit. */
  answerReview?: { question: string; policy?: string; dates?: { text: string; meaning: string }[] };
  /** Saved Drive files by ID. A null name marks an existing reference, never a new deliverable. */
  officeFiles?: ReadonlyMap<string, string | null>;
  /** Initial schemas for a large interactive catalog. The rest stay available to the run by lookup. */
  initialTools?: string[];
  /** Refresh an explicitly named, previously reviewed target through the normal tool gates. */
  initialRead?: { name: string; input: Record<string, unknown> };
  contextSources?: ContextSources;
  /** Populated only by a successful Studio read. Never parse the skill prompt wrapper for data. */
  readSkill?(source: string): ReadSkill | undefined;
  /** Optional inline raster images attached to this turn for vision-capable chat models. */
  images?: { type: "image"; data: string; mimeType: string }[];
  /** The use of a model the run asks for. */
  use: string;
  /** Reopen the sources of earlier tool results before the model receives them again. */
  authorizeSources?(): Promise<void>;
  /** A direct lookup can only publish values from the authorized tool. */
  requireReadback?: boolean | "publication";
  /** Bound only for a direct lookup in the active worksheet. */
  selectedSheet?: { id: string; sheet: string; sheetId?: string };
  /** Available only after an outside read for a single verbatim link. */
  linkEvidence?: ReadonlySet<string>;
  /** Bind public terms before schema validation, authorization and approval. */
  prepareSearch?(name: string, args: Record<string, unknown>): Record<string, unknown>;
  /** For a numeric answer from a specific page, verify the model's chosen literal before publishing. */
  verifyNumber?(answer: string): string | undefined;
  /** A plain multi-source lookup can publish quotes once every requested search succeeded. */
  searchReadback?(): string | undefined;
  /** Only a uniquely linked, explicitly selected Studio skill can supply these identifiers. */
  linkedFlow?: { id: string; revision: number; dispatch?: boolean };
  /** The run owns the authoritative queue receipt and its localized response. */
  flowQueued?(call: string): boolean;
  /** An explicit app shortcut needs this authorized read before publishing an answer. */
  sourceRead?: {
    name: string;
    input: Record<string, unknown>;
    /** Explicit sources are read together before the tool-free answer. */
    documents?: Record<string, unknown>[];
    /** After the selected Chat read, its live result determines the native document reads. */
    attachedDocuments?: { name: string; inputs(): Record<string, unknown>[] };
    authorize(readCalls: readonly string[]): Promise<void>;
    /** A Mail reply has one destination chosen by the app. Only its body comes from the model. */
    replyDraft?: { name: string; input: Record<string, unknown> };
    /** The selection produces a piece of text for the person to review before applying it. */
    proposal?: "chatReply" | "slideTitle" | "inlineSummary";
    /** Editorial guidance for the tool-free correction pass, separate from agent navigation and service metadata. */
    reviewSlideText?(paragraphs: string[][]): void;
    /** The reviewed paragraphs become bullets, so each is written as one short bullet point (BP19). */
    slideBullets?: boolean;
    proofreading?: { policy?: string; preferences?: string };
    conversationSource?: "chat" | "chatWithDocuments";
    /** Summarize the approved conversation in chronological order within the remaining model calls. */
    summarizeConversation?(available: number): { parts: readonly string[]; limit: number };
  };
  /** How many model calls the run may make. */
  maxTurns: number;
  /** Whose run it is, for the model calls. */
  context: ExecutionContext;
  /** Optional callback receiving the actual connection, model, and provider preset that answered (BP54). */
  onModelSource?(source: { connection: string; model: string; provider: string }): void;
}

export interface AgentRun {
  /** Something the person said while the run works, taken in at the next turn. */
  steer(text: string): void;
  /** Stops the run, and the model call or tool call it is in. */
  abort(): void;
  /** How it ended. */
  done: Promise<{ answer: string; state: "done" | "failed" | "cancelled"; error?: string }>;
}

export interface AgentProvider {
  id: string;
  supports: AgentSupports;
  /** Can keep the authorized catalog local and offer matching schemas across model calls. */
  toolDiscovery?: boolean;
  start(task: AgentTask, tools: AgentTool[], hooks: AgentHooks): AgentRun;
}
