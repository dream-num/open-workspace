import { randomUUID } from "node:crypto";
import { CONVERSATION, MESSAGE, type ChatMessage } from "@open-workspace/chat-contracts";
import { namesAgent } from "@open-workspace/core/agent-delegation";
import type { Availability, CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition, EventEnvelope } from "@open-workspace/core/event";
import { instantSchema } from "@open-workspace/core/localization";
import type { ResourceRef } from "@open-workspace/core/resource";
import {
  asksToClosePoll, asksToCreatePoll, chatPollViewSchema, formatPollSummary, parsePollRequest,
  POLL_OPTION_MAX, POLL_OPTION_MIN, type ChatPollView,
} from "@open-workspace/core/space-async";
import type { Audiences } from "@open-workspace/server-core/audiences";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import { audienceReading } from "./everyone.ts";
import { systemContext } from "./projection.ts";
import type { ChatRepository, StoredConversation, StoredPoll, StoredPollAnonVote, StoredPollVote, StoredSpaceAgent } from "./repository.ts";
import type { Chat } from "./service.ts";
import type { SpaceAgents } from "./space-agent.ts";

/*
 * Polls in Chat (CA7; requirements-agent-host, AGH-260; HAT-96):
 *
 * - Built for people and programs first: any active member who may post in a conversation can create a poll, vote,
 *   and close it with no agent and no model required.
 * - Single-choice or multiple-choice, named or anonymous, 2 to 10 options, optional closing time.
 * - Anonymous polls separate participation receipts (`chat_poll_receipts`, no timestamp or choice) from unlinked
 *   votes (`chat_poll_anon_votes`, no user id or timestamp, random UUID). Neither API responses nor events ever
 *   expose voter identities for anonymous polls.
 * - An appointed space agent with the `polls` duty can create a poll on request, remind non-voters, and close the
 *   poll at its closing time (or on request) and post the result summary, honoring AX1 and AX2.
 */

export const POLL_CLOSE_TASK = "chat.poll.close.due";
export interface PollCloseTask { conversation: string; poll: string }

const idSchema = { type: "string", minLength: 1, maxLength: 200 } as const;
const base = { version: 1, module: "chat", channels: ["http", "mcp", "cli", "automation"] as ("http" | "mcp" | "cli" | "automation")[], execution: "inline" as const, openWorld: false };

const event = (type: string, description: string, properties: Record<string, unknown>, required: string[] = []): EventDefinition => ({
  type, version: 1, description, resource: CONVERSATION,
  data: { type: "object", required: ["conversation", "poll", ...required], properties: { conversation: { type: "string" }, poll: { type: "string" }, ...properties } },
});

export const pollEvents: EventDefinition[] = [
  event("chat.poll.opened", "A poll was created and posted in a Chat conversation.", {
    message: { type: "string", description: "The message carrying the poll card." },
    anonymous: { type: "boolean", description: "Whether voters are kept anonymous." },
  }, ["message", "anonymous"]),
  event("chat.poll.voted", "A vote was recorded on a Chat poll. Never names voters or choices so anonymous polls cannot leak.", {
    message: { type: "string", description: "The message carrying the poll card." },
    totalVoters: { type: "integer", minimum: 0, description: "Distinct voters so far." },
  }, ["message", "totalVoters"]),
  event("chat.poll.closed", "A Chat poll closed and its result summary was posted.", {
    message: { type: "string", description: "The original poll message id." },
    resultMessage: { type: "string", description: "The summary message posted when the poll closed." },
    totalVoters: { type: "integer", minimum: 0, description: "Total distinct voters." },
  }, ["message", "totalVoters"]),
];

export interface PollsDeps {
  chat: Pick<Chat, "within" | "send" | "rolesOf" | "members">;
  repository: ChatRepository;
  agents: Pick<SpaceAgents, "posting" | "post" | "underAppointment">;
  audiences(): Audiences | undefined;
  registry(): CapabilityRegistry | undefined;
  events?: Events;
  schedule(kind: string, task: object, runAfter: number, key: string, workspace: string): Promise<void>;
  localization?(workspace: string): Promise<{ uiLocale: string; timeZone: string }>;
  log?(error: unknown): void;
  now?: () => number;
}

type Input = Record<string, unknown>;
type Appointed = StoredSpaceAgent & Required<Pick<StoredSpaceAgent, "agent" | "delegation" | "appointedBy">>;
const appointedAgent = (record: StoredSpaceAgent | undefined): record is Appointed => Boolean(record?.delegation && record.agent && record.appointedBy);

export function spacePolls(deps: PollsDeps) {
  const { chat, repository, events } = deps;
  const now = () => (deps.now ? deps.now() : Date.now());
  const readingOf = audienceReading({ audiences: deps.audiences });

  async function localeOf(context: ExecutionContext): Promise<string> {
    if (context.localization?.uiLocale) return context.localization.uiLocale;
    const resolved = await deps.localization?.(context.workspace).catch(() => undefined);
    return resolved?.uiLocale ?? "en-US";
  }

  function buildPollView(
    poll: StoredPoll,
    viewer: string,
    namedVotes: readonly StoredPollVote[],
    anonVotes: readonly StoredPollAnonVote[],
    anonReceiptCount: number,
    viewerHasAnonReceipt: boolean,
  ): ChatPollView {
    if (poll.anonymous) {
      const counts = new Array<number>(poll.options.length).fill(0);
      for (const vote of anonVotes) {
        if (vote.optionIndex >= 0 && vote.optionIndex < counts.length) counts[vote.optionIndex]++;
      }
      return {
        id: poll.id,
        conversation: poll.conversation,
        ...(poll.thread ? { thread: poll.thread } : {}),
        messageId: poll.messageId,
        question: poll.question,
        options: poll.options.map((text, index) => ({ index, text, count: counts[index] })),
        multiple: poll.multiple,
        anonymous: true,
        state: poll.state,
        createdBy: poll.createdBy,
        ...(poll.createdByAgent ? { createdByAgent: true } : {}),
        ...(poll.closesAt !== undefined ? { closesAt: poll.closesAt } : {}),
        ...(poll.closedAt !== undefined ? { closedAt: poll.closedAt } : {}),
        ...(poll.closedBy ? { closedBy: poll.closedBy } : {}),
        ...(poll.resultMessageId ? { resultMessageId: poll.resultMessageId } : {}),
        totalVoters: anonReceiptCount,
        hasVoted: viewerHasAnonReceipt,
        createdAt: poll.createdAt,
      };
    }

    const votersByOption = poll.options.map(() => [] as string[]);
    const allVoters = new Set<string>();
    const myVotes: number[] = [];
    for (const vote of namedVotes) {
      if (vote.optionIndex >= 0 && vote.optionIndex < votersByOption.length) {
        votersByOption[vote.optionIndex].push(vote.user);
        allVoters.add(vote.user);
        if (vote.user === viewer) myVotes.push(vote.optionIndex);
      }
    }
    myVotes.sort((a, b) => a - b);
    return {
      id: poll.id,
      conversation: poll.conversation,
      ...(poll.thread ? { thread: poll.thread } : {}),
      messageId: poll.messageId,
      question: poll.question,
      options: poll.options.map((text, index) => ({ index, text, count: votersByOption[index].length, voters: votersByOption[index] })),
      multiple: poll.multiple,
      anonymous: false,
      state: poll.state,
      createdBy: poll.createdBy,
      ...(poll.createdByAgent ? { createdByAgent: true } : {}),
      ...(poll.closesAt !== undefined ? { closesAt: poll.closesAt } : {}),
      ...(poll.closedAt !== undefined ? { closedAt: poll.closedAt } : {}),
      ...(poll.closedBy ? { closedBy: poll.closedBy } : {}),
      ...(poll.resultMessageId ? { resultMessageId: poll.resultMessageId } : {}),
      totalVoters: allVoters.size,
      myVotes,
      hasVoted: myVotes.length > 0,
      createdAt: poll.createdAt,
    };
  }

  async function viewOf(poll: StoredPoll, viewer: string): Promise<ChatPollView> {
    if (poll.anonymous) {
      const [anonVotes, receiptCount, hasReceipt] = await Promise.all([
        repository.pollAnonVotes(poll.workspace, poll.id),
        repository.pollReceiptCount(poll.workspace, poll.id),
        repository.hasPollReceipt(poll.workspace, poll.id, viewer),
      ]);
      return buildPollView(poll, viewer, [], anonVotes, receiptCount, hasReceipt);
    }
    const namedVotes = await repository.pollVotes(poll.workspace, poll.id);
    return buildPollView(poll, viewer, namedVotes, [], 0, false);
  }

  /** Batch-hydrates poll cards for `service.ts` `messageViews()`. */
  async function pollCards(context: ExecutionContext, messages: readonly string[]): Promise<Map<string, ChatPollView>> {
    const cards = new Map<string, ChatPollView>();
    if (!messages.length) return cards;
    const stored = await repository.pollsByMessages(context.workspace, [...messages]);
    if (!stored.length) return cards;
    const namedIds = stored.filter((p) => !p.anonymous).map((p) => p.id);
    const anonIds = stored.filter((p) => p.anonymous).map((p) => p.id);
    const [namedVotes, anonVotes, myAnonReceipts] = await Promise.all([
      namedIds.length ? repository.pollVotesByPolls(context.workspace, namedIds) : [],
      anonIds.length ? repository.pollAnonVotesByPolls(context.workspace, anonIds) : [],
      anonIds.length ? repository.pollReceiptsForUser(context.workspace, anonIds, context.actor.id) : [],
    ]);
    const myAnonSet = new Set(myAnonReceipts);
    const anonCounts = new Map<string, number>();
    for (const id of anonIds) {
      anonCounts.set(id, await repository.pollReceiptCount(context.workspace, id));
    }
    for (const poll of stored) {
      const card = buildPollView(
        poll,
        context.actor.id,
        poll.anonymous ? [] : namedVotes.filter((v) => v.poll === poll.id),
        poll.anonymous ? anonVotes.filter((v) => v.poll === poll.id) : [],
        anonCounts.get(poll.id) ?? 0,
        myAnonSet.has(poll.id),
      );
      cards.set(poll.messageId, card);
    }
    return cards;
  }

  /** Verifies that `member` can see the poll's message (enforces CHAT-004 history floor). */
  async function visiblePoll(context: ExecutionContext, conversationId: string, pollId: string) {
    const within = await chat.within(context, conversationId);
    const poll = await repository.poll(context.workspace, pollId);
    if (!poll || poll.conversation !== conversationId) {
      throw new WorkspaceError("not_found", "There is no such poll in this conversation.");
    }
    const msg = await repository.message(context.workspace, poll.messageId);
    if (!msg || msg.removedAt || msg.position < within.member.firstPosition) {
      throw new WorkspaceError("not_found", "There is no such poll in this conversation.");
    }
    return { ...within, poll };
  }

  function parseClosesAt(input: Input, currentNow: number): number | undefined {
    if (input.closesAt !== undefined && input.closeInMinutes !== undefined) {
      throw new WorkspaceError("invalid_input", "Specify either closesAt or closeInMinutes, not both.");
    }
    if (typeof input.closesAt === "string") {
      const parsed = Date.parse(input.closesAt);
      if (!Number.isFinite(parsed)) throw new WorkspaceError("invalid_input", "closesAt must be a valid ISO-8601 instant.");
      if (parsed <= currentNow) throw new WorkspaceError("invalid_input", "closesAt must be in the future.");
      return parsed;
    }
    if (typeof input.closeInMinutes === "number") {
      if (!Number.isInteger(input.closeInMinutes) || input.closeInMinutes < 1 || input.closeInMinutes > 43200) {
        throw new WorkspaceError("invalid_input", "closeInMinutes must be an integer between 1 and 43200.");
      }
      return currentNow + input.closeInMinutes * 60_000;
    }
    return undefined;
  }

  async function createPoll(input: Input, context: ExecutionContext): Promise<{ poll: ChatPollView; message: string }> {
    const conversationId = String(input.conversation);
    const question = String(input.question ?? "").trim();
    if (!question || question.length > 300) throw new WorkspaceError("invalid_input", "A poll question must be 1 to 300 characters.");
    const rawOptions = Array.isArray(input.options) ? input.options : [];
    const seen = new Set<string>();
    const options: string[] = [];
    for (const raw of rawOptions) {
      const opt = String(raw ?? "").trim();
      if (!opt || opt.length > 200) throw new WorkspaceError("invalid_input", "Each poll option must be 1 to 200 characters.");
      const folded = opt.toLowerCase();
      if (seen.has(folded)) throw new WorkspaceError("invalid_input", `Duplicate poll option: "${opt}".`);
      seen.add(folded);
      options.push(opt);
    }
    if (options.length < POLL_OPTION_MIN || options.length > POLL_OPTION_MAX) {
      throw new WorkspaceError("invalid_input", `A poll must have between ${POLL_OPTION_MIN} and ${POLL_OPTION_MAX} options.`);
    }
    const multiple = Boolean(input.multiple);
    const anonymous = Boolean(input.anonymous);
    const thread = typeof input.thread === "string" && input.thread.trim() ? input.thread.trim() : undefined;
    const at = now();
    const closesAt = parseClosesAt(input, at);

    const under = namesAgent(context) ? await deps.agents.posting(context, conversationId, "chat.poll.create") : undefined;
    if (namesAgent(context) && !under) {
      throw new WorkspaceError("forbidden", "Only the agent appointed to this space creates a poll here under its appointment.");
    }
    if (under && !under.record.duties.includes("polls")) {
      throw new WorkspaceError("forbidden", "The space agent's Polls duty is turned off.");
    }

    const locale = await localeOf(context);
    const zh = locale.toLowerCase().startsWith("zh");
    const pollText = [
      zh ? `**投票**：${question}` : `**Poll**: ${question}`,
      ...options.map((opt, idx) => `${idx + 1}. ${opt}`),
    ].join("\n");

    let messageId: string;
    let createdBy: string;
    let createdByAgent = false;

    if (under) {
      const conv = await repository.conversation(context.workspace, conversationId);
      if (!conv || conv.deletedAt || conv.kind !== "space" || conv.encrypted) {
        throw new WorkspaceError("precondition_failed", "Only an unencrypted space supports space agent polls.");
      }
      const everyone = await readingOf(context.workspace, conv);
      const sources: ResourceRef[] = thread ? [{ workspace: context.workspace, type: MESSAGE, id: thread }] : [];
      const posted = await deps.agents.post(context, {
        conversation: conversationId, ...(thread ? { thread } : {}), text: pollText, files: [], mentions: [], id: `poll-${randomUUID()}`,
      }, under, async () => {
        if (sources.length && (await everyone(sources)).some((ok) => !ok)) {
          throw new WorkspaceError("forbidden", "Not everyone in this space may read the source thread.");
        }
      }, false);
      messageId = posted.id;
      createdBy = under.record.agent?.id ?? context.actor.id;
      createdByAgent = true;
    } else {
      const { conversation: targetConv } = await chat.within(context, conversationId);
      if (targetConv.kind === "ephemeral") {
        throw new WorkspaceError("forbidden", "Polls aren't available in ephemeral conversations.");
      }
      const sent = await chat.send(context, {
        conversation: conversationId, ...(thread ? { thread } : {}), text: pollText,
      });
      messageId = sent.id;
      createdBy = context.actor.id;
    }

    const poll: StoredPoll = {
      workspace: context.workspace,
      id: randomUUID(),
      conversation: conversationId,
      ...(thread ? { thread } : {}),
      messageId,
      question,
      options,
      multiple,
      anonymous,
      state: "open",
      createdBy,
      ...(createdByAgent ? { createdByAgent: true } : {}),
      ...(closesAt !== undefined ? { closesAt } : {}),
      createdAt: at,
      version: 1,
    };
    await repository.putPoll(poll);
    if (closesAt !== undefined) {
      await deps.schedule(POLL_CLOSE_TASK, { conversation: conversationId, poll: poll.id } satisfies PollCloseTask, closesAt, `poll-close:${poll.id}:${closesAt}`, context.workspace);
    }
    await events?.publish(context, "chat.poll.opened", {
      conversation: conversationId, poll: poll.id, message: messageId, anonymous,
    }, { subject: conversationId });

    return { poll: await viewOf(poll, context.actor.id), message: messageId };
  }

  async function closePollInternal(
    context: ExecutionContext,
    poll: StoredPoll,
    opts: { closedBy: string; under?: Awaited<ReturnType<SpaceAgents["posting"]>>; postAsCaller?: boolean },
  ): Promise<{ poll: ChatPollView; resultMessage?: string }> {
    if (poll.state === "closed") {
      return { poll: await viewOf(poll, context.actor.id), ...(poll.resultMessageId ? { resultMessage: poll.resultMessageId } : {}) };
    }
    const at = now();
    const closed: StoredPoll = { ...poll, state: "closed", closedAt: at, closedBy: opts.closedBy, version: poll.version + 1 };
    const swapped = await repository.swapPoll(closed, poll.version);
    if (!swapped) {
      const latest = (await repository.poll(poll.workspace, poll.id)) ?? closed;
      return { poll: await viewOf(latest, context.actor.id), ...(latest.resultMessageId ? { resultMessage: latest.resultMessageId } : {}) };
    }

    const view = await viewOf(closed, context.actor.id);
    const locale = await localeOf(context);
    const summaryText = formatPollSummary(view, locale);
    const targetThread = poll.thread ?? poll.messageId;
    let resultMessageId: string | undefined;

    try {
      if (opts.under) {
        const conv = await repository.conversation(poll.workspace, poll.conversation);
        const everyone = conv ? await readingOf(poll.workspace, conv) : undefined;
        const posted = await deps.agents.post(context, {
          conversation: poll.conversation, thread: targetThread, text: summaryText, files: [], mentions: [], id: `poll-result-${poll.id}`,
        }, opts.under, async () => {
          if (everyone && (await everyone([{ workspace: poll.workspace, type: MESSAGE, id: poll.messageId }])).some((ok) => !ok)) {
            throw new WorkspaceError("forbidden", "Not everyone in this space may read this poll.");
          }
        }, false);
        resultMessageId = posted.id;
      } else if (opts.postAsCaller) {
        const sent = await chat.send(context, { conversation: poll.conversation, thread: targetThread, text: summaryText });
        resultMessageId = sent.id;
      }
    } catch (error) {
      deps.log?.(error);
    }

    let finalPoll = closed;
    if (resultMessageId) {
      finalPoll = { ...closed, resultMessageId, version: closed.version + 1 };
      await repository.swapPoll(finalPoll, closed.version);
    }

    await events?.publish(context, "chat.poll.closed", {
      conversation: poll.conversation, poll: poll.id, message: poll.messageId,
      ...(resultMessageId ? { resultMessage: resultMessageId } : {}), totalVoters: view.totalVoters,
    }, { subject: poll.conversation });

    return { poll: await viewOf(finalPoll, context.actor.id), ...(resultMessageId ? { resultMessage: resultMessageId } : {}) };
  }

  /** Lazily closes a poll whose closing time has passed if the worker task hasn't fired yet. */
  async function ensureFreshState(context: ExecutionContext, poll: StoredPoll): Promise<StoredPoll> {
    if (poll.state !== "open" || poll.closesAt === undefined || now() < poll.closesAt) return poll;
    await closeDue(poll.workspace, { conversation: poll.conversation, poll: poll.id }, { id: randomUUID(), correlationid: context.correlationId ?? randomUUID() });
    return (await repository.poll(poll.workspace, poll.id)) ?? poll;
  }

  async function votePoll(input: Input, context: ExecutionContext): Promise<{ poll: ChatPollView }> {
    if (namesAgent(context)) throw new WorkspaceError("forbidden", "An agent does not vote in a poll on behalf of a person.");
    const conversationId = String(input.conversation);
    const pollId = String(input.poll);
    let { poll } = await visiblePoll(context, conversationId, pollId);
    poll = await ensureFreshState(context, poll);
    if (poll.state !== "open") throw new WorkspaceError("conflict", "This poll is already closed.");

    const raw = Array.isArray(input.options) ? input.options : [];
    const indices = [...new Set(raw.map((entry) => Number(entry)))];
    for (const idx of indices) {
      if (!Number.isInteger(idx) || idx < 0 || idx >= poll.options.length) {
        throw new WorkspaceError("invalid_input", `Option index ${idx} is out of range.`);
      }
    }
    if (!poll.multiple && indices.length > 1) {
      throw new WorkspaceError("invalid_input", "This poll accepts only one choice.");
    }

    if (poll.anonymous) {
      if (!indices.length) throw new WorkspaceError("invalid_input", "Choose at least one option to vote in an anonymous poll.");
      await repository.atomically(context.workspace, async (store) => {
        const live = await store.poll(context.workspace, poll.id);
        if (!live || live.state !== "open") throw new WorkspaceError("conflict", "This poll is already closed.");
        const fresh = await store.putPollReceipt(context.workspace, poll.id, context.actor.id);
        if (!fresh) throw new WorkspaceError("conflict", "You have already voted in this anonymous poll.");
        await store.addPollAnonVotes(context.workspace, indices.map((optionIndex) => ({
          workspace: context.workspace, poll: poll.id, id: randomUUID(), optionIndex,
        })));
      });
    } else {
      await repository.atomically(context.workspace, async (store) => {
        const live = await store.poll(context.workspace, poll.id);
        if (!live || live.state !== "open") throw new WorkspaceError("conflict", "This poll is already closed.");
        await store.replacePollVotes(context.workspace, poll.id, context.actor.id, indices, now());
      });
    }

    const view = await viewOf(poll, context.actor.id);
    // For anonymous polls, publish under systemContext so even EventEnvelope.actorid never carries the voter's id.
    await events?.publish(poll.anonymous ? systemContext(context.workspace) : context, "chat.poll.voted", {
      conversation: conversationId, poll: poll.id, message: poll.messageId, totalVoters: view.totalVoters,
    }, { subject: conversationId });
    return { poll: view };
  }

  async function closePoll(input: Input, context: ExecutionContext): Promise<{ poll: ChatPollView; resultMessage?: string }> {
    const conversationId = String(input.conversation);
    const pollId = String(input.poll);

    const under = namesAgent(context) ? await deps.agents.posting(context, conversationId, "chat.poll.close") : undefined;
    if (namesAgent(context) && !under) {
      throw new WorkspaceError("forbidden", "Only the agent appointed to this space closes a poll under its appointment.");
    }
    if (under && !under.record.duties.includes("polls")) {
      throw new WorkspaceError("forbidden", "The space agent's Polls duty is turned off.");
    }

    if (under) {
      const poll = await repository.poll(context.workspace, pollId);
      if (!poll || poll.conversation !== conversationId) throw new WorkspaceError("not_found", "There is no such poll in this conversation.");
      return closePollInternal(context, poll, { closedBy: under.record.agent?.id ?? context.actor.id, under });
    }

    const { member, poll } = await visiblePoll(context, conversationId, pollId);
    if (poll.createdBy !== context.actor.id && member.role !== "manager") {
      throw new WorkspaceError("forbidden", "Only the poll's creator or a space manager can close it.");
    }
    return closePollInternal(context, poll, { closedBy: context.actor.id, postAsCaller: true });
  }

  async function getPoll(input: Input, context: ExecutionContext): Promise<{ poll: ChatPollView }> {
    let { poll } = await visiblePoll(context, String(input.conversation), String(input.poll));
    poll = await ensureFreshState(context, poll);
    return { poll: await viewOf(poll, context.actor.id) };
  }

  async function listPolls(input: Input, context: ExecutionContext): Promise<{ polls: ChatPollView[] }> {
    const conversationId = String(input.conversation);
    const { member } = await chat.within(context, conversationId);
    const limit = typeof input.limit === "number" ? Math.min(100, Math.max(1, Math.floor(input.limit))) : 50;
    const stateFilter = typeof input.state === "string" ? input.state : undefined;
    const all = await repository.polls(context.workspace, conversationId, limit);
    const visible: ChatPollView[] = [];
    for (let entry of all) {
      const msg = await repository.message(context.workspace, entry.messageId);
      if (!msg || msg.removedAt || msg.position < member.firstPosition) continue;
      entry = await ensureFreshState(context, entry);
      if (stateFilter && entry.state !== stateFilter) continue;
      visible.push(await viewOf(entry, context.actor.id));
    }
    return { polls: visible };
  }

  async function remindPoll(input: Input, context: ExecutionContext): Promise<{ reminded: string[]; pendingCount: number; message?: string }> {
    const conversationId = String(input.conversation);
    const pollId = String(input.poll);
    const under = namesAgent(context) ? await deps.agents.posting(context, conversationId, "chat.poll.remind") : undefined;
    if (namesAgent(context) && !under) {
      throw new WorkspaceError("forbidden", "Only the agent appointed to this space reminds poll non-voters under its appointment.");
    }
    if (under && !under.record.duties.includes("polls")) {
      throw new WorkspaceError("forbidden", "The space agent's Polls duty is turned off.");
    }

    let poll: StoredPoll | undefined;
    if (under) {
      poll = await repository.poll(context.workspace, pollId);
      if (!poll || poll.conversation !== conversationId) throw new WorkspaceError("not_found", "There is no such poll in this conversation.");
    } else {
      const found = await visiblePoll(context, conversationId, pollId);
      poll = found.poll;
      if (poll.createdBy !== context.actor.id && found.member.role !== "manager") {
        throw new WorkspaceError("forbidden", "Only the poll's creator or a space manager can remind non-voters.");
      }
    }
    poll = await ensureFreshState(context, poll);
    if (poll.state !== "open") throw new WorkspaceError("conflict", "This poll is already closed.");

    const activeIds = await repository.activeMemberIds(context.workspace, conversationId);
    const roles = await chat.rolesOf(context.workspace, activeIds);
    const eligible = activeIds.filter((user) => roles.has(user) && roles.get(user) !== "guest");
    const voted = new Set<string>(
      poll.anonymous
        ? await repository.pollReceiptUsers(context.workspace, poll.id)
        : (await repository.pollVotes(context.workspace, poll.id)).map((v) => v.user),
    );
    const nonVoters = eligible.filter((user) => !voted.has(user));
    if (!nonVoters.length) return { reminded: [], pendingCount: 0 };

    const locale = await localeOf(context);
    const zh = locale.toLowerCase().startsWith("zh");
    const reminderText = zh
      ? `提醒：投票「${poll.question}」仍在进行中，还有 ${nonVoters.length} 位成员尚未投票。`
      : `Reminder: the poll "${poll.question}" is still open — ${nonVoters.length} ${nonVoters.length === 1 ? "member has" : "members have"} not voted yet.`;

    const targetThread = poll.thread ?? poll.messageId;
    let messageId: string | undefined;
    if (under) {
      const conv = await repository.conversation(context.workspace, conversationId);
      const everyone = conv ? await readingOf(context.workspace, conv) : undefined;
      const posted = await deps.agents.post(context, {
        conversation: conversationId, thread: targetThread, text: reminderText, files: [], mentions: [], id: `poll-rem-${poll.id}-${now()}`,
      }, under, async () => {
        if (everyone && (await everyone([{ workspace: context.workspace, type: MESSAGE, id: poll.messageId }])).some((ok) => !ok)) {
          throw new WorkspaceError("forbidden", "Not everyone in this space may read this poll.");
        }
      }, false);
      messageId = posted.id;
    } else {
      const sent = await chat.send(context, { conversation: conversationId, thread: targetThread, text: reminderText });
      messageId = sent.id;
    }
    // CRITICAL (AGH-260): On an anonymous poll, NEVER return individual non-voter IDs so nobody can correlate live
    // option counts against who disappeared from `reminded`. Return `reminded: []` and count-only `pendingCount`.
    return {
      reminded: poll.anonymous ? [] : nonVoters,
      pendingCount: nonVoters.length,
      ...(messageId ? { message: messageId } : {}),
    };
  }

  /** Worker handler for automatic closing at `closesAt` (HAT-96). */
  async function closeDue(workspace: string, task: PollCloseTask, cause: Pick<EventEnvelope, "id" | "correlationid">) {
    const poll = await repository.poll(workspace, task.poll);
    if (!poll || poll.conversation !== task.conversation || poll.state !== "open") return { closed: false };
    if (poll.closesAt !== undefined && now() < poll.closesAt) return { closed: false };

    const registry = deps.registry();
    const record = await repository.spaceAgent(workspace, task.conversation);
    if (registry && appointedAgent(record) && record.duties.includes("polls")) {
      const acting = await deps.agents.underAppointment(workspace, task.conversation, cause);
      if (acting) {
        try {
          const result = await registry.execute("chat.poll.close", { conversation: task.conversation, poll: poll.id }, acting.context);
          return { closed: true, result };
        } catch (error) {
          deps.log?.(error);
        }
      }
    }

    // Fallback for polls created without an agent (or after appointment ended): close and post summary as creator if still active.
    const creatorRole = (await chat.rolesOf(workspace, [poll.createdBy])).get(poll.createdBy);
    const creatorMember = creatorRole ? await repository.member(workspace, task.conversation, poll.createdBy) : undefined;
    if (creatorRole && creatorMember?.state === "active") {
      const creatorContext: ExecutionContext = {
        workspace, role: creatorRole, actor: { id: poll.createdBy, name: poll.createdBy, kind: "person" },
        scopes: ["read", "write"], channel: "automation", requestId: randomUUID(), correlationId: cause.correlationid,
      };
      const result = await closePollInternal(creatorContext, poll, { closedBy: poll.createdBy, postAsCaller: true });
      return { closed: true, result };
    }
    const result = await closePollInternal(systemContext(workspace, cause.id), poll, { closedBy: "system", postAsCaller: false });
    return { closed: true, result };
  }

  /** Mention trigger for the space agent when `polls` duty is on (AGH-260, HAT-96). */
  async function fromMention(
    context: ExecutionContext,
    record: Appointed,
    _space: StoredConversation,
    asked: ChatMessage,
  ): Promise<{ message: string; kind: "poll" } | undefined> {
    if (!record.duties.includes("polls")) return undefined;
    const text = asked.text.trim();
    const registry = deps.registry();
    if (asksToCreatePoll(text)) {
      const parsed = parsePollRequest(text);
      if (!parsed) return undefined;
      const createInput = {
        conversation: asked.conversation,
        ...(asked.thread ? { thread: asked.thread } : {}),
        question: parsed.question,
        options: parsed.options,
        multiple: parsed.multiple,
        anonymous: parsed.anonymous,
        ...(parsed.closeInMinutes !== undefined ? { closeInMinutes: parsed.closeInMinutes } : {}),
      };
      // Route through the capability registry so AX1 ruling ("ask" vs "free") and audit records apply consistently.
      if (registry) {
        const created = await registry.execute("chat.poll.create", createInput, context) as { message: string };
        return { message: created.message, kind: "poll" };
      }
      const under = await deps.agents.posting(context, asked.conversation, "chat.poll.create");
      if (!under || under.ruling !== "free") return undefined;
      const created = await createPoll(createInput, context);
      return { message: created.message, kind: "poll" };
    }
    if (asksToClosePoll(text)) {
      // Prevent privilege escalation: only the poll's creator or an active non-guest manager who can see the poll
      // under CHAT-004 history rules may instruct the space agent to close it.
      const senderMember = await repository.member(context.workspace, asked.conversation, asked.sender.id);
      if (!senderMember || senderMember.state !== "active") return undefined;
      const senderRole = (await chat.rolesOf(context.workspace, [asked.sender.id])).get(asked.sender.id);
      const isManager = Boolean(senderRole && senderRole !== "guest" && senderMember.role === "manager");
      const candidates = (await repository.polls(context.workspace, asked.conversation, 20))
        .filter((entry) => entry.state === "open" && (!asked.thread || entry.thread === asked.thread || entry.messageId === asked.thread));
      let open: StoredPoll | undefined;
      for (const entry of candidates) {
        const pollMsg = await repository.message(context.workspace, entry.messageId);
        if (!pollMsg || pollMsg.removedAt || pollMsg.position < senderMember.firstPosition) continue;
        if (asked.sender.id === entry.createdBy || isManager) {
          open = entry;
          break;
        }
      }
      if (!open) return undefined;
      const closeInput = { conversation: asked.conversation, poll: open.id };
      if (registry) {
        const closed = await registry.execute("chat.poll.close", closeInput, context) as { resultMessage?: string };
        return { message: closed.resultMessage ?? open.messageId, kind: "poll" };
      }
      const under = await deps.agents.posting(context, asked.conversation, "chat.poll.close");
      if (!under || under.ruling !== "free") return undefined;
      const closed = await closePoll(closeInput, context);
      return { message: closed.resultMessage ?? open.messageId, kind: "poll" };
    }
    return undefined;
  }

  const definitions = {
    create: {
      ...base, id: "chat.poll.create", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
      acts: [{ act: "post", resource: CONVERSATION, target: "conversation", reaches: ["people"] }],
      description: "Creates a poll with 2 to 10 options in a Chat conversation (single or multiple choice, named or anonymous, with an optional closing time) and posts it as a live poll card. Works without any agent or model; an appointed space agent may also create one when its Polls duty is on.",
      input: {
        type: "object", additionalProperties: false, required: ["conversation", "question", "options"],
        properties: {
          conversation: { ...idSchema, description: "The conversation or space id." },
          thread: { ...idSchema, description: "Optional thread root message id to post the poll in." },
          question: { type: "string", minLength: 1, maxLength: 300, description: "The poll question." },
          options: { type: "array", minItems: POLL_OPTION_MIN, maxItems: POLL_OPTION_MAX, items: { type: "string", minLength: 1, maxLength: 200 }, description: "2 to 10 distinct answer options." },
          multiple: { type: "boolean", description: "Allow voters to choose more than one option. Defaults to false (single choice)." },
          anonymous: { type: "boolean", description: "Keep voter identities unlinked from votes and hidden from everyone. Defaults to false." },
          closesAt: { ...instantSchema, description: "Optional ISO-8601 instant when the poll closes automatically and posts its result." },
          closeInMinutes: { type: "integer", minimum: 1, maximum: 43200, description: "Optional minutes from now when the poll closes automatically." },
        },
      },
      output: { type: "object", additionalProperties: false, required: ["poll", "message"], properties: { poll: chatPollViewSchema, message: { type: "string" } } },
    },
    vote: {
      ...base, id: "chat.poll.vote", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
      acts: [{ act: "post", resource: CONVERSATION, target: "conversation", reaches: ["people"] }],
      description: "Records the signed-in member's vote on an open Chat poll. Named polls allow changing choices until closed; anonymous polls record votes unlinked from the voter once.",
      input: {
        type: "object", additionalProperties: false, required: ["conversation", "poll", "options"],
        properties: {
          conversation: idSchema,
          poll: { ...idSchema, description: "The poll id." },
          options: { type: "array", maxItems: POLL_OPTION_MAX, items: { type: "integer", minimum: 0, maximum: POLL_OPTION_MAX - 1 }, description: "Zero-based option indices chosen." },
        },
      },
      output: { type: "object", additionalProperties: false, required: ["poll"], properties: { poll: chatPollViewSchema } },
    },
    close: {
      ...base, id: "chat.poll.close", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      acts: [{ act: "post", resource: CONVERSATION, target: "conversation", reaches: ["people"] }],
      description: "Closes an open Chat poll and posts its final result summary in the poll's thread. Allowed for the poll's creator, a space manager, or the appointed space agent.",
      input: {
        type: "object", additionalProperties: false, required: ["conversation", "poll"],
        properties: { conversation: idSchema, poll: idSchema },
      },
      output: {
        type: "object", additionalProperties: false, required: ["poll"],
        properties: { poll: chatPollViewSchema, resultMessage: { type: "string" } },
      },
    },
    get: {
      ...base, id: "chat.poll.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: CONVERSATION, target: "conversation" }],
      description: "Reads a Chat poll and its live tallies. Never exposes voter identities for anonymous polls.",
      input: {
        type: "object", additionalProperties: false, required: ["conversation", "poll"],
        properties: { conversation: idSchema, poll: idSchema },
      },
      output: { type: "object", additionalProperties: false, required: ["poll"], properties: { poll: chatPollViewSchema } },
    },
    list: {
      ...base, id: "chat.poll.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: CONVERSATION, target: "conversation" }],
      description: "Lists polls in a Chat conversation visible to the signed-in member, newest first.",
      input: {
        type: "object", additionalProperties: false, required: ["conversation"],
        properties: {
          conversation: idSchema,
          state: { type: "string", enum: ["open", "closed"], description: "Optional filter by poll state." },
          limit: { type: "integer", minimum: 1, maximum: 100 },
        },
      },
      output: { type: "object", additionalProperties: false, required: ["polls"], properties: { polls: { type: "array", items: chatPollViewSchema } } },
    },
    remind: {
      ...base, id: "chat.poll.remind", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
      acts: [{ act: "post", resource: CONVERSATION, target: "conversation", reaches: ["people"] }],
      description: "Posts a reminder in an open poll's thread when active space members have not voted yet, without exposing any anonymous vote choices or non-voter identities on anonymous polls.",
      input: {
        type: "object", additionalProperties: false, required: ["conversation", "poll"],
        properties: { conversation: idSchema, poll: idSchema },
      },
      output: {
        type: "object", additionalProperties: false, required: ["reminded", "pendingCount"],
        properties: {
          reminded: { type: "array", items: { type: "string" }, description: "User ids of non-voters for named polls; always empty for anonymous polls." },
          pendingCount: { type: "integer", minimum: 0, description: "Number of active non-guest members who have not voted yet." },
          message: { type: "string" },
        },
      },
    },
  } satisfies Record<string, CapabilityDefinition>;

  function capabilities(availability: (context: ExecutionContext) => Promise<Availability>): Capability[] {
    const cap = (definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => Promise<unknown>): Capability => ({
      definition, availability, run: run as Capability["run"],
    });
    return [
      cap(definitions.create, createPoll),
      cap(definitions.vote, votePoll),
      cap(definitions.close, closePoll),
      cap(definitions.get, getPoll),
      cap(definitions.list, listPolls),
      cap(definitions.remind, remindPoll),
    ];
  }

  return { capabilities, pollCards, closeDue, fromMention, definitions };
}

export type SpacePolls = ReturnType<typeof spacePolls>;
export type { JsonSchema };
