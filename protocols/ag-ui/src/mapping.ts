import { EventType, PROTOCOL_VERSION, type BaseEvent, type RunAgentInput } from "@ag-ui/core";
import { toolName } from "@open-workspace/core/capability";
import { CONTEXT_PROTOCOL, type ContextEnvelope } from "@open-workspace/core/surface";
import type { RunEvent } from "@open-workspace/copilot-contracts";

/*
 * The mapping between Copilot's run events and AG-UI's (COP-11; protocols/ag-ui/DESIGN.md). It carries no rule of its
 * own: a run is Copilot's, and this only says the same thing in AG-UI 1.0, the version `@ag-ui/core` 1.0.5 speaks.
 *
 *   run.started            RUN_STARTED, with the thread (Copilot's conversation) and the run
 *   text.delta, text.done  TEXT_MESSAGE_START, _CONTENT, _END
 *   tool.started           TOOL_CALL_START, _ARGS, _END: a capability Copilot calls, named as MCP names it
 *   tool.ended             TOOL_CALL_RESULT
 *   ask                    RUN_FINISHED with an interrupt: a resume entry with `{ allow }` answers it
 *   run.finished           RUN_FINISHED (success or cancelled), or RUN_ERROR for a run that failed
 */

/** The AG-UI version this adapter speaks, as its package declares it. */
export const AG_UI_PROTOCOL = PROTOCOL_VERSION;
/** Custom AG-UI event name carrying AI output feedback events (BP69 X.3). */
export const AG_UI_FEEDBACK_EVENT = "open_workspace.feedback";

/** What one stream of AG-UI events has said so far, so that each message is opened once and closed once. */
export interface MappingState {
  threadId: string;
  /** The AG-UI run id the client gave. */
  runId: string;
  /** Copilot's run behind it. */
  copilotRun: string;
  open: Set<string>;
  closed: Set<string>;
}

/** The id of an interrupt: Copilot's run, the event it was asked at and the question, so that answering needs no state here. */
export const interruptId = (run: string, seq: number, ask: string) => `copilot:${run}:${seq}:${ask}`;
export function parseInterrupt(id: string): { run: string; seq: number; ask: string } | undefined {
  const parts = /^copilot:([^:]+):(\d+):([^:]+)$/.exec(id);
  return parts ? { run: parts[1], seq: Number(parts[2]), ask: parts[3] } : undefined;
}

type Out = BaseEvent & Record<string, unknown>;

/** Closes the text messages still open, as AG-UI asks before a run ends. */
function closeOpen(state: MappingState, at: number): Out[] {
  const closing = [...state.open].map((messageId): Out => ({ type: EventType.TEXT_MESSAGE_END, messageId, timestamp: at }));
  for (const id of state.open) state.closed.add(id);
  state.open.clear();
  return closing;
}

/** Copilot's event as AG-UI's events: none, one or several. */
export function toAgUi(event: RunEvent, state: MappingState): Out[] {
  const at = event.at;
  switch (event.type) {
    case "run.started":
      return [{ type: EventType.RUN_STARTED, threadId: state.threadId, runId: state.runId, protocolVersion: AG_UI_PROTOCOL, timestamp: at }];
    case "text.delta": {
      if (!event.delta || state.closed.has(event.message)) return [];
      const out: Out[] = [];
      if (!state.open.has(event.message)) {
        state.open.add(event.message);
        out.push({ type: EventType.TEXT_MESSAGE_START, messageId: event.message, role: "assistant", timestamp: at });
      }
      out.push({ type: EventType.TEXT_MESSAGE_CONTENT, messageId: event.message, delta: event.delta, timestamp: at });
      return out;
    }
    case "text.done": {
      if (state.closed.has(event.message)) return [];
      const out: Out[] = [];
      // A model that did not stream says its text once, at the end.
      if (!state.open.has(event.message)) {
        out.push({ type: EventType.TEXT_MESSAGE_START, messageId: event.message, role: "assistant", timestamp: at });
        if (event.text) out.push({ type: EventType.TEXT_MESSAGE_CONTENT, messageId: event.message, delta: event.text, timestamp: at });
      }
      state.open.delete(event.message);
      state.closed.add(event.message);
      out.push({ type: EventType.TEXT_MESSAGE_END, messageId: event.message, timestamp: at });
      return out;
    }
    case "tool.started":
      return [
        { type: EventType.TOOL_CALL_START, toolCallId: event.call, toolCallName: toolName(event.capability), timestamp: at },
        { type: EventType.TOOL_CALL_ARGS, toolCallId: event.call, delta: JSON.stringify(event.input ?? {}), timestamp: at },
        { type: EventType.TOOL_CALL_END, toolCallId: event.call, timestamp: at },
      ];
    case "tool.ended":
      return [{
        type: EventType.TOOL_CALL_RESULT, messageId: `${event.call}-result`, toolCallId: event.call, role: "tool", timestamp: at,
        content: JSON.stringify({ outcome: event.outcome, ...(event.reason ? { reason: event.reason } : {}), ...(event.summary ? { result: event.summary } : {}) }),
      }];
    case "ask":
      return [...closeOpen(state, at), {
        type: EventType.RUN_FINISHED, threadId: state.threadId, runId: state.runId, timestamp: at,
        outcome: {
          type: "interrupt",
          interrupts: [{
            id: interruptId(state.copilotRun, event.seq, event.ask.id), reason: "tool_approval", message: event.ask.question, toolCallId: event.ask.call,
            responseSchema: { type: "object", required: ["allow"], properties: { allow: { type: "boolean" } } },
          }],
        },
      }];
    case "feedback.submitted":
      return [toAgUiFeedbackEvent({
        feedbackId: event.feedbackId,
        outputId: event.outputId,
        verdict: event.verdict,
        ...(event.reasons?.length ? { reasons: event.reasons } : {}),
        ...(event.channel ? { channel: event.channel } : {}),
      }, at)];
    case "run.finished":
      if (event.state === "failed") return [...closeOpen(state, at), { type: EventType.RUN_ERROR, message: event.error ?? "The run failed.", timestamp: at }];
      return [...closeOpen(state, at), { type: EventType.RUN_FINISHED, threadId: state.threadId, runId: state.runId, outcome: { type: event.state === "cancelled" ? "cancelled" : "success" }, timestamp: at }];
    default:
      // Answers, steering and Copilot's own states have no event of AG-UI's: the stream shows what follows from them.
      return [];
  }
}

/** Maps an AI output feedback submission to an AG-UI 1.0 `EventType.CUSTOM` (`open_workspace.feedback`) event (BP69 X.3). */
export function toAgUiFeedbackEvent(
  feedback: { feedbackId: string; outputId: string; verdict: "good" | "bad" | "problem"; reasons?: string[]; channel?: string },
  timestamp: number,
): Out {
  return {
    type: EventType.CUSTOM,
    name: AG_UI_FEEDBACK_EVENT,
    value: {
      feedbackId: feedback.feedbackId,
      outputId: feedback.outputId,
      verdict: feedback.verdict,
      ...(feedback.reasons?.length ? { reasons: feedback.reasons } : {}),
      ...(feedback.channel ? { channel: feedback.channel } : {}),
    },
    timestamp,
  };
}

/** Whether an AG-UI event ends the stream it is in. */
export const ends = (event: Out) => event.type === EventType.RUN_FINISHED || event.type === EventType.RUN_ERROR;

/** The description of what is open a client passes in AG-UI's context, under this description. */
export const CONTEXT_DESCRIPTION = "open-workspace.context";

/** What an AG-UI request asks of Copilot: a prompt with what is open, or the answers to a run's interrupts. */
export type Asked =
  | { kind: "prompt"; prompt: string; context?: ContextEnvelope }
  | { kind: "resume"; answers: { run: string; seq: number; ask: string; allow: boolean }[] }
  | { kind: "refused"; message: string };

const textOf = (content: unknown): string => typeof content === "string" ? content
  : Array.isArray(content) ? content.map((part) => (part as { type?: string; text?: string }).type === "text" ? (part as { text: string }).text : "").join("") : "";

export function fromAgUi(input: RunAgentInput): Asked {
  if (input.resume?.length) {
    const answers = [];
    for (const entry of input.resume) {
      const parsed = parseInterrupt(entry.interruptId);
      if (!parsed) return { kind: "refused", message: `${entry.interruptId} is not an interrupt of this workspace's Copilot.` };
      answers.push({ ...parsed, allow: entry.status === "resolved" && (entry.payload as { allow?: unknown } | undefined)?.allow === true });
    }
    return { kind: "resume", answers };
  }
  const last = [...input.messages].reverse().find((message) => message.role === "user");
  const prompt = textOf(last?.content).trim();
  if (!prompt) return { kind: "refused", message: "The input has no message of the user's to answer." };
  const given = input.context?.find((entry) => entry.description === CONTEXT_DESCRIPTION)?.value;
  let context: ContextEnvelope | undefined;
  if (given) {
    try {
      const parsed = JSON.parse(given) as ContextEnvelope;
      if (parsed?.schemaVersion !== CONTEXT_PROTOCOL) return { kind: "refused", message: `The ${CONTEXT_DESCRIPTION} context is of protocol ${String(parsed?.schemaVersion)}; this workspace reads ${CONTEXT_PROTOCOL}.` };
      context = parsed;
    } catch {
      return { kind: "refused", message: `The ${CONTEXT_DESCRIPTION} context is not JSON.` };
    }
  }
  return { kind: "prompt", prompt, ...(context ? { context } : {}) };
}
