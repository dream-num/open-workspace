import { randomUUID } from "node:crypto";
import { namesAgent, type AgentDelegation } from "@open-workspace/core/agent-delegation";
import { CALL_RESOURCE, callOver } from "@open-workspace/core/call";
import { callAgentCapabilities, type CallAnswerStatus, type CallAnswerView, type CallOpenQuestion, type CallSourceCitation } from "@open-workspace/core/call-agent";
import type { Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import type { ResourceRef } from "@open-workspace/core/resource";
import { addressedTask } from "@open-workspace/core/wake-name";
import { appointmentMark, carryAppointment, withAppointment } from "@open-workspace/server-core/agent-delegations";
import { readableNow, type Audiences } from "@open-workspace/server-core/audiences";
import type { CallAgentAnswers, CallAgents, CallAnswerUtterance, CallOpenQuestions } from "@open-workspace/server-core/call-agents";
import type { Calls } from "@open-workspace/server-core/calls";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { AgentAppointmentRecord, CallAnswerRecord, CallOpenQuestionRecord, MeetingRecord, MeetRepository, MessageRecord } from "./repository.ts";
import { MEETING_ORIGIN } from "./service.ts";

/*
 * Grounded meeting Q&A, Sources panel records and open questions (MA6; requirements-agent-host, AGH-150 to AGH-154,
 * AGH-010 to AGH-013; HAT-47 to HAT-50, HAT-05, HAT-06).
 *
 * - `meet.agent.ask`: answers a participant's question using what was said in the call, meeting files and Knowledge
 *   passages via `CALL_AGENT_ANSWERS`, strictly enforcing AX2 for public answers and pair intersection for private
 *   answers (`private: true`). Private answers are visible ONLY to their requester, never spoken aloud, never posted
 *   to public chat, and never included in public Sources or minutes.
 * - `meet.message.post` hook: when a person addresses the active hosting agent by name (or `@name`) in the in-call
 *   messages, the agent answers there and publishes its citations to the Sources panel (HAT-48).
 * - `meet.sources.list`: returns public cited answers and open questions (and the caller's own private answers when
 *   requested), redacting any citation whose underlying file the reader no longer has access to (AGH-011, HAT-47).
 * - `meet.openquestion.add`: notes an unanswered public question for the meeting's minutes (AGH-153, HAT-49).
 */

const WITHHELD_EN = "I cannot answer that here.";
const WITHHELD_ZH = "\u6211\u65e0\u6cd5\u5728\u8fd9\u91cc\u56de\u7b54\u8fd9\u4e2a\u95ee\u9898\u3002";

export interface MeetAnswersOptions {
  repository: MeetRepository;
  calls: Calls;
  agents(): CallAgents | undefined;
  audiences(): Audiences | undefined;
  callAnswers(): CallAgentAnswers | undefined;
  documents(): Documents | undefined;
  memberships?: Pick<Memberships, "people" | "roles">;
  events?: Pick<Events, "publish">;
  inForce(workspace: string, call: string): Promise<{ row: AgentAppointmentRecord; delegation: AgentDelegation; meeting?: MeetingRecord } | undefined>;
  capabilities(): Pick<CapabilityRegistry, "execute"> | undefined;
  log(error: unknown, message: string): void;
  now?: () => number;
}

export interface AskInput {
  call: string;
  question: string;
  private?: boolean;
  replyIn?: "message" | "voice" | "sources";
  files?: string[];
  noteIfUnknown?: boolean;
}

/** Matches either `Mochi, ...` (via wake-name) or `@Mochi ...` in an in-call message. */
export function addressedInMessage(agentName: string, text: string): string | undefined {
  const direct = addressedTask(agentName, text);
  if (direct !== undefined) return direct.trim();
  const trimmed = text.trim();
  const literal = agentName.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!literal) return undefined;
  const atMatch = new RegExp(`^@${literal}(?:[\\s,:;.!?\\u3001\\u3002\\uff0c\\uff01\\uff1f\\uff1a\\uff1b]+(.*))?$`, "iu").exec(trimmed);
  return atMatch ? (atMatch[1] ?? "").trim() : undefined;
}

const toAnswerView = (record: CallAnswerRecord, citations: CallSourceCitation[] = record.citations): CallAnswerView => ({
  id: record.id,
  call: record.call,
  visibility: record.visibility,
  channel: record.channel,
  status: record.status,
  askedBy: { id: record.askedBy, name: record.askedByName },
  agent: { id: record.agentId, name: record.agentName },
  question: record.question,
  answer: record.answer,
  citations,
  ...(record.offeredOpenQuestion ? { offeredOpenQuestion: true } : {}),
  ...(record.openQuestionId ? { openQuestionId: record.openQuestionId } : {}),
  ...(record.messageId ? { messageId: record.messageId } : {}),
  ...(record.utteranceId ? { utteranceId: record.utteranceId } : {}),
  at: record.at,
});

const toOpenQuestion = (record: CallOpenQuestionRecord): CallOpenQuestion => ({
  id: record.id,
  call: record.call,
  question: record.question,
  askedBy: { id: record.askedBy, name: record.askedByName },
  notedBy: { id: record.notedBy, name: record.notedByName },
  at: record.at,
});

export function createMeetAnswers(options: MeetAnswersOptions) {
  const { repository, calls, events, log, now = Date.now } = options;

  /** Redacts any file citation the reading participant may no longer open (AGH-011, HAT-47). */
  async function filterCitationsForReader(context: ExecutionContext, citations: readonly CallSourceCitation[]): Promise<CallSourceCitation[]> {
    const docs = options.documents();
    if (!docs || !citations.length) return [...citations];
    const reader = callerOf(context);
    return Promise.all(citations.map(async (citation) => {
      const target = citation.sourceResource?.type === FILE_RESOURCE_TYPE
        ? citation.sourceResource
        : citation.resource?.type === FILE_RESOURCE_TYPE
          ? citation.resource
          : undefined;
      if (!target) return citation;
      const allowed = await docs.allowed(reader, target.id, "read").catch(() => false);
      if (allowed) return citation;
      const { href: _href, ...rest } = citation;
      return { ...rest, title: "Restricted source", excerpt: "", restricted: true };
    }));
  }

  /** Persists a public answer to `meet_call_answers` and notifies call participants over events + live signaling. */
  async function recordPublicAnswer(context: ExecutionContext, record: CallAnswerRecord): Promise<CallAnswerRecord> {
    await repository.atomically(async (store) => {
      await store.putCallAnswer(record);
      await events?.publish(context, "meet.answer.posted", { call: record.call, answer: record.id, status: record.status }, { subject: record.call });
    });
    await options.agents()?.notifySources?.(record.workspace, record.call, record.id, record.at).catch(() => undefined);
    return record;
  }

  /** Notes an unanswered public question for the meeting's minutes (AGH-153, HAT-49). Never accepts private answers. */
  async function noteOpenQuestion(context: ExecutionContext, input: { call: string; question: string; answerId?: string; askedBy?: { id: string; name: string } }): Promise<CallOpenQuestion> {
    const text = input.question.trim();
    if (!text) throw new WorkspaceError("invalid_input", "Enter the open question to note.");
    const call = await calls.get(context, input.call);
    const participant = call && await calls.participant(context, input.call);
    const current = await options.inForce(context.workspace, input.call);
    const isAppointedAgent = Boolean(
      current &&
      appointmentMark(context) === current.delegation.id &&
      context.actor.agent?.id === current.delegation.agent.id &&
      context.actor.id === current.delegation.appointedBy,
    );
    if (isAppointedAgent) {
      const place = await options.agents()?.get(context.workspace, input.call, current!.delegation.id);
      if (!place) throw new WorkspaceError("not_found", "This agent is not in the call.");
      if (place.held) throw new WorkspaceError("conflict", "A host took over from the agent, so it is held and cannot note open questions.");
    } else if (!call || !participant || participant.admission !== "admitted") {
      throw new WorkspaceError("not_found", "There is no such call, or you are not in it.");
    }
    let askedBy = input.askedBy ?? { id: context.actor.id, name: context.actor.name };
    if (input.answerId) {
      const existing = await repository.callAnswer(context.workspace, input.call, input.answerId);
      if (!existing || existing.visibility !== "public") {
        throw new WorkspaceError("not_found", "Only public answers in this call can be noted as open questions for the minutes.");
      }
      askedBy = { id: existing.askedBy, name: existing.askedByName };
    }
    const record: CallOpenQuestionRecord = {
      id: randomUUID(),
      workspace: context.workspace,
      call: input.call,
      question: text.slice(0, 4000),
      askedBy: askedBy.id,
      askedByName: askedBy.name,
      notedBy: context.actor.id,
      notedByName: context.actor.name,
      at: now(),
    };
    await repository.atomically(async (store) => {
      await store.putOpenQuestion(record);
      if (input.answerId) await store.setAnswerOpenQuestion(context.workspace, input.call, input.answerId, record.id);
      await events?.publish(context, "meet.openquestion.noted", { call: input.call, question: record.id }, { subject: input.call });
    });
    await options.agents()?.notifySources?.(context.workspace, input.call, record.id, record.at).catch(() => undefined);
    return toOpenQuestion(record);
  }

  /** Asks the hosting agent a grounded question in a live call (AGH-150 to AGH-154). */
  async function ask(context: ExecutionContext, input: AskInput, signal?: AbortSignal): Promise<{ answer: CallAnswerView }> {
    const question = input.question.trim();
    if (!question) throw new WorkspaceError("invalid_input", "Enter a question for the agent.");
    const isPrivate = Boolean(input.private);
    if (isPrivate && input.replyIn === "voice") {
      throw new WorkspaceError("invalid_input", "A private answer cannot be spoken aloud to the call.");
    }

    const call = await calls.get(context, input.call);
    const participant = call && await calls.participant(context, input.call);
    if (namesAgent(context) || participant?.kind === "agent") {
      throw new WorkspaceError("forbidden", "An agent cannot ask another agent questions in a call; only human participants may ask (AGH-027).");
    }
    if (!call || !participant || participant.admission !== "admitted") {
      throw new WorkspaceError("not_found", "There is no such call, or you are not in it.");
    }
    if (callOver(call.state)) throw new WorkspaceError("conflict", "This call has ended.");

    const current = await options.inForce(context.workspace, input.call);
    if (!current) throw new WorkspaceError("not_found", "No agent is appointed to this call.");
    const { row, delegation, meeting } = current;
    const agents = options.agents();
    const place = await agents?.get(context.workspace, input.call, delegation.id);
    if (!place) throw new WorkspaceError("not_found", "This agent is not in the call.");
    if (place.held) throw new WorkspaceError("conflict", "A host took over from the agent, so it is held and cannot answer right now.");

    const answerer = options.callAnswers();
    if (!answerer) throw new WorkspaceError("not_configured", "Meeting question answering needs the Copilot module.");

    // Build the appointer's context for Knowledge / Drive grounding (always bounded by AX2 or pair intersection).
    const [roles, people] = await Promise.all([
      options.memberships?.roles?.(context.workspace, [delegation.appointedBy]).catch(() => undefined),
      options.memberships?.people(context.workspace, [delegation.appointedBy]).catch(() => []),
    ]);
    const hostRole = roles?.get(delegation.appointedBy) ?? "member";
    const hostName = people?.[0]?.name ?? delegation.appointedBy;
    const appointer: ExecutionContext = {
      workspace: context.workspace,
      role: hostRole,
      actor: { id: delegation.appointedBy, name: hostName, kind: "person" },
      scopes: ["read"],
      channel: context.channel,
      requestId: randomUUID(),
      ...(context.localization ? { localization: context.localization } : {}),
    };

    // Gather what was said in the call: live captions + public in-call messages.
    const since = isPrivate ? participant.joinedAt : undefined;
    const [rawCaptions, rawMessages] = await Promise.all([
      agents?.callCaptions?.(context.workspace, input.call, { ...(since !== undefined ? { since } : {}), limit: 40 }).catch(() => []) ?? [],
      repository.messages(context.workspace, input.call, 40),
    ]);
    const spoken: CallAnswerUtterance[] = [];
    for (const cap of rawCaptions) {
      if (cap.byAgent || !cap.text.trim()) continue;
      spoken.push({ speaker: cap.participant, text: cap.text, at: cap.startAt, kind: "transcript" });
    }
    for (const msg of rawMessages) {
      if (msg.byAgent || !msg.text.trim()) continue;
      if (since !== undefined && msg.at < since) continue;
      if (msg.text.trim() === question && msg.author === context.actor.id) continue;
      spoken.push({ speaker: msg.authorName, text: msg.text, at: msg.at, kind: "message" });
    }
    spoken.sort((left, right) => left.at - right.at);

    const files = [...new Set([...(meeting?.files ?? []), ...(input.files ?? [])])];
    const language = row.settings.language ?? meeting?.languages?.caption ?? meeting?.languages?.transcription;
    const isZh = Boolean(language?.toLowerCase().startsWith("zh"));

    const verify = async () => {
      const still = await options.inForce(context.workspace, input.call);
      if (!still || still.delegation.id !== delegation.id) {
        throw new WorkspaceError("forbidden", "The agent's appointment has ended.");
      }
      const livePlace = await agents?.get(context.workspace, input.call, delegation.id);
      if (!livePlace) throw new WorkspaceError("not_found", "This agent is no longer in the call.");
      if (livePlace.held) throw new WorkspaceError("conflict", "A host took over from the agent, so it is held and cannot answer right now.");
    };

    const result = await answerer.answer({
      call: input.call,
      delegation,
      appointer,
      requester: context,
      question,
      private: isPrivate,
      spoken,
      files,
      ...(language ? { language } : {}),
      ...(row.settings.skill ? { skill: row.settings.skill } : {}),
      ...(row.settings.instructions ? { instructions: row.settings.instructions } : {}),
      verify,
    }, signal);

    await verify();

    // Private answer: stored ONLY for `context.actor.id`, never spoken, never posted publicly, never in minutes (AGH-154, HAT-50).
    if (isPrivate) {
      const record: CallAnswerRecord = {
        id: randomUUID(),
        workspace: context.workspace,
        call: input.call,
        visibility: "private",
        recipient: context.actor.id,
        channel: "private",
        status: result.status,
        askedBy: context.actor.id,
        askedByName: context.actor.name,
        agentId: delegation.agent.id,
        agentName: place.participant.user.name,
        question,
        answer: result.answer,
        citations: result.citations,
        at: now(),
      };
      await repository.putCallAnswer(record);
      return { answer: toAnswerView(record) };
    }

    // Final AX2 re-check right before speaking or posting publicly (AGH-011, HAT-05).
    let status = result.status;
    let answerText = result.answer;
    let citations = result.citations;
    let checked = result.checked;
    let revision = result.revision;
    let offeredOpenQuestion = result.offeredOpenQuestion;
    const audiences = options.audiences();
    const callRef: ResourceRef = { workspace: context.workspace, type: CALL_RESOURCE, id: input.call };
    if (status === "answered" && checked.length > 0) {
      if (!audiences) {
        status = "withheld";
        answerText = isZh ? WITHHELD_ZH : WITHHELD_EN;
        citations = [];
        checked = [];
        offeredOpenQuestion = false;
      } else {
        const finalCheck = await readableNow(audiences, callRef, checked);
        if (!finalCheck.all) {
          status = "withheld";
          answerText = isZh ? WITHHELD_ZH : WITHHELD_EN;
          citations = [];
          checked = [];
          offeredOpenQuestion = false;
        } else if (finalCheck.revision) {
          revision = finalCheck.revision;
        }
      }
    }

    const replyIn = input.replyIn ?? "message";
    if (replyIn === "voice") {
      // Dispatch `meet.agent.say` through the capability pipeline under the appointment mark so AX1 delegation lists
      // (`free`/`ask`/`never`), AX2 source re-checks, and `AUDIT_LOG` apply with zero bypass (AGH-001, AGH-011).
      const registry = options.capabilities();
      if (!registry) throw new WorkspaceError("not_configured", "Capability pipeline is unavailable, so the agent cannot speak.");
      const marked = withAppointment({
        ...appointer,
        actor: { id: delegation.appointedBy, name: hostName, kind: "person", agent: { id: delegation.agent.id, name: delegation.agent.name } },
        scopes: ["read", "write"],
        channel: "page",
      }, delegation);
      const spokenContext = carryAppointment(marked, {
        ...marked,
        requestId: randomUUID(),
        correlationId: context.correlationId ?? context.requestId,
      });
      const said = await registry.execute("meet.agent.say", {
        call: input.call,
        text: answerText,
        ...(checked.length ? { sources: checked } : {}),
        ...(revision ? { audience: revision } : {}),
        ...(language ? { language } : {}),
        answer: {
          question,
          askedBy: { id: context.actor.id, name: context.actor.name },
          status,
          citations,
          ...(offeredOpenQuestion ? { offeredOpenQuestion: true } : {}),
        },
      }, spokenContext, signal) as { utterance: string; answerId?: string };
      const saved = said.answerId ? await repository.callAnswer(context.workspace, input.call, said.answerId) : undefined;
      if (saved) {
        if (input.noteIfUnknown && status === "unknown") {
          const noted = await noteOpenQuestion(context, { call: input.call, question, answerId: saved.id });
          saved.openQuestionId = noted.id;
        }
        return { answer: toAnswerView(saved) };
      }
    }

    // Post to in-call messages (default for public questions; HAT-48) and record in Sources panel.
    let messageId: string | undefined;
    if (replyIn === "message") {
      const msg: MessageRecord = {
        id: randomUUID(),
        workspace: context.workspace,
        meeting: call.origin.type === MEETING_ORIGIN ? call.origin.id : "",
        call: input.call,
        author: delegation.agent.id,
        authorName: place.participant.user.name,
        byAgent: true,
        text: answerText.slice(0, 4000),
        at: now(),
      };
      messageId = msg.id;
      await repository.atomically(async (store) => {
        await store.putMessage(msg);
        await events?.publish(context, "meet.message.posted", { call: input.call, message: msg.id }, { subject: input.call });
      });
    }

    const record: CallAnswerRecord = {
      id: randomUUID(),
      workspace: context.workspace,
      call: input.call,
      visibility: "public",
      channel: replyIn === "voice" ? "voice" : "message",
      status,
      askedBy: context.actor.id,
      askedByName: context.actor.name,
      agentId: delegation.agent.id,
      agentName: place.participant.user.name,
      question,
      answer: answerText,
      citations,
      ...(offeredOpenQuestion ? { offeredOpenQuestion: true } : {}),
      ...(messageId ? { messageId } : {}),
      at: now(),
    };
    await recordPublicAnswer(context, record);
    if (input.noteIfUnknown && status === "unknown") {
      const noted = await noteOpenQuestion(context, { call: input.call, question, answerId: record.id });
      record.openQuestionId = noted.id;
    }
    return { answer: toAnswerView(record) };
  }

  /** Lists public cited answers and open questions for a call, plus the caller's own private answers when asked. */
  async function listSources(context: ExecutionContext, input: { call: string; includePrivate?: boolean }) {
    const participant = await calls.participant(context, input.call);
    if (!participant || (participant.admission !== "admitted" && participant.admission !== "left")) {
      throw new WorkspaceError("not_found", "There is no such call, or you are not in it.");
    }
    const [publicRows, openRows, privateRows] = await Promise.all([
      repository.callAnswers(context.workspace, input.call, { visibility: "public" }),
      repository.openQuestions(context.workspace, input.call),
      input.includePrivate
        ? repository.callAnswers(context.workspace, input.call, { visibility: "private", privateFor: context.actor.id })
        : Promise.resolve([]),
    ]);
    const answers = await Promise.all(publicRows.map(async (entry) => toAnswerView(entry, await filterCitationsForReader(context, entry.citations))));
    const privateAnswers = input.includePrivate
      ? await Promise.all(privateRows.map(async (entry) => toAnswerView(entry, await filterCitationsForReader(context, entry.citations))))
      : undefined;
    return {
      answers,
      ...(privateAnswers !== undefined ? { privateAnswers } : {}),
      openQuestions: openRows.map(toOpenQuestion),
    };
  }

  /**
   * Called after a person posts an in-call message (`meet.message.post`): if it addresses the active hosting agent by
   * name, answers in the in-call messages and publishes citations to Sources (AGH-150, HAT-48). Never blocks or breaks
   * message posting (AGH-105), and never triggers on agent-authored messages (AGH-027).
   */
  function onMessagePosted(context: ExecutionContext, callId: string, message: MessageRecord) {
    if (message.byAgent || namesAgent(context)) return;
    void (async () => {
      const current = await options.inForce(context.workspace, callId);
      if (!current) return;
      if (message.author === current.delegation.agent.id) return;
      // Ignore messages authored by ANY agent participant in the call (hosting or attending; AGH-027).
      const allAgents = await options.agents()?.list?.(context.workspace, callId).catch(() => []) ?? [];
      if (allAgents.some((entry) => entry.participant.user.id === message.author)) return;
      const question = addressedInMessage(current.delegation.agent.name, message.text);
      if (!question) return;
      const place = await options.agents()?.get(context.workspace, callId, current.delegation.id);
      if (!place || place.held) return;
      const answerer = options.callAnswers();
      if (!answerer) return;
      const ready = await answerer.available(context).catch(() => ({ state: "not_enabled" as const }));
      if (ready.state !== "ready") return;
      await ask(context, { call: callId, question, replyIn: "message" });
    })().catch((error) => log(error, "Answering an in-call message addressed to the hosting agent failed"));
  }

  async function askAvailability(context: ExecutionContext): Promise<Availability> {
    const answerer = options.callAnswers();
    if (!answerer) return { state: "not_configured", reason: "Meeting question answering needs the Copilot module." };
    return answerer.available(context);
  }

  const capabilities: Capability[] = [
    {
      definition: callAgentCapabilities.ask,
      availability: askAvailability,
      run: (input, context, signal) => ask(context, input as unknown as AskInput, signal),
    },
    {
      definition: callAgentCapabilities.sources,
      run: (input, context) => listSources(context, input as { call: string; includePrivate?: boolean }),
    },
    {
      definition: callAgentCapabilities.noteOpenQuestion,
      run: async (input, context) => ({ openQuestion: await noteOpenQuestion(context, input as { call: string; question: string; answerId?: string }) }),
    },
  ];

  const openQuestionsPort: CallOpenQuestions = {
    async list(workspace, call) {
      return (await repository.openQuestions(workspace, call)).map(toOpenQuestion);
    },
  };

  return { capabilities, ask, listSources, noteOpenQuestion, recordPublicAnswer, onMessagePosted, openQuestionsPort };
}
