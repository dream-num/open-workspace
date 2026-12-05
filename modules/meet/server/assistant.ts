import { randomUUID } from "node:crypto";
import { namesAgent, type AgentDelegation } from "@open-workspace/core/agent-delegation";
import { CALL_RESOURCE, callOver } from "@open-workspace/core/call";
import type { CallAnswerView, CallSourceCitation } from "@open-workspace/core/call-agent";
import { meetAssistantModes, meetAssistantReplySchema, type MeetAssistantMode, type MeetAssistantReply } from "@open-workspace/core/call-management";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import { readableNow, type Audiences } from "@open-workspace/server-core/audiences";
import type { CallAgents } from "@open-workspace/server-core/call-agents";
import type { Calls } from "@open-workspace/server-core/calls";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { AgentAppointmentRecord, MeetingRecord, MeetRepository } from "./repository.ts";
import { MEETING_ORIGIN } from "./service.ts";

/*
 * In-call AI assistance & "Ask about the meeting in progress" (BP27; S9 parity).
 *
 * - Provides `meet.assistant.ask` over HTTP, MCP, CLI and automation.
 * - Supports five modes: `ask` (question about the meeting in progress), `summary`, `actions`, `questions`, and `catchup`.
 * - When a hosting agent is appointed and the caller asks a public question (`mode: "ask"`, `private: false`), delegates
 *   to MA6's `meet.agent.ask` so AX2 audience safety, Sources panel publishing and in-call chat stay unified.
 * - For private questions, summaries, action items, open questions, catch-up, or meetings without an appointed hosting
 *   agent, grounds strictly on what was said in the call (live captions, in-call messages), the meeting agenda,
 *   open questions, Q&A queue and meeting files the caller is permitted to read right now — never leaking private
 *   answers or unreadable files.
 */

export interface MeetAssistantOptions {
  repository: MeetRepository;
  calls: Calls;
  agents(): CallAgents | undefined;
  audiences(): Audiences | undefined;
  documents(): Documents | undefined;
  events?: Pick<Events, "publish">;
  inForce(workspace: string, call: string): Promise<{ row: AgentAppointmentRecord; delegation: AgentDelegation; meeting?: MeetingRecord } | undefined>;
  delegatePublicAsk(context: ExecutionContext, input: { call: string; question: string; files?: string[] }, signal?: AbortSignal): Promise<{ answer: CallAnswerView }>;
  now?: () => number;
}

export interface AssistantAskInput {
  call: string;
  mode?: MeetAssistantMode;
  question?: string;
  private?: boolean;
  files?: string[];
}

interface GroundedItem {
  id: string;
  kind: CallSourceCitation["kind"];
  title: string;
  text: string;
  at?: number;
  href?: string;
  fileId?: string;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .split(/\s+/)
    .filter((word) => word.length >= 2);
}

function scoreMatch(queryTokens: string[], text: string): number {
  if (!queryTokens.length) return 0;
  const hay = text.toLowerCase();
  let hits = 0;
  for (const token of queryTokens) {
    if (hay.includes(token)) hits++;
  }
  return hits / queryTokens.length;
}

export function createMeetAssistant(options: MeetAssistantOptions) {
  const { repository, calls, events, now = Date.now } = options;

  async function gatherContext(context: ExecutionContext, callId: string, meeting: MeetingRecord | undefined, extraFiles: string[], isPublic: boolean): Promise<{
    spoken: GroundedItem[];
    agendaDecisions: string[];
    agendaActions: string[];
    openQuestions: GroundedItem[];
    files: GroundedItem[];
  }> {
    const [rawCaptions, rawMessages, agenda, openQs, qaQueue] = await Promise.all([
      options.agents()?.callCaptions?.(context.workspace, callId, { limit: 60 }).catch(() => []) ?? [],
      repository.messages(context.workspace, callId, 60),
      repository.agendaByCall(context.workspace, callId),
      repository.openQuestions(context.workspace, callId, 40),
      repository.questions(context.workspace, callId),
    ]);

    const spoken: GroundedItem[] = [];
    for (const cap of rawCaptions) {
      if (!cap.text.trim()) continue;
      spoken.push({
        id: `cap:${cap.id}`,
        kind: "transcript",
        title: cap.participant,
        text: cap.text.trim(),
        at: cap.startAt,
      });
    }
    for (const msg of rawMessages) {
      if (!msg.text.trim()) continue;
      spoken.push({
        id: `msg:${msg.id}`,
        kind: "message",
        title: msg.authorName,
        text: msg.text.trim(),
        at: msg.at,
      });
    }
    spoken.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));

    const agendaDecisions: string[] = [];
    const agendaActions: string[] = [];
    if (agenda) {
      for (const item of agenda.items) {
        for (const d of item.decisions) agendaDecisions.push(`${item.title}: ${d.text}`);
        for (const a of item.actions) {
          const owner = a.ownerName ?? a.owner ?? "owner to be confirmed";
          const due = a.dueDate ? ` (due ${a.dueDate})` : "";
          agendaActions.push(`${a.text} — ${owner}${due}`);
        }
      }
    }

    const openQuestions: GroundedItem[] = [
      ...openQs.map((q) => ({ id: `oq:${q.id}`, kind: "message" as const, title: `Open question · ${q.askedByName}`, text: q.question, at: q.at })),
      ...qaQueue.filter((q) => q.state === "open").map((q) => ({ id: `qa:${q.id}`, kind: "message" as const, title: `Q&A · ${q.authorName ?? "Anonymous"}`, text: q.text, at: q.createdAt })),
    ];

    // Check attached meeting files strictly against caller's read access (and AX2 call audience when public).
    const fileIds = [...new Set([...(meeting?.files ?? []), ...extraFiles])].slice(0, 20);
    const files: GroundedItem[] = [];
    const docs = options.documents();
    const audiences = options.audiences();
    if (docs && fileIds.length) {
      const caller = callerOf(context);
      for (const fileId of fileIds) {
        const allowed = await docs.allowed(caller, fileId, "read").catch(() => false);
        if (!allowed) continue;
        if (isPublic) {
          if (!audiences) continue;
          const check = await readableNow(audiences, { workspace: context.workspace, type: CALL_RESOURCE, id: callId }, [{ workspace: context.workspace, type: FILE_RESOURCE_TYPE, id: fileId }]).catch(() => ({ all: false }));
          if (!check.all) continue;
        }
        const entry = await docs.find(caller, fileId).catch(() => undefined);
        if (!entry) continue;
        const snippet = entry.preview?.trim() || entry.name;
        files.push({
          id: `file:${fileId}`,
          kind: "file",
          title: entry.name,
          text: snippet,
          href: `#/file/${fileId}`,
          fileId,
        });
      }
    }

    return { spoken, agendaDecisions, agendaActions, openQuestions, files };
  }

  function toCitation(item: GroundedItem): CallSourceCitation {
    return {
      id: item.id,
      kind: item.kind,
      title: item.title,
      excerpt: item.text.slice(0, 240),
      ...(item.at !== undefined ? { at: item.at } : {}),
      ...(item.href ? { href: item.href } : {}),
    };
  }

  async function assist(context: ExecutionContext, input: AssistantAskInput, signal?: AbortSignal): Promise<{ reply: MeetAssistantReply }> {
    if (namesAgent(context)) {
      throw new WorkspaceError("forbidden", "Only human participants may use the in-call AI assistant.");
    }
    const mode: MeetAssistantMode = input.mode ?? "ask";
    const question = input.question?.trim();
    if (mode === "ask" && !question) {
      throw new WorkspaceError("invalid_input", "Enter a question about the meeting in progress.");
    }

    const call = await calls.get(context, input.call);
    const participant = call && await calls.participant(context, input.call);
    if (!call || !participant || (participant.admission !== "admitted" && !(callOver(call.state) && participant.joinedAt !== undefined))) {
      throw new WorkspaceError("not_found", "There is no such call, or you are not in it.");
    }

    const meeting = call.origin.type === MEETING_ORIGIN
      ? await repository.meeting(context.workspace, call.origin.id)
      : undefined;

    // Public question when a hosting agent is active: delegate to MA6 meet.agent.ask for full AX2 + Sources integration!
    const isPrivate = input.private !== undefined ? Boolean(input.private) : mode !== "ask";
    if (mode === "ask" && !isPrivate && !callOver(call.state)) {
      const active = await options.inForce(context.workspace, input.call);
      if (active) {
        const delegated = await options.delegatePublicAsk(context, {
          call: input.call,
          question: question!,
          ...(input.files?.length ? { files: input.files } : {}),
        }, signal);
        const reply: MeetAssistantReply = {
          id: delegated.answer.id,
          call: input.call,
          mode: "ask",
          visibility: "public",
          status: delegated.answer.status,
          question,
          answer: delegated.answer.answer,
          citations: delegated.answer.citations,
          at: delegated.answer.at,
        };
        await events?.publish(context, "meet.assistant.responded", { call: input.call, reply: reply.id, mode, visibility: reply.visibility }, { subject: input.call });
        return { reply };
      }
    }

    const visibility: "public" | "private" = isPrivate ? "private" : "public";
    const gathered = await gatherContext(context, input.call, meeting, input.files ?? [], visibility === "public");
    const allItems = [...gathered.spoken, ...gathered.openQuestions, ...gathered.files];

    let status: MeetAssistantReply["status"] = "answered";
    let answer = "";
    let citations: CallSourceCitation[] = [];

    if (mode === "summary" || mode === "catchup") {
      const heading = mode === "catchup" ? "Catch-up on the meeting so far:" : "Summary of the meeting in progress:";
      const parts: string[] = [];
      if (gathered.agendaDecisions.length) parts.push(`Decisions: ${gathered.agendaDecisions.join("; ")}.`);
      if (gathered.spoken.length) {
        const recent = gathered.spoken.slice(-6);
        parts.push(`Key points discussed: ${recent.map((item) => `${item.title} noted "${item.text}"`).join(" • ")}.`);
        citations = recent.map(toCitation);
      }
      if (gathered.agendaActions.length) parts.push(`Action items noted: ${gathered.agendaActions.join("; ")}.`);
      if (gathered.openQuestions.length) parts.push(`Open questions: ${gathered.openQuestions.slice(-3).map((q) => q.text).join("; ")}.`);
      if (!parts.length && gathered.files.length) {
        parts.push(`Attached meeting materials available to you: ${gathered.files.map((f) => f.title).join(", ")}.`);
        citations = gathered.files.slice(0, 4).map(toCitation);
      }
      if (!parts.length) {
        status = "unknown";
        answer = "Nothing has been said or posted in this meeting yet.";
      } else {
        answer = `${heading} ${parts.join(" ")}`;
      }
    } else if (mode === "actions") {
      const actionLines = [...gathered.agendaActions];
      const actionKeywords = /\b(action|todo|to-do|follow up|will send|will prepare|by friday|by monday|deadline|assign|owner)\b/i;
      const spokenActions = gathered.spoken.filter((item) => actionKeywords.test(item.text));
      for (const item of spokenActions.slice(-5)) {
        actionLines.push(`${item.title}: "${item.text}" (owner/due date to be confirmed)`);
      }
      citations = spokenActions.slice(-5).map(toCitation);
      if (!actionLines.length) {
        status = "unknown";
        answer = "No action items have been identified in this meeting so far.";
      } else {
        answer = `Action items so far:\n- ${actionLines.join("\n- ")}`;
      }
    } else if (mode === "questions") {
      const questionMessages = gathered.spoken.filter((item) => item.text.includes("?") || item.text.includes("\uFF1F"));
      const combined = [...gathered.openQuestions, ...questionMessages.slice(-5)];
      if (!combined.length) {
        status = "unknown";
        answer = "No open questions have been raised in this meeting so far.";
      } else {
        citations = combined.slice(0, 6).map(toCitation);
        answer = `Open questions in this meeting:\n- ${combined.slice(0, 6).map((q) => `${q.title}: ${q.text}`).join("\n- ")}`;
      }
    } else {
      // mode === "ask": grounded Q&A over live transcript, messages, open questions and caller-readable files.
      const tokens = tokenize(question!);
      const ranked = allItems
        .map((item) => ({ item, score: scoreMatch(tokens, `${item.title} ${item.text}`) }))
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score || (b.item.at ?? 0) - (a.item.at ?? 0))
        .slice(0, 4);
      if (!ranked.length) {
        status = "unknown";
        answer = "I did not find an answer to that in the meeting transcript, in-call messages, or meeting files you can access.";
      } else {
        citations = ranked.map((entry) => toCitation(entry.item));
        answer = `Based on the meeting so far: ${ranked.map((entry) => `${entry.item.title}: "${entry.item.text}"`).join(" • ")}`;
      }
    }

    const reply: MeetAssistantReply = {
      id: randomUUID(),
      call: input.call,
      mode,
      visibility,
      status,
      ...(question ? { question } : {}),
      answer,
      citations,
      at: now(),
    };
    await events?.publish(context, "meet.assistant.responded", { call: input.call, reply: reply.id, mode, visibility }, { subject: input.call });
    return { reply };
  }

  const askCap: Capability<AssistantAskInput> = {
    definition: {
      channels: ["http", "mcp", "cli", "automation"],
      requires: { scopes: ["read"] },
      openWorld: false,
      kind: "query",
      effect: "none",
      idempotent: true,
      execution: "inline",
      id: "meet.assistant.ask",
      module: "meet",
      version: 1,
      acts: [{ act: "read", resource: "rtc.call", target: "call" }],
      description: "Ask about a meeting in progress or request in-call AI assistance (summary, action items, open questions, or catch-up), grounded strictly in the live transcript, in-call messages, agenda and meeting files the caller is authorized to read.",
      input: {
        type: "object",
        required: ["call"],
        additionalProperties: false,
        properties: {
          call: { type: "string", minLength: 1, maxLength: 64, description: "The active call id." },
          mode: { enum: [...meetAssistantModes], description: "ask (default), summary, actions, questions, or catchup." },
          question: { type: "string", minLength: 1, maxLength: 4000, description: "Question about the meeting in progress (required when mode is ask)." },
          private: { type: "boolean", description: "Keep the answer private to you (default true for assistance modes, optional for ask)." },
          files: { type: "array", maxItems: 20, items: { type: "string", minLength: 1, maxLength: 100 }, description: "Optional Drive file ids to consider (still checked against caller/audience access)." },
        },
      },
      output: {
        type: "object",
        required: ["reply"],
        additionalProperties: false,
        properties: { reply: meetAssistantReplySchema },
      },
    },
    run: (input, context, signal) => assist(context, input, signal),
  };

  return { capabilities: [askCap] as unknown as Capability[] };
}
