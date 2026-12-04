import { randomInt, randomUUID } from "node:crypto";
import { namesAgent, type AgentDelegation } from "@open-workspace/core/agent-delegation";
import { callOver, hosts, type AdmissionDecision, type CallOrigin, type CallView, type ParticipantView } from "@open-workspace/core/call";
import {
  interactionCapabilities, INTERACTION_LIMITS, isReactionEmoji,
  type BreakoutBroadcastView, type BreakoutRoomView, type BreakoutSessionView,
  type CallReaction, type PollKind, type PollOptionView, type PollView,
  type QuestionSort, type QuestionState, type QuestionView, type QuizSummary,
  type ReactionEmoji, type ReactionSummary,
} from "@open-workspace/core/call-interaction";
import type { Availability } from "@open-workspace/core/capability";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { appointmentMark, type HostAct, type HostActs } from "@open-workspace/server-core/agent-delegations";
import type { CallAgents } from "@open-workspace/server-core/call-agents";
import type { CallOriginRules, Calls } from "@open-workspace/server-core/calls";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type {
  AgentAppointmentRecord, BreakoutRoomRecord, BreakoutSessionRecord,
  MeetingRecord, MeetRepository, PollRecord, PollVoteRecord, QuestionRecord,
} from "./repository.ts";

/*
 * In-call interaction (MA7; AGH-160 to AGH-165; HAT-51 to HAT-55; issue #1020):
 * polls, quick quizzes, Q&A queue, emoji reactions and breakout rooms.
 *
 * - Every feature works for people and programs with zero model dependency (AGH-160, AGP-072).
 * - The hosting agent operates the host-controlled capabilities through HOST_ACTS under its active appointment.
 * - Anonymous polls and quizzes keep voter receipts in `meet_poll_voters` and ballots in `meet_poll_votes` with
 *   no voter_id or voter_name, so individual choices and scores can never be linked back to a participant.
 * - Individual emoji reactions stay ephemeral in memory and on live signaling (`calls.broadcastLive`), never
 *   stored in the database and never emitted on the business event bus (AGH-046). Aggregate counts returned to
 *   agents never include sender names (AGH-163, HAT-54).
 * - Breakout rooms run as real RTC calls (`origin: { type: "meet.breakout", id: roomId }`) with admission rules
 *   enforcing assignment and host access, optional timer with 30-second countdown, help requests, host broadcasts
 *   and clean closure returning everyone to the main call (AGH-164, HAT-55).
 */

export const BREAKOUT_ORIGIN = "meet.breakout";

export interface InteractionServiceOptions {
  repository: MeetRepository;
  calls: Calls;
  events?: Pick<Events, "publish" | "listen">;
  memberships?: Pick<Memberships, "people">;
  agents?: () => CallAgents | undefined;
  inForce?: (workspace: string, call: string) => Promise<{ row: AgentAppointmentRecord; delegation: AgentDelegation; meeting?: MeetingRecord } | undefined>;
  onUse?: () => void;
  available?: (context: ExecutionContext) => Promise<Availability>;
  now?: () => number;
  log?: (error: unknown, message: string) => void;
}

interface EphemeralReaction {
  id: string;
  emoji: ReactionEmoji;
  at: number;
  senderName: string;
}

interface RateBucket {
  tokens: number;
  lastRefillAt: number;
}

const keyOf = (workspace: string, call: string) => `${workspace}\u0000${call}`;

export function createInteractionService(options: InteractionServiceOptions) {
  const { repository, calls, events } = options;
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => undefined);

  /** Ephemeral per-call reactions buffer (in-memory only; never persisted, never on business event bus). */
  const reactionBuffers = new Map<string, EphemeralReaction[]>();
  /** Per-(workspace, call, user) token bucket for reaction rate limiting. */
  const reactionBuckets = new Map<string, RateBucket>();

  let boundHostActs: HostActs | undefined;

  const systemContext = (workspace: string): ExecutionContext => ({
    workspace,
    actor: SYSTEM_ACTOR,
    scopes: [],
    channel: "automation",
    requestId: randomUUID(),
  });

  async function publish(context: ExecutionContext, type: string, call: string, data: Record<string, unknown>) {
    await events?.publish(context, type, { call, ...data }, { subject: call }).catch((error) => log(error, `Publishing ${type} failed`));
  }

  /* ---- Authorization helpers (strict participant, host/co-host & AX1 appointed hosting agent checks) ---- */

  interface VerifiedCaller {
    call: CallView;
    participant: ParticipantView;
    isHost: boolean;
    isAgent: boolean;
    actorId: string;
    actorName: string;
  }

  async function verifyAppointedAgent(context: ExecutionContext, callId: string, mutating: boolean): Promise<VerifiedCaller> {
    const current = await options.inForce?.(context.workspace, callId);
    if (!current) throw new WorkspaceError("forbidden", "No hosting agent appointment is in force for this call.");
    const mark = appointmentMark(context);
    if (
      mark !== current.delegation.id ||
      context.actor.agent?.id !== current.delegation.agent.id ||
      context.actor.id !== current.delegation.appointedBy
    ) {
      throw new WorkspaceError("forbidden", "Only the hosting agent appointed to this call may act here.");
    }
    const call = await calls.get(context, callId);
    if (!call) throw new WorkspaceError("not_found", "This call is unavailable to you.");
    if (mutating && callOver(call.state)) throw new WorkspaceError("conflict", "This call has ended.");
    const place = await options.agents?.()?.get(context.workspace, callId, current.delegation.id);
    if (!place || place.participant.admission !== "admitted") {
      throw new WorkspaceError("forbidden", "The appointed agent is not admitted to this call.");
    }
    if (mutating && place.held) {
      throw new WorkspaceError("conflict", "A host took over from the agent, so it is held and cannot act.");
    }
    return {
      call,
      participant: place.participant,
      isHost: true,
      isAgent: true,
      actorId: current.delegation.agent.id,
      actorName: place.participant.user.name,
    };
  }

  /** Verifies the caller may read interaction artifacts of a call (admitted participant, post-call attendee, or active hosting agent). */
  async function requireReader(context: ExecutionContext, callId: string): Promise<VerifiedCaller> {
    options.onUse?.();
    if (namesAgent(context)) {
      return verifyAppointedAgent(context, callId, false);
    }
    const call = await calls.get(context, callId);
    if (!call) throw new WorkspaceError("not_found", "This call is unavailable to you.");
    const participant = await calls.participant(context, callId);
    if (!participant) throw new WorkspaceError("not_found", "This call is unavailable to you.");
    const admitted = participant.admission === "admitted" || (callOver(call.state) && participant.joinedAt !== undefined);
    if (!admitted) throw new WorkspaceError("forbidden", "Join the call before reading its activities.");
    return {
      call,
      participant,
      isHost: hosts(participant.role),
      isAgent: false,
      actorId: context.actor.id,
      actorName: participant.user.name,
    };
  }

  /** Verifies an admitted human participant in a running call (agents do not vote or send reactions as participants). */
  async function requireAdmittedPerson(context: ExecutionContext, callId: string, actionLabel: string): Promise<VerifiedCaller> {
    options.onUse?.();
    if (namesAgent(context)) {
      throw new WorkspaceError("forbidden", `An agent cannot ${actionLabel} as a participant.`);
    }
    const call = await calls.get(context, callId);
    if (!call) throw new WorkspaceError("not_found", "This call is unavailable to you.");
    if (callOver(call.state)) throw new WorkspaceError("conflict", "This call has ended.");
    const participant = await calls.participant(context, callId);
    if (!participant || participant.admission !== "admitted") {
      throw new WorkspaceError("forbidden", `Join the call before you ${actionLabel}.`);
    }
    return {
      call,
      participant,
      isHost: hosts(participant.role),
      isAgent: false,
      actorId: context.actor.id,
      actorName: participant.user.name,
    };
  }

  /** Verifies an admitted host/co-host OR the appointed hosting agent (not held/stopped) of a running call. */
  async function requireHost(context: ExecutionContext, callId: string): Promise<VerifiedCaller> {
    options.onUse?.();
    if (namesAgent(context)) {
      return verifyAppointedAgent(context, callId, true);
    }
    const call = await calls.get(context, callId);
    if (!call) throw new WorkspaceError("not_found", "This call is unavailable to you.");
    if (callOver(call.state)) throw new WorkspaceError("conflict", "This call has ended.");
    const participant = await calls.participant(context, callId);
    if (!participant || participant.admission !== "admitted") {
      throw new WorkspaceError("forbidden", "Join the call as a host or co-host to manage this activity.");
    }
    if (!hosts(participant.role)) {
      throw new WorkspaceError("forbidden", "Only a host or co-host can manage this activity.");
    }
    return {
      call,
      participant,
      isHost: true,
      isAgent: false,
      actorId: context.actor.id,
      actorName: participant.user.name,
    };
  }

  /* ---- 1 & 5. Polls & Quick Quizzes (AGH-160, AGH-161, AGH-165; HAT-51, HAT-52, HAT-55) ---- */

  function buildPollView(
    record: PollRecord,
    votes: PollVoteRecord[],
    voters: string[],
    viewerId: string,
    viewerIsHost: boolean,
  ): PollView {
    const canSeeCounts = viewerIsHost || record.showResults || record.state === "closed";
    const revealAnswer = record.kind === "quiz" && (viewerIsHost || record.state === "closed");
    const correctSet = new Set(record.correctOptions ?? []);

    const counts = new Map<string, number>();
    const namedVoters = new Map<string, { id: string; name: string }[]>();
    for (const opt of record.options) {
      counts.set(opt.id, 0);
      if (!record.anonymous) namedVoters.set(opt.id, []);
    }
    for (const vote of votes) {
      for (const optId of vote.optionIds) {
        counts.set(optId, (counts.get(optId) ?? 0) + 1);
        if (!record.anonymous && vote.voterId && vote.voterName) {
          namedVoters.get(optId)?.push({ id: vote.voterId, name: vote.voterName });
        }
      }
    }

    const optionsView: PollOptionView[] = record.options.map((opt) => ({
      id: opt.id,
      text: opt.text,
      ...(canSeeCounts ? { votes: counts.get(opt.id) ?? 0 } : {}),
      // CRITICAL: Anonymous polls NEVER include voter identities, even for hosts or after close.
      ...(canSeeCounts && !record.anonymous ? { voters: namedVoters.get(opt.id) ?? [] } : {}),
      ...(revealAnswer ? { correct: correctSet.has(opt.id) } : {}),
    }));

    let quizSummary: QuizSummary | undefined;
    if (record.kind === "quiz" && (record.state === "closed" || viewerIsHost)) {
      const totalResponses = votes.length;
      const correctCount = votes.filter((v) => v.isCorrect === true).length;
      const accuracy = totalResponses === 0 ? 0 : Math.round((correctCount / totalResponses) * 100);
      quizSummary = {
        totalResponses,
        correctCount,
        accuracy,
        // CRITICAL: Anonymous quizzes NEVER expose individual participant scores!
        ...(!record.anonymous && record.state === "closed"
          ? {
            scores: votes
              .filter((v): v is PollVoteRecord & { voterId: string; voterName: string } => Boolean(v.voterId && v.voterName))
              .map((v) => ({
                userId: v.voterId,
                name: v.voterName,
                correct: v.isCorrect === true,
                score: v.isCorrect === true ? 100 : 0,
              })),
          }
          : {}),
      };
    }

    return {
      id: record.id,
      call: record.call,
      kind: record.kind,
      question: record.question,
      options: optionsView,
      multipleChoice: record.multipleChoice,
      anonymous: record.anonymous,
      showResults: record.showResults,
      state: record.state,
      totalVotes: votes.length,
      hasVoted: voters.includes(viewerId),
      ...(revealAnswer && record.correctOptions ? { correctOptionIds: [...record.correctOptions] } : {}),
      ...(revealAnswer && record.explanation ? { explanation: record.explanation } : {}),
      ...(quizSummary ? { quizSummary } : {}),
      createdBy: { id: record.createdBy, name: record.createdByName },
      createdAt: record.createdAt,
      ...(record.closedAt !== undefined ? { closedAt: record.closedAt } : {}),
    };
  }

  async function pollCreate(context: ExecutionContext, input: {
    call: string;
    kind?: PollKind;
    question: string;
    options: string[];
    multipleChoice?: boolean;
    anonymous?: boolean;
    showResults?: boolean;
    correctOptions?: number[];
    explanation?: string;
  }): Promise<{ poll: PollView }> {
    const verified = await requireHost(context, input.call);
    const kind: PollKind = input.kind ?? "poll";
    const question = input.question.trim();
    if (!question) throw new WorkspaceError("invalid_input", "A poll question cannot be blank.");
    const cleaned = input.options.map((text) => text.trim()).filter(Boolean);
    if (cleaned.length < INTERACTION_LIMITS.minPollOptions || cleaned.length > INTERACTION_LIMITS.maxPollOptions) {
      throw new WorkspaceError("invalid_input", `A ${kind} needs between ${INTERACTION_LIMITS.minPollOptions} and ${INTERACTION_LIMITS.maxPollOptions} non-empty options.`);
    }
    const multipleChoice = Boolean(input.multipleChoice);
    const anonymous = Boolean(input.anonymous);
    const showResults = input.showResults ?? (kind === "poll");
    const optionRecords = cleaned.map((text, index) => ({ id: `opt_${index + 1}`, text }));

    let correctOptions: string[] | undefined;
    if (kind === "quiz") {
      if (!input.correctOptions?.length) {
        throw new WorkspaceError("invalid_input", "A quick quiz must name at least one correct option index.");
      }
      const uniqueIndices = [...new Set(input.correctOptions)];
      if (!multipleChoice && uniqueIndices.length !== 1) {
        throw new WorkspaceError("invalid_input", "A single-choice quiz must have exactly one correct option.");
      }
      for (const idx of uniqueIndices) {
        if (!Number.isInteger(idx) || idx < 0 || idx >= optionRecords.length) {
          throw new WorkspaceError("invalid_input", `Correct option index ${idx} is out of range.`);
        }
      }
      correctOptions = uniqueIndices.sort((a, b) => a - b).map((idx) => optionRecords[idx].id);
    } else if (input.correctOptions?.length) {
      throw new WorkspaceError("invalid_input", "Only quick quizzes (kind: \"quiz\") accept correctOptions.");
    }

    const record: PollRecord = {
      id: randomUUID(),
      workspace: context.workspace,
      call: input.call,
      kind,
      question,
      options: optionRecords,
      ...(correctOptions ? { correctOptions } : {}),
      ...(input.explanation?.trim() ? { explanation: input.explanation.trim() } : {}),
      multipleChoice,
      anonymous,
      showResults,
      state: "open",
      createdBy: verified.actorId,
      createdByName: verified.actorName,
      createdAt: now(),
    };
    await repository.putPoll(record);
    await publish(context, "meet.poll.opened", input.call, { poll: record.id, kind: record.kind, by: verified.actorId });
    return { poll: buildPollView(record, [], [], verified.actorId, true) };
  }

  async function pollVote(context: ExecutionContext, input: {
    call: string;
    poll: string;
    options: string[];
  }): Promise<{ poll: PollView }> {
    const verified = await requireAdmittedPerson(context, input.call, "vote in a poll");
    const uniqueSelected = [...new Set(input.options)];
    if (!uniqueSelected.length) throw new WorkspaceError("invalid_input", "Choose at least one option.");

    const result = await repository.atomically(async (store) => {
      const record = await store.poll(context.workspace, input.poll);
      if (!record || record.call !== input.call) throw new WorkspaceError("not_found", "This poll is unavailable.");
      if (record.state !== "open") throw new WorkspaceError("conflict", "This poll is already closed.");
      if (!record.multipleChoice && uniqueSelected.length !== 1) {
        throw new WorkspaceError("invalid_input", "Choose exactly one option for this poll.");
      }
      const validIds = new Set(record.options.map((o) => o.id));
      for (const optId of uniqueSelected) {
        if (!validIds.has(optId)) throw new WorkspaceError("invalid_input", `Option "${optId}" is not part of this poll.`);
      }

      const votedAt = now();
      const firstVote = await store.recordPollVoter(context.workspace, record.id, verified.actorId, votedAt);
      if (!firstVote) throw new WorkspaceError("conflict", "You have already voted in this poll.");

      let isCorrect: boolean | undefined;
      if (record.kind === "quiz" && record.correctOptions) {
        const expected = [...record.correctOptions].sort();
        const actual = [...uniqueSelected].sort();
        isCorrect = expected.length === actual.length && expected.every((v, i) => v === actual[i]);
      }

      const vote: PollVoteRecord = {
        id: randomUUID(),
        workspace: context.workspace,
        poll: record.id,
        // CRITICAL: Never store voterId or voterName on anonymous ballots, and decouple votedAt
        // from meet_poll_voters.voted_at so anonymous ballots cannot be linked to voters by timestamp!
        ...(!record.anonymous ? { voterId: verified.actorId, voterName: verified.actorName } : {}),
        optionIds: uniqueSelected,
        ...(isCorrect !== undefined ? { isCorrect } : {}),
        votedAt: record.anonymous ? record.createdAt : votedAt,
      };
      await store.putPollVote(vote);
      const votes = await store.pollVotes(context.workspace, record.id);
      const voters = await store.pollVoters(context.workspace, record.id);
      return { record, votes, voters };
    });

    // Strip actor identity from business events on anonymous votes.
    await publish(
      result.record.anonymous ? systemContext(context.workspace) : context,
      "meet.poll.voted",
      input.call,
      { poll: result.record.id, totalVotes: result.votes.length },
    );
    return { poll: buildPollView(result.record, result.votes, result.voters, verified.actorId, verified.isHost) };
  }

  async function pollClose(context: ExecutionContext, input: {
    call: string;
    poll: string;
    showResults?: boolean;
  }): Promise<{ poll: PollView }> {
    const verified = await requireHost(context, input.call);
    const result = await repository.atomically(async (store) => {
      const record = await store.poll(context.workspace, input.poll);
      if (!record || record.call !== input.call) throw new WorkspaceError("not_found", "This poll is unavailable.");
      const alreadyClosed = record.state === "closed";
      const updated: PollRecord = {
        ...record,
        state: "closed",
        showResults: input.showResults ?? true,
        closedAt: record.closedAt ?? now(),
        closedBy: record.closedBy ?? verified.actorId,
      };
      await store.putPoll(updated);
      const votes = await store.pollVotes(context.workspace, updated.id);
      const voters = await store.pollVoters(context.workspace, updated.id);
      return { record: updated, votes, voters, alreadyClosed };
    });

    if (!result.alreadyClosed) {
      await publish(context, "meet.poll.closed", input.call, {
        poll: result.record.id,
        kind: result.record.kind,
        totalVotes: result.votes.length,
        by: verified.actorId,
      });
    }
    return { poll: buildPollView(result.record, result.votes, result.voters, verified.actorId, true) };
  }

  async function pollGet(context: ExecutionContext, input: {
    call: string;
    poll?: string;
    kind?: PollKind;
  }): Promise<{ poll?: PollView; polls: PollView[] }> {
    const verified = await requireReader(context, input.call);
    if (input.poll) {
      const record = await repository.poll(context.workspace, input.poll);
      if (!record || record.call !== input.call) throw new WorkspaceError("not_found", "This poll is unavailable.");
      const [votes, voters] = await Promise.all([
        repository.pollVotes(context.workspace, record.id),
        repository.pollVoters(context.workspace, record.id),
      ]);
      const view = buildPollView(record, votes, voters, verified.actorId, verified.isHost);
      return { poll: view, polls: [view] };
    }
    const all = (await repository.polls(context.workspace, input.call))
      .filter((p) => !input.kind || p.kind === input.kind);
    const polls = await Promise.all(all.map(async (record) => {
      const [votes, voters] = await Promise.all([
        repository.pollVotes(context.workspace, record.id),
        repository.pollVoters(context.workspace, record.id),
      ]);
      return buildPollView(record, votes, voters, verified.actorId, verified.isHost);
    }));
    return { polls };
  }

  /* ---- 2. Q&A Queue (AGH-162; HAT-53) ---- */

  function buildQuestionView(
    record: QuestionRecord,
    upvoters: Set<string>,
    viewerId: string,
  ): QuestionView {
    return {
      id: record.id,
      call: record.call,
      text: record.text,
      anonymous: record.anonymous,
      ...(!record.anonymous && record.authorId && record.authorName
        ? { author: { id: record.authorId, name: record.authorName } }
        : {}),
      state: record.state,
      upvotes: upvoters.size,
      upvotedByMe: upvoters.has(viewerId),
      ...(record.answerText !== undefined ? { answerText: record.answerText } : {}),
      ...(record.answeredBy && record.answeredByName ? { answeredBy: { id: record.answeredBy, name: record.answeredByName } } : {}),
      ...(record.assignedTo && record.assignedToName ? { assignedTo: { id: record.assignedTo, name: record.assignedToName } } : {}),
      ...(record.answeredAt !== undefined ? { answeredAt: record.answeredAt } : {}),
      createdAt: record.createdAt,
    };
  }

  async function questionSubmit(context: ExecutionContext, input: {
    call: string;
    text: string;
    anonymous?: boolean;
  }): Promise<{ question: QuestionView }> {
    const verified = await requireAdmittedPerson(context, input.call, "submit a question");
    const text = input.text.trim();
    if (!text) throw new WorkspaceError("invalid_input", "A question cannot be blank.");
    const anonymous = Boolean(input.anonymous);
    const record: QuestionRecord = {
      id: randomUUID(),
      workspace: context.workspace,
      call: input.call,
      ...(!anonymous ? { authorId: verified.actorId, authorName: verified.actorName } : {}),
      anonymous,
      text,
      state: "open",
      createdAt: now(),
    };
    await repository.putQuestion(record);
    // Strip actor identity from business events on anonymous questions.
    await publish(anonymous ? systemContext(context.workspace) : context, "meet.question.submitted", input.call, { question: record.id });
    return { question: buildQuestionView(record, new Set(), verified.actorId) };
  }

  async function questionList(context: ExecutionContext, input: {
    call: string;
    state?: "all" | QuestionState;
    sort?: QuestionSort;
  }): Promise<{ questions: QuestionView[] }> {
    const verified = await requireReader(context, input.call);
    const [records, votes] = await Promise.all([
      repository.questions(context.workspace, input.call),
      repository.questionVotes(context.workspace, input.call),
    ]);
    const votesByQ = new Map<string, Set<string>>();
    for (const v of votes) {
      let set = votesByQ.get(v.question);
      if (!set) { set = new Set(); votesByQ.set(v.question, set); }
      set.add(v.userId);
    }
    const filter = input.state ?? "all";
    const visible = records.filter((q) => {
      if (q.state === "hidden" && !verified.isHost) return false;
      if (filter !== "all" && q.state !== filter) return false;
      return true;
    });
    const views = visible.map((q) => buildQuestionView(q, votesByQ.get(q.id) ?? new Set(), verified.actorId));
    const sort = input.sort ?? "popular";
    views.sort((a, b) => {
      if (sort === "oldest") return a.createdAt - b.createdAt || a.id.localeCompare(b.id);
      if (sort === "newest") return b.createdAt - a.createdAt || b.id.localeCompare(a.id);
      // Popular: highest upvotes first, then oldest first (FIFO tie-break).
      return b.upvotes - a.upvotes || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
    });
    return { questions: views };
  }

  async function questionVote(context: ExecutionContext, input: {
    call: string;
    question: string;
    upvote?: boolean;
  }): Promise<{ question: QuestionView }> {
    const verified = await requireAdmittedPerson(context, input.call, "vote on a question");
    const upvote = input.upvote ?? true;
    const result = await repository.atomically(async (store) => {
      const record = await store.question(context.workspace, input.question);
      if (!record || record.call !== input.call || record.state === "hidden") {
        throw new WorkspaceError("not_found", "This question is unavailable.");
      }
      await store.setQuestionVote(context.workspace, record.id, verified.actorId, upvote, now());
      const allVotes = await store.questionVotes(context.workspace, input.call);
      const upvoters = new Set(allVotes.filter((v) => v.question === record.id).map((v) => v.userId));
      return { record, upvoters };
    });
    await publish(context, "meet.question.voted", input.call, { question: result.record.id, upvotes: result.upvoters.size });
    return { question: buildQuestionView(result.record, result.upvoters, verified.actorId) };
  }

  async function questionAnswer(context: ExecutionContext, input: {
    call: string;
    question: string;
    answer?: string;
    assignedTo?: string;
  }): Promise<{ question: QuestionView }> {
    const verified = await requireHost(context, input.call);
    let assignedName: string | undefined;
    if (input.assignedTo) {
      const participants = await calls.participants?.(context, input.call) ?? [];
      const matched = participants.find((p) => p.user.id === input.assignedTo);
      if (matched) {
        assignedName = matched.user.name;
      } else {
        const people = await options.memberships?.people(context.workspace, [input.assignedTo]).catch(() => []);
        assignedName = people?.[0]?.name ?? input.assignedTo;
      }
    }
    const result = await repository.atomically(async (store) => {
      const record = await store.question(context.workspace, input.question);
      if (!record || record.call !== input.call) throw new WorkspaceError("not_found", "This question is unavailable.");
      const updated: QuestionRecord = {
        ...record,
        state: "answered",
        ...(input.answer !== undefined ? { answerText: input.answer.trim() } : {}),
        answeredBy: verified.actorId,
        answeredByName: verified.actorName,
        ...(input.assignedTo ? { assignedTo: input.assignedTo, assignedToName: assignedName ?? input.assignedTo } : {}),
        answeredAt: now(),
      };
      await store.putQuestion(updated);
      const allVotes = await store.questionVotes(context.workspace, input.call);
      const upvoters = new Set(allVotes.filter((v) => v.question === updated.id).map((v) => v.userId));
      return { record: updated, upvoters };
    });
    await publish(context, "meet.question.answered", input.call, {
      question: result.record.id,
      by: verified.actorId,
      ...(input.assignedTo ? { assignedTo: input.assignedTo } : {}),
    });
    return { question: buildQuestionView(result.record, result.upvoters, verified.actorId) };
  }

  async function questionHide(context: ExecutionContext, input: {
    call: string;
    question: string;
    hidden?: boolean;
  }): Promise<{ question: QuestionView }> {
    const verified = await requireHost(context, input.call);
    const hide = input.hidden ?? true;
    const result = await repository.atomically(async (store) => {
      const record = await store.question(context.workspace, input.question);
      if (!record || record.call !== input.call) throw new WorkspaceError("not_found", "This question is unavailable.");
      const updated: QuestionRecord = {
        ...record,
        state: hide ? "hidden" : (record.answeredAt !== undefined ? "answered" : "open"),
      };
      await store.putQuestion(updated);
      const allVotes = await store.questionVotes(context.workspace, input.call);
      const upvoters = new Set(allVotes.filter((v) => v.question === updated.id).map((v) => v.userId));
      return { record: updated, upvoters };
    });
    await publish(context, "meet.question.hidden", input.call, { question: result.record.id, hidden: hide, by: verified.actorId });
    return { question: buildQuestionView(result.record, result.upvoters, verified.actorId) };
  }

  /* ---- 3. Emoji Reactions (AGH-163; HAT-54) — Ephemeral, rate-limited, off business bus ---- */

  function consumeReactionToken(workspace: string, call: string, userId: string): boolean {
    const bucketKey = `${workspace}\u0000${call}\u0000${userId}`;
    const current = now();
    const bucket = reactionBuckets.get(bucketKey) ?? { tokens: INTERACTION_LIMITS.reactionBurst, lastRefillAt: current };
    const elapsed = Math.max(0, (current - bucket.lastRefillAt) / 1000);
    bucket.tokens = Math.min(INTERACTION_LIMITS.reactionBurst, bucket.tokens + elapsed * INTERACTION_LIMITS.reactionPerSecond);
    bucket.lastRefillAt = current;
    if (bucket.tokens < 1) {
      reactionBuckets.set(bucketKey, bucket);
      return false;
    }
    bucket.tokens -= 1;
    reactionBuckets.set(bucketKey, bucket);
    return true;
  }

  function pruneReactions(workspace: string, call: string): EphemeralReaction[] {
    const ck = keyOf(workspace, call);
    const list = reactionBuffers.get(ck);
    if (!list?.length) return [];
    const cutoff = now() - INTERACTION_LIMITS.reactionMaxWindowSeconds * 1000;
    const kept = list.filter((entry) => entry.at >= cutoff);
    if (kept.length) reactionBuffers.set(ck, kept);
    else reactionBuffers.delete(ck);
    return kept;
  }

  async function reactionsEnabled(workspace: string, call: string): Promise<boolean> {
    const settings = await repository.callInteractionSettings(workspace, call);
    return settings ? settings.reactionsEnabled : true;
  }

  async function reactionSend(context: ExecutionContext, input: {
    call: string;
    emoji: string;
  }): Promise<{ reaction: CallReaction }> {
    const verified = await requireAdmittedPerson(context, input.call, "send a reaction");
    if (!isReactionEmoji(input.emoji)) {
      throw new WorkspaceError("invalid_input", "Choose a reaction from the allowed emoji set.");
    }
    if (!(await reactionsEnabled(context.workspace, input.call))) {
      throw new WorkspaceError("forbidden", "The host has turned emoji reactions off for this call.");
    }
    if (!consumeReactionToken(context.workspace, input.call, verified.actorId)) {
      throw new WorkspaceError("rate_limited", "Too many reactions at once. Wait a moment and try again.");
    }
    const at = now();
    const entry: EphemeralReaction = {
      id: randomUUID(),
      emoji: input.emoji,
      at,
      senderName: verified.actorName,
    };
    const ck = keyOf(context.workspace, input.call);
    const list = pruneReactions(context.workspace, input.call);
    list.push(entry);
    if (list.length > 500) list.splice(0, list.length - 500);
    reactionBuffers.set(ck, list);

    const liveReaction: CallReaction = { id: entry.id, emoji: entry.emoji, at: entry.at, senderName: entry.senderName };
    // Broadcast on live signaling only — NEVER emitted on business event bus and NEVER stored in DB (AGH-046).
    await calls.broadcastLive?.(context.workspace, input.call, { type: "reaction", reaction: liveReaction }).catch(() => undefined);
    return { reaction: { id: entry.id, emoji: entry.emoji, at: entry.at } };
  }

  async function reactionSet(context: ExecutionContext, input: {
    call: string;
    enabled: boolean;
  }): Promise<{ enabled: boolean }> {
    await requireHost(context, input.call);
    await repository.putCallInteractionSettings({
      workspace: context.workspace,
      call: input.call,
      reactionsEnabled: input.enabled,
      updatedAt: now(),
    });
    await calls.broadcastLive?.(context.workspace, input.call, { type: "reactions.state", enabled: input.enabled }).catch(() => undefined);
    return { enabled: input.enabled };
  }

  async function reactionSummary(context: ExecutionContext, input: {
    call: string;
    windowSeconds?: number;
  }): Promise<ReactionSummary> {
    const verified = await requireReader(context, input.call);
    const windowSeconds = Math.min(
      INTERACTION_LIMITS.reactionMaxWindowSeconds,
      Math.max(1, input.windowSeconds ?? INTERACTION_LIMITS.reactionWindowSeconds),
    );
    const enabled = await reactionsEnabled(context.workspace, input.call);
    const current = now();
    const cutoff = current - windowSeconds * 1000;
    const recentCutoff = current - INTERACTION_LIMITS.reactionRecentMs;
    const all = pruneReactions(context.workspace, input.call).filter((r) => r.at >= cutoff);
    const counts: Record<string, number> = {};
    for (const r of all) counts[r.emoji] = (counts[r.emoji] ?? 0) + 1;
    // CRITICAL (AGH-163, HAT-54): Agents NEVER receive sender identities, only aggregate counts!
    const recent = !verified.isAgent
      ? all.filter((r) => r.at >= recentCutoff).slice(-20).map((r) => ({ id: r.id, emoji: r.emoji, at: r.at, senderName: r.senderName }))
      : undefined;
    return {
      enabled,
      windowSeconds,
      total: all.length,
      counts,
      ...(recent ? { recent } : {}),
    };
  }

  /* ---- 4. Breakout Rooms (AGH-164; HAT-55) — Backed by real RTC calls ---- */

  function shuffleIntoRooms(rooms: BreakoutRoomRecord[], userIds: string[]): BreakoutRoomRecord[] {
    const pool = [...userIds];
    // Fisher-Yates shuffle using crypto.randomInt.
    for (let i = pool.length - 1; i > 0; i -= 1) {
      const j = randomInt(i + 1);
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const next = rooms.map((r) => ({ ...r, participants: [] as string[] }));
    if (!next.length) return next;
    pool.forEach((userId, idx) => {
      next[idx % next.length].participants.push(userId);
    });
    return next;
  }

  async function participantNames(context: ExecutionContext, callId: string, extraUserIds: string[]): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    const active = await calls.participants?.(context, callId).catch(() => []) ?? [];
    for (const p of active) map.set(p.user.id, p.user.name);
    const missing = [...new Set(extraUserIds)].filter((id) => !map.has(id));
    if (missing.length && options.memberships) {
      const found = await options.memberships.people(context.workspace, missing).catch(() => []);
      for (const person of found) map.set(person.id, person.name);
    }
    return map;
  }

  async function buildBreakoutView(
    context: ExecutionContext,
    callId: string,
    record: BreakoutSessionRecord | undefined,
    viewerId: string,
  ): Promise<BreakoutSessionView> {
    if (!record) {
      return {
        call: callId,
        state: "none",
        rooms: [],
        broadcasts: [],
        countdownSeconds: INTERACTION_LIMITS.defaultCountdownSeconds,
        inCountdown: false,
      };
    }
    const allUsers = record.rooms.flatMap((r) => [
      ...r.participants,
      ...(r.helpRequestedBy ? [r.helpRequestedBy] : []),
    ]);
    const names = await participantNames(context, callId, allUsers);
    const current = now();
    const isRunning = record.state === "open" || record.state === "closing";
    const remainingSeconds = isRunning && record.endsAt !== undefined
      ? Math.max(0, Math.ceil((record.endsAt - current) / 1000))
      : undefined;
    const inCountdown = Boolean(
      isRunning && (record.state === "closing" || (remainingSeconds !== undefined && remainingSeconds <= record.countdownSeconds)),
    );
    const myRoom = isRunning ? record.rooms.find((r) => r.participants.includes(viewerId))?.id : undefined;

    const rooms: BreakoutRoomView[] = record.rooms.map((r) => ({
      id: r.id,
      name: r.name,
      ...(isRunning && r.breakoutCallId ? { callId: r.breakoutCallId } : {}),
      participants: r.participants.map((uid) => ({ id: uid, name: names.get(uid) ?? uid })),
      ...(r.helpRequestedAt !== undefined && r.helpRequestedBy
        ? {
          help: {
            requestedAt: r.helpRequestedAt,
            by: { id: r.helpRequestedBy, name: r.helpRequestedByName ?? names.get(r.helpRequestedBy) ?? r.helpRequestedBy },
            ...(r.helpMessage ? { message: r.helpMessage } : {}),
          },
        }
        : {}),
    }));

    const broadcasts: BreakoutBroadcastView[] = record.broadcasts.map((b) => ({
      id: b.id,
      text: b.text,
      by: { id: b.by, name: b.byName },
      at: b.at,
    }));

    return {
      call: record.call,
      state: record.state,
      rooms,
      broadcasts,
      ...(record.openedAt !== undefined ? { openedAt: record.openedAt } : {}),
      ...(record.endsAt !== undefined ? { endsAt: record.endsAt } : {}),
      countdownSeconds: record.countdownSeconds,
      ...(remainingSeconds !== undefined ? { remainingSeconds } : {}),
      inCountdown,
      ...(record.closedAt !== undefined ? { closedAt: record.closedAt } : {}),
      ...(myRoom ? { myRoom } : {}),
    };
  }

  /** Cleanly ends every breakout room's RTC call and marks the session closed, returning everyone to the main call. */
  async function finalizeBreakoutClose(
    context: ExecutionContext,
    workspace: string,
    callId: string,
    by: string,
  ): Promise<BreakoutSessionRecord | undefined> {
    const result = await repository.atomically(async (store) => {
      const existing = await store.breakout(workspace, callId);
      if (!existing) return undefined;
      const roomCalls = existing.rooms.map((r) => r.breakoutCallId).filter((id): id is string => Boolean(id));
      const alreadyClosed = existing.state === "closed";
      const { endsAt: _prevEndsAt, ...rest } = existing;
      const closed: BreakoutSessionRecord = {
        ...rest,
        state: "closed",
        rooms: existing.rooms.map((r) => ({
          id: r.id,
          name: r.name,
          participants: r.participants,
          ...(r.hostIds ? { hostIds: r.hostIds } : {}),
        })),
        closedAt: existing.closedAt ?? now(),
        updatedAt: now(),
      };
      await store.putBreakout(closed);
      return { closed, roomCalls, alreadyClosed };
    });
    if (!result) return undefined;
    for (const breakoutCallId of result.roomCalls) {
      await calls.closeCall?.(workspace, breakoutCallId, "ended").catch((error) => log(error, "Closing breakout RTC call failed"));
    }
    if (!result.alreadyClosed) {
      await publish(context, "meet.breakout.closed", callId, { rooms: result.closed.rooms.length, by });
    }
    return result.closed;
  }

  /** Admission rules for breakout room RTC calls (`origin: { type: "meet.breakout", id: roomId }`). */
  const breakoutRules: CallOriginRules = {
    type: BREAKOUT_ORIGIN,
    async admit(context: ExecutionContext, origin: CallOrigin, call: CallView): Promise<AdmissionDecision> {
      const session = await repository.breakoutByRoom(context.workspace, origin.id);
      const room = session?.rooms.find((r) => r.id === origin.id);
      if (!session || !room) {
        return { outcome: "deny", role: "participant", reason: "This breakout room does not exist.", source: "meet.breakout.missing" };
      }
      if (!callOver(call.state) && session.state !== "open" && session.state !== "closing") {
        return { outcome: "deny", role: "participant", reason: "This breakout room is closed.", source: "meet.breakout.closed" };
      }
      // System actor creating/closing, assigned participant, or main-call host/co-host (never re-entering RTC authz).
      if (context.actor.id === SYSTEM_ACTOR.id) {
        return { outcome: "admit", role: "host", reason: "Breakout room setup", source: "meet.breakout.system" };
      }
      if (room.hostIds?.includes(context.actor.id)) {
        return { outcome: "admit", role: "host", reason: "Host of the main call", source: "meet.breakout.host" };
      }
      if (room.participants.includes(context.actor.id)) {
        return {
          outcome: "admit",
          role: context.role === "guest" ? "guest" : "participant",
          reason: "Assigned to this breakout room",
          source: "meet.breakout.assigned",
        };
      }
      return { outcome: "deny", role: "participant", reason: "You are not assigned to this breakout room.", source: "meet.breakout.unassigned" };
    },
    async title(workspace: string, origin: CallOrigin) {
      const session = await repository.breakoutByRoom(workspace, origin.id);
      return session?.rooms.find((r) => r.id === origin.id)?.name;
    },
  };

  async function breakoutCreate(context: ExecutionContext, input: {
    call: string;
    count?: number;
    names?: string[];
    shuffle?: boolean;
    includeHosts?: boolean;
  }): Promise<{ breakout: BreakoutSessionView }> {
    const verified = await requireHost(context, input.call);
    const existing = await repository.breakout(context.workspace, input.call);
    if (existing && (existing.state === "open" || existing.state === "closing")) {
      throw new WorkspaceError("conflict", "Close the currently open breakout rooms before creating a new set.");
    }

    let roomNames: string[];
    if (input.names?.length) {
      roomNames = input.names.map((n) => n.trim()).filter(Boolean);
    } else {
      const count = input.count ?? 2;
      if (!Number.isInteger(count) || count < 1 || count > INTERACTION_LIMITS.maxBreakoutRooms) {
        throw new WorkspaceError("invalid_input", `Choose between 1 and ${INTERACTION_LIMITS.maxBreakoutRooms} breakout rooms.`);
      }
      roomNames = Array.from({ length: count }, (_, i) => `Breakout ${i + 1}`);
    }
    if (!roomNames.length || roomNames.length > INTERACTION_LIMITS.maxBreakoutRooms) {
      throw new WorkspaceError("invalid_input", `Choose between 1 and ${INTERACTION_LIMITS.maxBreakoutRooms} breakout rooms.`);
    }

    let rooms: BreakoutRoomRecord[] = roomNames.map((name) => ({
      id: randomUUID(),
      name,
      participants: [],
    }));

    if (input.shuffle) {
      const admitted = (await calls.participants?.(context, input.call) ?? [])
        .filter((p) => p.admission === "admitted" && p.kind !== "agent");
      const eligible = input.includeHosts ? admitted : admitted.filter((p) => !hosts(p.role));
      rooms = shuffleIntoRooms(rooms, eligible.map((p) => p.user.id));
    }

    const session: BreakoutSessionRecord = {
      workspace: context.workspace,
      call: input.call,
      state: "draft",
      rooms,
      broadcasts: [],
      countdownSeconds: INTERACTION_LIMITS.defaultCountdownSeconds,
      updatedAt: now(),
    };
    await repository.putBreakout(session);
    return { breakout: await buildBreakoutView(context, input.call, session, verified.actorId) };
  }

  async function breakoutAssign(context: ExecutionContext, input: {
    call: string;
    assignments?: { room: string; users: string[] }[];
    shuffle?: boolean;
    includeHosts?: boolean;
  }): Promise<{ breakout: BreakoutSessionView }> {
    const verified = await requireHost(context, input.call);
    const admitted = (await calls.participants?.(context, input.call) ?? [])
      .filter((p) => p.admission === "admitted" && p.kind !== "agent");
    const admittedSet = new Set(admitted.map((p) => p.user.id));

    const updated = await repository.atomically(async (store) => {
      const existing = await store.breakout(context.workspace, input.call);
      if (!existing || existing.state === "closed" || !existing.rooms.length) {
        throw new WorkspaceError("conflict", "Create breakout rooms before assigning participants.");
      }

      let nextRooms = existing.rooms.map((r) => ({ ...r, participants: [...r.participants] }));
      if (input.shuffle) {
        const eligible = input.includeHosts ? admitted : admitted.filter((p) => !hosts(p.role));
        nextRooms = shuffleIntoRooms(nextRooms, eligible.map((p) => p.user.id));
      } else if (input.assignments) {
        const byId = new Map(nextRooms.map((r) => [r.id, r]));
        const assignedUsers = new Set<string>();
        for (const entry of input.assignments) {
          if (!byId.has(entry.room)) throw new WorkspaceError("not_found", `Breakout room "${entry.room}" was not found.`);
          for (const uid of entry.users) {
            if (!admittedSet.has(uid)) {
              throw new WorkspaceError("invalid_input", `User "${uid}" is not an admitted participant of this call.`);
            }
            if (assignedUsers.has(uid)) {
              throw new WorkspaceError("invalid_input", `User "${uid}" can be assigned to only one breakout room at a time.`);
            }
            assignedUsers.add(uid);
          }
        }
        // Remove any newly assigned users from other rooms, then apply each specified room's list.
        for (const room of nextRooms) {
          room.participants = room.participants.filter((uid) => !assignedUsers.has(uid));
        }
        for (const entry of input.assignments) {
          const room = byId.get(entry.room)!;
          room.participants = [...new Set(entry.users)];
        }
      } else {
        throw new WorkspaceError("invalid_input", "Provide assignments or set shuffle: true.");
      }

      const next: BreakoutSessionRecord = { ...existing, rooms: nextRooms, updatedAt: now() };
      await store.putBreakout(next);
      return next;
    });
    return { breakout: await buildBreakoutView(context, input.call, updated, verified.actorId) };
  }

  async function breakoutOpen(context: ExecutionContext, input: {
    call: string;
    durationSeconds?: number;
    countdownSeconds?: number;
  }): Promise<{ breakout: BreakoutSessionView }> {
    const verified = await requireHost(context, input.call);
    const mainParticipants = await calls.participants?.(context, input.call).catch(() => []) ?? [];
    const hostIds = [...new Set([
      ...mainParticipants.filter((p) => p.admission === "admitted" && hosts(p.role)).map((p) => p.user.id),
      ...(verified.isAgent ? [] : [verified.actorId]),
    ])];

    const openedAt = now();
    const countdownSeconds = input.countdownSeconds ?? INTERACTION_LIMITS.defaultCountdownSeconds;
    const endsAt = input.durationSeconds !== undefined ? openedAt + input.durationSeconds * 1000 : undefined;

    // Persist open state atomically BEFORE starting RTC calls so breakoutRules.admit sees each room as open.
    // On reopen (from draft/closed), explicitly clear stale endsAt, closedAt, and room help alerts, and reset openedAt.
    const { previous, opening } = await repository.atomically(async (store) => {
      const existing = await store.breakout(context.workspace, input.call);
      if (!existing || !existing.rooms.length) {
        throw new WorkspaceError("conflict", "Create breakout rooms before opening them.");
      }
      const reopening = existing.state !== "open";
      const { endsAt: _prevEndsAt, closedAt: _prevClosedAt, ...rest } = existing;
      const next: BreakoutSessionRecord = {
        ...rest,
        state: "open",
        rooms: existing.rooms.map((r) => {
          if (reopening) {
            return {
              id: r.id,
              name: r.name,
              participants: [...r.participants],
              hostIds,
            };
          }
          return { ...r, hostIds };
        }),
        openedAt: reopening ? openedAt : (existing.openedAt ?? openedAt),
        ...(endsAt !== undefined ? { endsAt } : {}),
        countdownSeconds,
        updatedAt: openedAt,
      };
      await store.putBreakout(next);
      return { previous: existing, opening: next };
    });

    const sys = systemContext(context.workspace);
    const newlyStartedCallIds: string[] = [];
    const callByRoom = new Map<string, string>();
    try {
      for (const room of opening.rooms) {
        let breakoutCallId = room.breakoutCallId;
        if (!breakoutCallId) {
          const started = await calls.start(sys, {
            origin: { type: BREAKOUT_ORIGIN, id: room.id },
            mode: "meeting",
            title: room.name,
          });
          breakoutCallId = started.id;
          newlyStartedCallIds.push(breakoutCallId);
        }
        callByRoom.set(room.id, breakoutCallId);
      }
      const opened = await repository.atomically(async (store) => {
        const current = await store.breakout(context.workspace, input.call);
        const base = current && current.state === "open" ? current : opening;
        const next: BreakoutSessionRecord = {
          ...base,
          rooms: base.rooms.map((r) => ({ ...r, ...(callByRoom.has(r.id) ? { breakoutCallId: callByRoom.get(r.id) } : {}) })),
          updatedAt: now(),
        };
        await store.putBreakout(next);
        return next;
      });
      await publish(context, "meet.breakout.opened", input.call, {
        rooms: opened.rooms.length,
        ...(opened.endsAt !== undefined ? { endsAt: opened.endsAt } : {}),
        countdownSeconds: opened.countdownSeconds,
        by: verified.actorId,
      });
      return { breakout: await buildBreakoutView(context, input.call, opened, verified.actorId) };
    } catch (error) {
      // Partial-open cleanup: end any RTC calls already started and restore prior breakout session state.
      for (const breakoutCallId of newlyStartedCallIds) {
        await calls.closeCall?.(context.workspace, breakoutCallId, "ended").catch((e) => log(e, "Cleaning up partial breakout RTC call failed"));
      }
      await repository.putBreakout(previous).catch((e) => log(e, "Restoring breakout state after open failure failed"));
      throw error;
    }
  }

  async function breakoutBroadcast(context: ExecutionContext, input: {
    call: string;
    text: string;
  }): Promise<{ broadcast: BreakoutBroadcastView; breakout: BreakoutSessionView }> {
    const verified = await requireHost(context, input.call);
    const text = input.text.trim();
    if (!text) throw new WorkspaceError("invalid_input", "Broadcast text cannot be blank.");
    const { record, updated } = await repository.atomically(async (store) => {
      const existing = await store.breakout(context.workspace, input.call);
      if (!existing || (existing.state !== "open" && existing.state !== "closing")) {
        throw new WorkspaceError("conflict", "Open breakout rooms before broadcasting a message.");
      }
      const at = now();
      const entry = { id: randomUUID(), text, by: verified.actorId, byName: verified.actorName, at };
      const next: BreakoutSessionRecord = {
        ...existing,
        broadcasts: [...existing.broadcasts, entry].slice(-50),
        updatedAt: at,
      };
      await store.putBreakout(next);
      return { record: entry, updated: next };
    });
    await publish(context, "meet.breakout.broadcast", input.call, { broadcast: record.id, text, by: verified.actorId });
    return {
      broadcast: { id: record.id, text: record.text, by: { id: record.by, name: record.byName }, at: record.at },
      breakout: await buildBreakoutView(context, input.call, updated, verified.actorId),
    };
  }

  async function breakoutHelp(context: ExecutionContext, input: {
    call: string;
    room: string;
    message?: string;
  }): Promise<{ breakout: BreakoutSessionView }> {
    const verified = await requireAdmittedPerson(context, input.call, "ask for help from a breakout room");
    const msg = input.message?.trim() || undefined;
    const { target, updated } = await repository.atomically(async (store) => {
      const existing = await store.breakout(context.workspace, input.call);
      if (!existing || (existing.state !== "open" && existing.state !== "closing")) {
        throw new WorkspaceError("conflict", "Breakout rooms are not open.");
      }
      const found = existing.rooms.find((r) => r.id === input.room);
      if (!found) throw new WorkspaceError("not_found", "Breakout room not found.");
      if (!found.participants.includes(verified.actorId) && !verified.isHost) {
        throw new WorkspaceError("forbidden", "Only a participant assigned to this breakout room can call for help from it.");
      }
      const at = now();
      const rooms = existing.rooms.map((r) =>
        r.id === input.room
          ? { ...r, helpRequestedAt: at, helpRequestedBy: verified.actorId, helpRequestedByName: verified.actorName, ...(msg ? { helpMessage: msg } : {}) }
          : r,
      );
      const next: BreakoutSessionRecord = { ...existing, rooms, updatedAt: at };
      await store.putBreakout(next);
      return { target: found, updated: next };
    });
    await publish(context, "meet.breakout.help", input.call, {
      room: target.id,
      by: verified.actorId,
      name: target.name,
      ...(msg ? { message: msg } : {}),
    });
    return { breakout: await buildBreakoutView(context, input.call, updated, verified.actorId) };
  }

  async function breakoutClose(context: ExecutionContext, input: {
    call: string;
    countdownSeconds?: number;
  }): Promise<{ breakout: BreakoutSessionView }> {
    const verified = await requireHost(context, input.call);
    if (input.countdownSeconds && input.countdownSeconds > 0) {
      const countdown = await repository.atomically(async (store) => {
        const existing = await store.breakout(context.workspace, input.call);
        if (!existing) return { kind: "none" as const };
        if (existing.state === "open" || existing.state === "closing") {
          const current = now();
          const closing: BreakoutSessionRecord = {
            ...existing,
            state: "closing",
            endsAt: current + input.countdownSeconds! * 1000,
            countdownSeconds: input.countdownSeconds!,
            updatedAt: current,
          };
          await store.putBreakout(closing);
          return { kind: "closing" as const, record: closing };
        }
        return { kind: "finalize" as const };
      });
      if (countdown.kind === "none") {
        return { breakout: await buildBreakoutView(context, input.call, undefined, verified.actorId) };
      }
      if (countdown.kind === "closing") {
        return { breakout: await buildBreakoutView(context, input.call, countdown.record, verified.actorId) };
      }
    }
    const closed = await finalizeBreakoutClose(context, context.workspace, input.call, verified.actorId);
    return { breakout: await buildBreakoutView(context, input.call, closed, verified.actorId) };
  }

  async function breakoutGet(context: ExecutionContext, input: {
    call: string;
  }): Promise<{ breakout: BreakoutSessionView }> {
    const verified = await requireReader(context, input.call);
    let record = await repository.breakout(context.workspace, input.call);
    // Auto-close expired breakout timers cleanly on read (and via background sweep).
    if (record && (record.state === "open" || record.state === "closing") && record.endsAt !== undefined && now() >= record.endsAt) {
      record = await finalizeBreakoutClose(systemContext(context.workspace), context.workspace, input.call, SYSTEM_ACTOR.id);
    }
    return { breakout: await buildBreakoutView(context, input.call, record, verified.actorId) };
  }

  /* ---- Lifecycle cleanup & timer sweep ---- */

  async function sweepBreakouts() {
    const expired = await repository.expiredBreakouts(now());
    for (const session of expired) {
      await finalizeBreakoutClose(systemContext(session.workspace), session.workspace, session.call, SYSTEM_ACTOR.id)
        .catch((error) => log(error, "Closing expired breakout session failed"));
    }
  }

  let sweepPending: Promise<void> | undefined;
  const sweepTimer = setInterval(() => {
    sweepPending ??= sweepBreakouts()
      .catch((error) => log(error, "Sweeping expired breakout sessions failed"))
      .finally(() => { sweepPending = undefined; });
  }, 5000);
  sweepTimer.unref();

  const stopListening = events?.listen((event) => {
    if (event.type !== "rtc.call.ended") return;
    const data = event.data as { call?: string } | undefined;
    const callId = typeof data?.call === "string" ? data.call : typeof event.subject === "string" ? event.subject : undefined;
    if (!callId) return;
    // Clear ephemeral reaction state for ended call and close any open breakout rooms cleanly.
    reactionBuffers.delete(keyOf(event.workspace, callId));
    for (const key of [...reactionBuckets.keys()]) {
      if (key.startsWith(`${event.workspace}\u0000${callId}\u0000`)) reactionBuckets.delete(key);
    }
    void finalizeBreakoutClose(systemContext(event.workspace), event.workspace, callId, SYSTEM_ACTOR.id)
      .catch((error) => log(error, "Closing breakout rooms after main call ended failed"));
  });

  /* ---- Host acts for appointed hosting agents (AX1; AGH-160 to AGH-165, AGH-170) ---- */

  function registerHostActs(hostActs: HostActs) {
    if (hostActs === boundHostActs) return;
    boundHostActs = hostActs;
    const callPlace = (input: Readonly<Record<string, unknown>>) =>
      typeof input.call === "string" && input.call ? { type: "rtc.call" as const, id: input.call } : undefined;
    const acts: HostAct[] = [
      {
        capability: "meet.poll.create",
        role: "host",
        starts: "ask",
        most: "free",
        guarded: "Polls run without asking (AGH-170); quick quizzes ask the host for approval before they are shown (AGH-165).",
        placeOf: callPlace,
        when: "Create and open a poll (or draft a quick quiz for host approval) during the call.",
        async guard(input) {
          return input.kind === "quiz" ? "ask" : "free";
        },
      },
      {
        capability: "meet.poll.close",
        role: "host",
        starts: "free",
        most: "free",
        placeOf: callPlace,
        when: "Close an open poll or quick quiz and share its results.",
      },
      {
        capability: "meet.question.answer",
        role: "host",
        starts: "free",
        most: "free",
        placeOf: callPlace,
        when: "Answer the top-voted question in Q&A or hand it to the named participant and mark it answered.",
      },
      {
        capability: "meet.question.hide",
        role: "host",
        starts: "free",
        most: "free",
        placeOf: callPlace,
        when: "Hide or restore a question in the Q&A queue.",
      },
      {
        capability: "meet.reaction.set",
        role: "host",
        starts: "free",
        most: "free",
        placeOf: callPlace,
        when: "Turn emoji reactions on or off for the call when moderating.",
      },
      {
        capability: "meet.breakout.create",
        role: "host",
        starts: "free",
        most: "free",
        placeOf: callPlace,
        when: "Create breakout rooms and optionally propose random participant groups.",
      },
      {
        capability: "meet.breakout.assign",
        role: "host",
        starts: "free",
        most: "free",
        placeOf: callPlace,
        when: "Assign or shuffle admitted participants into breakout rooms.",
      },
      {
        capability: "meet.breakout.open",
        role: "host",
        starts: "free",
        most: "free",
        placeOf: callPlace,
        when: "Open breakout rooms with an optional timer and countdown.",
      },
      {
        capability: "meet.breakout.broadcast",
        role: "host",
        starts: "free",
        most: "free",
        placeOf: callPlace,
        when: "Broadcast an announcement to all open breakout rooms.",
      },
      {
        capability: "meet.breakout.close",
        role: "host",
        starts: "free",
        most: "free",
        placeOf: callPlace,
        when: "Close breakout rooms and return all participants cleanly to the main call.",
      },
    ];
    for (const act of acts) hostActs.register(act);
  }

  const wrap = <I, O>(definition: Capability<I, O>["definition"], run: Capability<I, O>["run"]): Capability => ({
    definition,
    ...(options.available ? { availability: options.available } : {}),
    run,
  }) as unknown as Capability;

  const capabilities: Capability[] = [
    wrap(interactionCapabilities.pollCreate, (input, context) => pollCreate(context, input as Parameters<typeof pollCreate>[1])),
    wrap(interactionCapabilities.pollVote, (input, context) => pollVote(context, input as Parameters<typeof pollVote>[1])),
    wrap(interactionCapabilities.pollClose, (input, context) => pollClose(context, input as Parameters<typeof pollClose>[1])),
    wrap(interactionCapabilities.pollGet, (input, context) => pollGet(context, input as Parameters<typeof pollGet>[1])),
    wrap(interactionCapabilities.questionSubmit, (input, context) => questionSubmit(context, input as Parameters<typeof questionSubmit>[1])),
    wrap(interactionCapabilities.questionList, (input, context) => questionList(context, input as Parameters<typeof questionList>[1])),
    wrap(interactionCapabilities.questionVote, (input, context) => questionVote(context, input as Parameters<typeof questionVote>[1])),
    wrap(interactionCapabilities.questionAnswer, (input, context) => questionAnswer(context, input as Parameters<typeof questionAnswer>[1])),
    wrap(interactionCapabilities.questionHide, (input, context) => questionHide(context, input as Parameters<typeof questionHide>[1])),
    wrap(interactionCapabilities.reactionSend, (input, context) => reactionSend(context, input as Parameters<typeof reactionSend>[1])),
    wrap(interactionCapabilities.reactionSet, (input, context) => reactionSet(context, input as Parameters<typeof reactionSet>[1])),
    wrap(interactionCapabilities.reactionSummary, (input, context) => reactionSummary(context, input as Parameters<typeof reactionSummary>[1])),
    wrap(interactionCapabilities.breakoutCreate, (input, context) => breakoutCreate(context, input as Parameters<typeof breakoutCreate>[1])),
    wrap(interactionCapabilities.breakoutAssign, (input, context) => breakoutAssign(context, input as Parameters<typeof breakoutAssign>[1])),
    wrap(interactionCapabilities.breakoutOpen, (input, context) => breakoutOpen(context, input as Parameters<typeof breakoutOpen>[1])),
    wrap(interactionCapabilities.breakoutBroadcast, (input, context) => breakoutBroadcast(context, input as Parameters<typeof breakoutBroadcast>[1])),
    wrap(interactionCapabilities.breakoutHelp, (input, context) => breakoutHelp(context, input as Parameters<typeof breakoutHelp>[1])),
    wrap(interactionCapabilities.breakoutClose, (input, context) => breakoutClose(context, input as Parameters<typeof breakoutClose>[1])),
    wrap(interactionCapabilities.breakoutGet, (input, context) => breakoutGet(context, input as Parameters<typeof breakoutGet>[1])),
  ];

  return {
    breakoutRules,
    capabilities,
    registerHostActs,
    sweepBreakouts,
    close() {
      clearInterval(sweepTimer);
      stopListening?.();
      boundHostActs = undefined;
      reactionBuffers.clear();
      reactionBuckets.clear();
    },
  };
}
