import type { Caption } from "@open-workspace/core/call-agent";
import { addressedTask } from "@open-workspace/core/wake-name";

/*
 * Deterministic turn-taking for a hosting agent in a call (MA3; requirements-agent-host, AGH-027, AGH-121 to AGH-125;
 * docs/design/agent-host.md, section 5). Rules run before any model call (AGH-306): held agents, captions spoken by
 * an agent, partials, quiet-mode unaddressed speech and speaking-share caps are decided here in pure code.
 */

export type TurnDecision =
  | { action: "ignore"; reason: "held" | "agent" | "partial" | "empty" | "quiet" | "speaking_share" }
  | { action: "speak"; task: string; addressed: boolean }
  | { action: "ask_model"; text: string };

export interface TurnContext {
  agentName: string;
  caption: Caption;
  held: boolean;
  quiet: boolean;
  expectingReply: boolean;
  presenting: boolean;
  speakingShare: number;
  maxSpeakingShare: number;
}

/** Only skip turn classification for a clear question after a lecture has yielded. */
export function lectureQuestion(text: string): boolean {
  const words = text.trim();
  return /[?\uff1f]$/u.test(words) || /^(?:why|how|what|where|when|who|which)\b/iu.test(words)
    || /^(?:\u8bf7\u95ee|\u4e3a\u4ec0\u4e48|\u600e\u4e48|\u5982\u4f55)/u.test(words)
    || /[\u5417\u5462][\u3002!.\uff01]?$/u.test(words);
}

/** Decides whether a caption triggers a spoken turn, needs the fast turn model, or is ignored by rule. */
export function decideTurn(input: TurnContext): TurnDecision {
  if (input.held) return { action: "ignore", reason: "held" };
  // An agent's own (or another agent's) caption is never a request to any agent (AGH-027).
  if (input.caption.byAgent) return { action: "ignore", reason: "agent" };
  if (!input.caption.final) return { action: "ignore", reason: "partial" };
  const text = input.caption.text.trim();
  if (!text) return { action: "ignore", reason: "empty" };

  // Addressing the agent by name always wins, even in quiet mode or above the speaking share cap.
  const addressed = addressedTask(input.agentName, text);
  if (addressed !== undefined) {
    return { action: "speak", task: addressed || text, addressed: true };
  }

  // Quiet mode: speak only when addressed by name (AGH-125).
  if (input.quiet) return { action: "ignore", reason: "quiet" };
  if (input.expectingReply) return { action: "speak", task: text, addressed: false };

  // Outside presenting, keep to the configured share of speaking time (AGH-123).
  if (!input.presenting && input.speakingShare >= input.maxSpeakingShare) {
    return { action: "ignore", reason: "speaking_share" };
  }

  return { action: "ask_model", text };
}

/** Tracks agent vs. human speaking duration in a call to enforce the speaking-share rule (AGH-123). */
export class SpeakingTracker {
  private agentMs = 0;
  private humanMs = 0;

  recordAgent(ms: number) {
    if (ms > 0) this.agentMs += ms;
  }

  recordHuman(ms: number) {
    if (ms > 0) this.humanMs += ms;
  }

  /** Agent's share of total speaking time as a percentage (0 to 100). */
  share(): number {
    const total = this.agentMs + this.humanMs;
    if (total <= 0) return 0;
    return (this.agentMs / total) * 100;
  }
}

/** Splits spoken text into sentences across English and CJK punctuation boundaries. */
export function splitSentences(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const parts = trimmed.split(/(?<=[.!?\u3002\uff01\uff1f])\s*/u).map((part) => part.trim()).filter(Boolean);
  return parts.length ? parts : [trimmed];
}

/**
 * Deterministic spoken host commands and confirmation answers (MA8; AGH-171, AGH-175, AGH-302).
 * Parsed purely by rule before any model call so Take over, Resume, Stop and spoken Yes/No land immediately.
 * Callers MUST verify the speaker's track identity matches the appointer (or a host for hold/stop).
 */
export type SpokenHostCommand = "hold" | "resume" | "stop" | "approve" | "decline" | "lecture" | "pauseLecture" | "resumeLecture" | "stopLecture";

const HOLD_PHRASES = new Set([
  "take over", "i'll take over", "i will take over", "let me take over", "i'll take it from here", "i will take it from here",
  "hold", "hold on", "hold on i'll take it from here", "hold on i'll take over", "pause", "pause hosting", "step back", "stand down",
  "\u6211\u6765\u63a5\u7ba1", "\u63a5\u7ba1", "\u6682\u505c\u4e3b\u6301", "\u6682\u505c",
]);
const RESUME_PHRASES = new Set([
  "resume", "resume hosting", "continue hosting", "you can continue", "take back over", "go back to hosting",
  "\u7ee7\u7eed\u4e3b\u6301", "\u6062\u590d\u4e3b\u6301", "\u6062\u590d",
]);
const STOP_PHRASES = new Set([
  "stop hosting", "stop agent", "leave the meeting", "leave the call", "end hosting", "dismiss", "you can leave",
  "\u505c\u6b62\u4e3b\u6301", "\u9000\u51fa\u4f1a\u8bae", "\u79bb\u5f00\u4f1a\u8bae",
]);
const ADDRESSED_STOP_PHRASES = new Set(["stop", "leave", "\u505c\u6b62", "\u9000\u51fa"]);
const APPROVE_PHRASES = new Set([
  "yes", "yeah", "yep", "yes please", "yes go ahead", "go ahead", "approve", "approved", "confirm", "confirmed", "do it", "yes do it", "ok", "okay", "sure",
  "\u786e\u8ba4", "\u540c\u610f", "\u597d\u7684", "\u597d\u7684 \u540c\u610f", "\u597d\u7684\u540c\u610f", "\u53ef\u4ee5", "\u662f\u7684", "\u6279\u51c6",
]);
const DECLINE_PHRASES = new Set([
  "no", "nope", "no thanks", "no cancel", "cancel", "deny", "decline", "don't", "do not", "don't do that", "do not do that", "never mind", "nevermind", "no don't",
  "\u53d6\u6d88", "\u62d2\u7edd", "\u4e0d\u8981", "\u4e0d\u540c\u610f", "\u4e0d\u884c",
]);

function normalizeCommand(raw: string): string {
  return raw
    .trim()
    .replace(/[,.:;!?"\u3002\uff0c\uff01\uff1f\u3001]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function parseSpokenHostCommand(text: string, agentName?: string): SpokenHostCommand | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const addressed = agentName ? addressedTask(agentName, trimmed) : undefined;
  const normalized = normalizeCommand(addressed ?? trimmed);
  if (!normalized) return undefined;
  // A presentation can disclose speaker notes to the room. Require a direct, exact address.
  if (addressed !== undefined) {
    if (/^(?:start (?:the |an )?(?:ai )?lecture|(?:\u8bf7)?\u5f00\u59cb\s*(?:ai\s*)?\u6f14\u8bb2)$/u.test(normalized)) return "lecture";
    if (/^(?:pause (?:the )?lecture|\u6682\u505c\u6f14\u8bb2)$/u.test(normalized)) return "pauseLecture";
    if (/^(?:(?:resume|continue) (?:the )?lecture|(?:\u8bf7)?\u7ee7\u7eed(?:\u521a\u624d\u7684)?\u6f14\u8bb2)$/u.test(normalized)) return "resumeLecture";
    if (/^(?:stop (?:the )?lecture|(?:\u505c\u6b62|\u7ed3\u675f)\u6f14\u8bb2)$/u.test(normalized)) return "stopLecture";
  }
  if (HOLD_PHRASES.has(normalized)) return "hold";
  if (RESUME_PHRASES.has(normalized)) return "resume";
  if (STOP_PHRASES.has(normalized) || (addressed !== undefined && ADDRESSED_STOP_PHRASES.has(normalized))) return "stop";
  if (APPROVE_PHRASES.has(normalized)) return "approve";
  if (DECLINE_PHRASES.has(normalized)) return "decline";
  return undefined;
}
