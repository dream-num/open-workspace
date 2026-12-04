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

/**
 * Ensures the agent's first speech in a call introduces its name, that it is an AI, and whose agent it is
 * (AGH-121, HAT-33). Leaves text untouched if it already carries all three.
 */
export function introduceFirstSpeech(text: string, identity: { agentName: string; ownerName: string; language?: string }): string {
  const trimmed = text.trim();
  if (!trimmed) return trimmed;
  const lower = trimmed.toLowerCase();
  const hasName = lower.includes(identity.agentName.toLowerCase());
  const hasOwner = lower.includes(identity.ownerName.toLowerCase());
  const hasAi = /\bai\b/i.test(trimmed) || trimmed.includes("\u4eba\u5de5\u667a\u80fd") || trimmed.includes("AI");
  if (hasName && hasOwner && hasAi) return trimmed;
  if (identity.language?.toLowerCase().startsWith("zh")) {
    return `\u6211\u662f ${identity.ownerName} \u7684 AI \u667a\u80fd\u4f53 ${identity.agentName}\u3002${trimmed}`;
  }
  return `Hi, I am ${identity.agentName}, ${identity.ownerName}'s AI agent. ${trimmed}`;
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
