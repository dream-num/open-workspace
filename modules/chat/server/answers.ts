import { createHash, randomUUID } from "node:crypto";
import { CONVERSATION, MESSAGE, chatRoute, type ChatMessage, type FaqEntry, type Mention } from "@open-workspace/chat-contracts";
import { asksToArrangeMeeting } from "@open-workspace/core/space-meeting";
import { namesAgent } from "@open-workspace/core/agent-delegation";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { AUDIENCE_DEFAULTS } from "@open-workspace/core/audience";
import type { KnowledgeAnswer } from "@open-workspace/core/knowledge";
import { conversationRoute } from "@open-workspace/core/navigation";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { Audiences } from "@open-workspace/server-core/audiences";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { SharedFileAccess, SharedFileAnswers } from "@open-workspace/server-core/knowledge";
import type { Notifications } from "@open-workspace/server-core/notifications";
import type { PlaceMemoryService } from "@open-workspace/server-core/place-memory";
import type { Skills } from "@open-workspace/server-core/skills";
import { audienceReading } from "./everyone.ts";
import { asksToConclude } from "./summaries.ts";
import { systemContext } from "./projection.ts";
import type { AnswerFeedback, ChatRepository, StoredConversation, StoredFaq, StoredMessage, StoredSpaceAgent } from "./repository.ts";
import { answerState, type Chat } from "./service.ts";
import type { SpaceAgents } from "./space-agent.ts";

/*
 * Public answers of a space's agent (CA2; requirements-agent-host, AGH-210 to AGH-215; docs/design/agent-host.md,
 * section 10). The run of the appointed agent calls `chat.agent.answer` for the message that woke it; Chat answers in
 * that message's thread, as the agent, from what every member of the space may read (AGH-010):
 *
 * 1. An accepted frequent question that matches, cited by its thread (AGH-214). Words alone decide it: no model.
 * 2. Otherwise Knowledge's answer over the files sent in the space, the files the managers named and the space's
 *    messages, each source let through only where everyone in the space may read it, asked of the audience service
 *    (AX2). Its files are cited as cards (AGH-210).
 * 3. Nothing found: where something the agent's person may read would answer and not everyone may, "I cannot answer
 *    that here" (AGH-211), found by a keyword search that sends nothing to a model; else the person the managers name
 *    for the topic is mentioned, once in a thread (AGH-213); else it says it does not know. It never guesses.
 *
 * The sources are checked again right before the answer is posted, against who is in the space then (AGH-011).
 * Resolving a thread proposes a frequent question to the managers; a member marks an answer helpful or wrong, and a
 * wrong one is shown disputed until a manager marks it corrected.
 */

/** The agent's fixed sentences, in the language of the run's context: English, and Chinese where that is asked. */
const phrases = {
  en: {
    cannot: "I cannot answer that here: what answers it is not something everyone in this space may read.",
    unknown: "I don't know the answer from this space's sources.",
    handover: (who: string, topic: string) => `I don't know the answer from this space's sources. ${who} can help with ${topic}.`,
    faq: (answer: string, link: string) => `${answer}\n\nFrom this space's frequent questions: ${link}`,
    duplicate: (link: string) => `This was asked and discussed earlier: ${link}`,
    offTopic: (spaceName: string, link: string) => `This question may fit better in ${spaceName}: ${link}`,
    memory: (notes: string) => `${notes}\n\nFrom this space's memory.`,
  },
  zh: {
    cannot: "我无法在这里回答：能回答这个问题的资料并非本聊天室所有人都能读取。",
    unknown: "本聊天室的资料中没有这个问题的答案。",
    handover: (who: string, topic: string) => `本聊天室的资料中没有这个问题的答案。${who} 可以帮忙解答关于“${topic}”的问题。`,
    faq: (answer: string, link: string) => `${answer}\n\n来自本聊天室的常见问题：${link}`,
    duplicate: (link: string) => `这个问题之前已经讨论过：${link}`,
    offTopic: (spaceName: string, link: string) => `这个问题可能更适合发到「${spaceName}」：${link}`,
    memory: (notes: string) => `${notes}\n\n来自本聊天室的记忆。`,
  },
};
const phrasesFor = (context: ExecutionContext) => context.localization?.uiLocale?.toLowerCase().startsWith("zh") ? phrases.zh : phrases.en;

/** The words that carry a question's meaning, lowercased: Latin words of three letters or more, and each Han character. */
export function meaningfulWords(text: string): Set<string> {
  const words = new Set<string>();
  for (const match of text.toLowerCase().normalize("NFKC").matchAll(/[\p{L}\p{N}]+/gu)) {
    const word = match[0];
    if (/\p{Script=Han}/u.test(word)) for (const character of word) words.add(character);
    else if (word.length >= 3 && !STOP.has(word)) words.add(word);
  }
  return words;
}
const STOP = new Set(["the", "and", "what", "which", "who", "how", "when", "where", "why", "for", "are", "our", "you", "your", "can", "does", "this", "that", "with", "from", "about", "there", "have", "has", "was", "were", "will", "would", "should", "could", "please"]);

/** Whether a frequent question answers this one: most of its own meaningful words are in it (AGH-214). Words alone, no model. */
export function faqMatches(question: string, entry: Pick<StoredFaq, "question">) {
  const asked = meaningfulWords(question);
  const own = [...meaningfulWords(entry.question)];
  return own.length > 0 && own.filter((word) => asked.has(word)).length / own.length >= 0.6;
}

/**
 * Matches audience-safe space memory notes (AX3; AGH-015, HAT-10) relevant to a member's question.
 * Returns matched notes (newest first, up to 3) when meaningful words overlap or the question explicitly asks for
 * this space's remembered notes/rules/open items. Never touches any person's personal memory.
 */
export function spaceMemoryMatches<T extends { category: string; text: string }>(question: string, entries: readonly T[]): T[] {
  if (!entries.length) return [];
  const asking = meaningfulWords(question);
  if (!asking.size) return [];
  const wantsMemoryOverview = /\b(space memory|remembered|space rules|open items|decisions)\b/i.test(question) || /(\u804a\u5929\u5ba4\u8bb0\u5fc6|\u7a7a\u95f4\u8bb0\u5fc6|\u8bb0\u4f4f|\u89c4\u5219|\u5f85\u529e)/.test(question);
  const scored = entries
    .map((entry) => {
      const words = meaningfulWords(entry.text);
      let hits = 0;
      for (const word of asking) if (words.has(word)) hits++;
      return { entry, hits, ratio: hits / asking.size };
    })
    .filter((item) => item.hits >= 2 || (asking.size <= 3 && item.hits >= 1 && item.ratio >= 0.5))
    .sort((left, right) => right.hits - left.hits || right.ratio - left.ratio);
  if (scored.length) return scored.slice(0, 3).map((item) => item.entry);
  if (wantsMemoryOverview) return entries.slice(0, 5);
  return [];
}

/**
 * Whether a message asks something, by rules alone (WSA-014, AGH-212): a question mark at its end, or a question word
 * first. A question mark elsewhere, in a link or a quotation, makes no question.
 */
export function asksSomething(text: string) {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/[?？]\s*$/u.test(trimmed)) return true;
  return /^(who|what|when|where|why|how|which|is|are|can|could|does|do|did|should|will|would)\b/iu.test(trimmed) || /^(谁|什么|何时|哪里|为什么|怎么|如何|哪|是否|能否|可以)/u.test(trimmed) || /(吗|呢)[。.!！]?$/u.test(trimmed);
}

export interface AnswerDeps {
  chat: Pick<Chat, "within" | "message" | "members" | "rolesOf">;
  repository: ChatRepository;
  agents: Pick<SpaceAgents, "posting" | "post" | "managers">;
  answers(): SharedFileAnswers | undefined;
  audiences(): Audiences | undefined;
  /** Place-scoped memory for this space alone (AX3; AGH-015, HAT-10). Never personal memory. */
  placeMemory?(): PlaceMemoryService | undefined;
  skills?(): Pick<Skills, "forRole"> | undefined;
  documents?: Documents;
  events?: Events;
  notifications?: Pick<Notifications, "notify">;
  /** A thread's conclusion from what every member may read (CA5, AGH-242): asked for by a mention, it is the answer. */
  conclusion?(context: ExecutionContext, record: StoredSpaceAgent & Required<Pick<StoredSpaceAgent, "agent" | "delegation" | "appointedBy">>, space: StoredConversation, thread: string):
    Promise<{ text: string; sources: ResourceRef[] } | undefined>;
  /** A commitment proposed as a pending to-do when mentioned on a message (CA4, AGH-230, HAT-87). */
  proposeTodo?(context: ExecutionContext, record: StoredSpaceAgent & Required<Pick<StoredSpaceAgent, "agent" | "delegation" | "appointedBy">>, space: StoredConversation, asked: ChatMessage):
    Promise<{ text: string; sources: ResourceRef[] } | undefined>;
  /** Finding candidate meeting times from members' free/busy schedules when asked by a mention (CA6, AGH-250). */
  proposeMeeting?(context: ExecutionContext, record: StoredSpaceAgent & Required<Pick<StoredSpaceAgent, "agent" | "delegation" | "appointedBy">>, space: StoredConversation, asked: ChatMessage):
    Promise<{ message: string; kind: "meeting_proposal" } | undefined>;
  /** Creating or closing a poll in the space when asked by a mention (CA7, AGH-260). */
  handlePoll?(context: ExecutionContext, record: StoredSpaceAgent & Required<Pick<StoredSpaceAgent, "agent" | "delegation" | "appointedBy">>, space: StoredConversation, asked: ChatMessage):
    Promise<{ message: string; kind: "poll" } | undefined>;
  log?(error: unknown): void;
  now?: () => number;
}

type Input = Record<string, unknown>;
const fileRef = (workspace: string, id: string): ResourceRef => ({ workspace, type: "drive.file", id });
const messageRef = (workspace: string, id: string): ResourceRef => ({ workspace, type: MESSAGE, id });
/**
 * The id of the agent's reply to a member's message: one per asked message, so that a run done twice posts once. A
 * real answer, from the sources or a frequent question, is marked by its id: only it takes Helpful and Wrong and may
 * become a frequent question; "I cannot answer", "I don't know" and a handover are replies, not answers.
 */
export const ANSWER_PREFIX = "agent-answer-";
const REPLY_PREFIX = "agent-reply-";
const ROUTE_PREFIX = "agent-route-";
const replyId = (asked: string, kind: string) => (kind === "answer" || kind === "faq" ? ANSWER_PREFIX : kind === "offTopic" ? ROUTE_PREFIX : REPLY_PREFIX) + createHash("sha256").update(asked).digest("hex").slice(0, 40);
export const isAgentAnswer = (message: Pick<StoredMessage, "id" | "app">) => Boolean(message.app && (message.app.personalFace || message.app.organizationAgent) && message.id.startsWith(ANSWER_PREFIX));

const appointedAgent = (record: StoredSpaceAgent | undefined): record is StoredSpaceAgent & Required<Pick<StoredSpaceAgent, "agent" | "delegation" | "appointedBy">> =>
  Boolean(record?.delegation && record.agent && record.appointedBy);

export function spaceAnswers(deps: AnswerDeps) {
  const { chat, repository, events } = deps;
  const now = deps.now ?? Date.now;

  /** The member the agent reads the space as: its person, or the manager who appointed the organization's agent (AGH-204). */
  function readerOf(context: ExecutionContext, record: StoredSpaceAgent & { agent: NonNullable<StoredSpaceAgent["agent"]> }, role: string): ExecutionContext {
    const user = record.agent.person ?? record.appointedBy!;
    return { workspace: context.workspace, role: role as ExecutionContext["role"], actor: { id: user, name: user, kind: "person" }, scopes: ["read"], channel: "automation",
      requestId: randomUUID(), ...(context.localization ? { localization: context.localization } : {}) };
  }

  const readingOf = audienceReading({ audiences: deps.audiences });

  /**
   * The files the space may answer from: the files the managers named and those sent in its newest 100 messages that
   * carry files. Read once per answer, never the whole space's history.
   */
  async function spaceFiles(workspace: string, conversation: string, record: StoredSpaceAgent) {
    const files = new Set(record.sources.filter((source) => source.type === "drive.file").map((source) => source.id));
    for (const message of await repository.withFiles(workspace, conversation, { from: 0, limit: 100 })) if (!message.removedAt) for (const id of message.files) files.add(id);
    return files;
  }

  /**
   * The space's sources, each let through by `allowed`: everyone's reading for the answer, the agent's person's for the
   * check of AGH-211. Each time Knowledge asks for access, every verdict is made anew: none is kept across the model's
   * call. At most 40 sources are weighed each time (AUDIENCE_DEFAULTS.candidates); past them nothing more is let
   * through. Each source let through is kept in `admitted`, so that all of them are checked again before posting.
   */
  function access(workspace: string, conversation: StoredConversation, files: Set<string>, reader: ExecutionContext,
    allowed: (resource: ResourceRef) => Promise<boolean>, admitted?: Map<string, ResourceRef>): () => Promise<SharedFileAccess> {
    return async () => {
      const checked = new Map<string, boolean>();
      const once = async (resource: ResourceRef) => {
        const key = `${resource.type}\u0000${resource.id}`;
        if (!checked.has(key)) {
          if (checked.size >= AUDIENCE_DEFAULTS.candidates) return false;
          const verdict = await allowed(resource).catch(() => false);
          checked.set(key, verdict);
          if (verdict) admitted?.set(key, resource);
        }
        return checked.get(key)!;
      };
      return {
        files, readable: async (id) => files.has(id) && once(fileRef(workspace, id)),
        passages: { type: MESSAGE, place: { workspace, type: CONVERSATION, id: conversation.id }, reader, async readable(id) {
          const message = await repository.message(workspace, id);
          return Boolean(message && message.conversation === conversation.id && !message.app && !message.notice && !message.removedAt) && once(messageRef(workspace, id));
        } },
      };
    };
  }

  /** Answers once; where an unprompted run ends without posting, the place its wake reserved is given back (AGH-032). */
  async function answer(input: Input, context: ExecutionContext, signal?: AbortSignal) {
    const run = { posted: false, unprompted: false };
    try { return await answerOnce(input, context, run, signal); }
    catch (error) {
      if (run.unprompted && !run.posted) await repository.releaseUnprompted(context.workspace, String(input.message)).catch((failure) => deps.log?.(failure));
      throw error;
    }
  }

  async function answerOnce(input: Input, context: ExecutionContext, run: { posted: boolean; unprompted: boolean }, signal?: AbortSignal) {
    const { workspace } = context;
    const id = String(input.conversation);
    const under = await deps.agents.posting(context, id, "chat.agent.answer");
    if (!under) throw new WorkspaceError("forbidden", "Only the agent appointed to this space answers in it, in the run it was woken for.");
    const { record } = under;
    if (!appointedAgent(record)) throw new WorkspaceError("not_found", "This space has no agent.");
    const roles = await chat.rolesOf(workspace, [record.agent.person ?? record.appointedBy]);
    const role = roles.get(record.agent.person ?? record.appointedBy);
    if (!role) throw new WorkspaceError("forbidden", "The agent's person is no longer a member of the organization.");
    const reader = readerOf(context, record, role);
    const { conversation } = await chat.within(reader, id);
    if (conversation.kind !== "space" || conversation.encrypted) throw new WorkspaceError("precondition_failed", "Only a space that is not encrypted has an agent.");
    const asked = await chat.message(reader, { conversation: id, message: String(input.message) });
    if (asked.sender.kind !== "person" || asked.removed || asked.notice) throw new WorkspaceError("invalid_input", "The agent answers a member's message.");
    const stored = (await repository.message(workspace, asked.id))!;
    const thread = asked.thread ?? asked.id;
    const question = asked.text.trim();
    const words = phrasesFor(context);
    const prompted = asked.mentions.some((mention) => mention.ref.kind === "agent" && mention.ref.id === record.agent.id);
    run.unprompted = !prompted;
    // The run asked once for this message: an answer already in its thread is the answer (AGH-212).
    const earlier = await repository.timeline(workspace, id, { thread, from: 0, after: stored.position, limit: 100, order: "asc" });
    const given = earlier.find((entry) => entry.app && entry.sender === record.agent.id && !entry.removedAt);
    if (given) return { message: given.id, kind: "earlier" as const };

    // Who is in the space, read once for this answer; every source it weighs is checked against it (AGH-010, AGH-011).
    const everyone = await readingOf(workspace, conversation);
    const admitted = new Map<string, ResourceRef>();
    async function reply(text: string, files: string[], kind: string, sources: ResourceRef[] = [], mentions: Mention[] = [], extraCheck?: () => Promise<void>) {
      const posted = await deps.agents.post(context, { conversation: id, thread, text, files, mentions, id: replyId(stored.id, kind) }, under!, async () => {
        // Checked again right before the answer is posted, against who is in the space now (AGH-011): what it cites
        // and every source that was let through to the model.
        const all = new Map(sources.map((source) => [`${source.type}\u0000${source.id}`, source]));
        if (kind === "answer") for (const [key, source] of admitted) all.set(key, source);
        if ((await everyone([...all.values()])).some((readable) => !readable)) throw new WorkspaceError("forbidden", "Someone in the space can no longer read what the answer was made from. Nothing is posted.");
        await extraCheck?.();
      }, true);
      run.posted = true;
      // What the agent posts unprompted counts toward managed mode's limits (AGH-032): the place its wake reserved,
      // keyed by the asked message, which stays; kept here too where nothing reserved it.
      if (!prompted) await repository.putUnprompted({ workspace, conversation: id, message: stored.id, thread, at: now() });
      return { message: posted.id, kind };
    }

    // A member who asks the agent to create or close a poll, where the Polls duty is on (CA7, AGH-260).
    if (prompted && deps.handlePoll && record.duties.includes("polls")) {
      const handled = await deps.handlePoll(context, record, conversation, asked);
      if (handled) return handled;
    }

    // A member who asks the agent to arrange a meeting or find a time, where the Meetings duty is on (CA6, AGH-250).
    if (prompted && deps.proposeMeeting && record.duties.includes("meetings") && asksToArrangeMeeting(question)) {
      const proposed = await deps.proposeMeeting(context, record, conversation, asked);
      if (proposed) return proposed;
    }

    // A member who asks the agent to sum up a thread, where it makes summaries, is answered with the thread's conclusion (AGH-242).
    if (deps.conclusion && record.duties.includes("summaries") && asksToConclude(question)) {
      const replied = asked.thread || (await repository.timeline(workspace, id, { thread, from: 0, limit: 1, order: "asc" })).length;
      const made = replied ? await deps.conclusion(context, record, conversation, thread) : undefined;
      if (made) return reply(made.text, [], "conclusion", made.sources);
    }

    // Mentioned on a message with a commitment, where the space agent tracks to-dos: propose a pending to-do to its owner (CA4, AGH-230, HAT-87).
    if (prompted && deps.proposeTodo && record.duties.includes("todos")) {
      const proposed = await deps.proposeTodo(context, record, conversation, asked);
      if (proposed) return reply(proposed.text, [], "todo-proposal", proposed.sources);
    }

    // 1. A frequent question the managers accepted.
    const faq = (await repository.faqs(workspace, id)).find((entry) => entry.state === "accepted" && faqMatches(question, entry));
    if (faq) {
      const source = await repository.message(workspace, faq.thread);
      if (source && !source.removedAt) {
        const [readable] = await everyone([messageRef(workspace, faq.thread)]);
        if (readable) return reply(words.faq(faq.answer, "#" + chatRoute({ conversation: id, thread: faq.thread })), [], "faq", [messageRef(workspace, faq.thread)]);
      }
    }

    // 1b. Duplicate question asked earlier in this space (AGH-223, HAT-81): strictly AX2 audience-safe so an earlier
    // thread outside any current member's visible history (CHAT-004) is never linked or revealed.
    if (question && record.duties.includes("housekeeping")) {
      const askedWords = meaningfulWords(question);
      if (askedWords.size >= 2) {
        const earlierRoots = (await repository.timeline(workspace, id, { thread: "", from: 0, before: stored.position, limit: 100, order: "desc" }))
          .filter((entry) => !entry.removedAt && !entry.notice && !entry.app && entry.id !== thread);
        if (earlierRoots.length) {
          const stats = new Map((await repository.threads(workspace, id, earlierRoots.map((entry) => entry.id), 0)).map((entry) => [entry.root, entry]));
          const candidates = earlierRoots.filter((entry) => (stats.get(entry.id)?.replies ?? 0) > 0);
          if (candidates.length) {
            const readableFlags = await everyone(candidates.map((entry) => messageRef(workspace, entry.id)));
            for (let index = 0; index < candidates.length; index++) {
              if (!readableFlags[index]) continue;
              const candidate = candidates[index];
              const candidateReplies = await repository.timeline(workspace, id, { thread: candidate.id, from: 0, limit: 20, order: "asc" });
              const hasAnswer = candidateReplies.some((entry) => !entry.removedAt && !entry.notice && (!entry.app || entry.id.startsWith(ANSWER_PREFIX)));
              if (!hasAnswer) continue;
              const candidateView = await chat.message(reader, { conversation: id, message: candidate.id }).catch(() => undefined);
              if (!candidateView?.text) continue;
              const priorWords = meaningfulWords(candidateView.text);
              if (priorWords.size < 2) continue;
              const shared = [...askedWords].filter((word) => priorWords.has(word)).length;
              const coverage = shared / Math.min(askedWords.size, priorWords.size);
              if (shared >= 2 && coverage >= 0.6) {
                return reply(words.duplicate("#" + chatRoute({ conversation: id, thread: candidate.id })), [], "duplicate", [messageRef(workspace, candidate.id)]);
              }
            }
          }
        }
      }
    }

    // 2. Knowledge, over what everyone in the space may read, guided by the space's active managing skill (AGH-020, AGH-021).
    const knowledge = deps.answers();
    const files = await spaceFiles(workspace, id, record);
    let found: KnowledgeAnswer = { found: false, sources: [] };
    if (knowledge && question) {
      const each = async (resource: ResourceRef) => (await everyone([resource]))[0] === true;
      const skillsPort = deps.skills?.();
      const activeSkill = skillsPort?.forRole
        ? (await skillsPort.forRole(workspace, "spaceAgent", record.skill).catch(() => undefined)) ?? (await skillsPort.forRole(workspace, "spaceAgent").catch(() => undefined))
        : undefined;
      const guidance = activeSkill || record.instructions || record.tone
        ? {
          ...(activeSkill ? { skill: { name: activeSkill.name, instructions: activeSkill.instructions } } : {}),
          ...(record.instructions ? { extraInstructions: record.instructions } : {}),
          ...(record.tone ? { tone: record.tone } : {}),
        }
        : undefined;
      found = await knowledge.answer(question, context, access(workspace, conversation, files, reader, each, admitted), signal, undefined, guidance);
    }
    if (found.found && found.answer) {
      const cited = [...new Set(found.sources.filter((source) => source.resource.type === "drive.file").map((source) => source.resource.id))];
      const sources = found.sources.map((source) => source.resource);
      // Every member may read each of them, the agent's person among them: they go as cards, each opened under its reader's access.
      const own = deps.documents ? (await Promise.all(cited.map(async (file) => await deps.documents!.allowed(callerOf(reader), file, "read").catch(() => false) ? file : undefined))).filter((file): file is string => Boolean(file)) : [];
      // A message carries at most 20 files: the first cited go as cards, every source is still checked before posting.
      return reply(found.answer, own.slice(0, 20), "answer", sources);
    }

    // 3. Not everyone may read what answers it: said so, and nothing of it is named (AGH-211).
    if (knowledge?.search && question) {
      const mine = async (resource: ResourceRef) => resource.type === "drive.file" ? Boolean(await deps.documents?.allowed(callerOf(reader), resource.id, "read"))
        : resource.type === MESSAGE ? Boolean(await chat.message(reader, { conversation: id, message: resource.id }).then(() => true, () => false)) : false;
      const page = await knowledge.search({ query: question, ranking: "keyword", limit: 10 }, context, access(workspace, conversation, files, reader, mine));
      const hidden = page.passages.length ? (await everyone(page.passages.map((passage) => passage.resource))).some((readable) => !readable) : false;
      if (hidden) return reply(words.cannot, [], "cannot");
    }
    // 3b. Audience-safe space memory (AX3; AGH-015, HAT-10): strictly this space's memory, never any person's personal memory.
    // Every entry citing a space message is checked against everyone currently present (AX2) and re-verified before posting (AGH-011).
    const memory = deps.placeMemory?.();
    if (memory && question) {
      const rawNotes = await memory.recall(workspace, "space", id).catch(() => []);
      const messageRefs = rawNotes
        .filter((entry) => entry.provenance.sourceKind === "message" && Boolean(entry.provenance.sourceId))
        .map((entry) => messageRef(workspace, entry.provenance.sourceId!));
      const messageReadable = messageRefs.length ? await everyone(messageRefs) : [];
      const readableById = new Map<string, boolean>();
      messageRefs.forEach((ref, index) => readableById.set(ref.id, Boolean(messageReadable[index])));
      const notes = rawNotes.filter((entry) => entry.provenance.sourceKind !== "message" || Boolean(entry.provenance.sourceId && readableById.get(entry.provenance.sourceId)));
      const matched = spaceMemoryMatches(question, notes);
      if (matched.length) {
        const memorySources = matched
          .filter((entry) => entry.provenance.sourceKind === "message" && Boolean(entry.provenance.sourceId))
          .map((entry) => messageRef(workspace, entry.provenance.sourceId!));
        const body = matched.length === 1 ? matched[0].text : matched.map((entry) => `- ${entry.text}`).join("\n");
        return reply(words.memory(body), [], "memory", memorySources);
      }
    }
    // 4. Handed over to whom the managers name for the topic, mentioned once in the thread; it never guesses (AGH-213, AGH-222).
    const asking = meaningfulWords(question);
    const contact = (record.contacts ?? []).find((entry) => [...meaningfulWords(entry.topic)].some((word) => asking.has(word)));
    if (contact) {
      const members = await chat.members(reader, id);
      const person = members.find((member) => member.id === contact.person);
      const whole = await repository.timeline(workspace, id, { thread, from: 0, limit: 500, order: "asc" });
      const named = whole.some((entry) => entry.app && entry.sender === record.agent.id && entry.mentions.includes(contact.person));
      if (person && !named) {
        const who = "@" + person.name;
        const text = words.handover(who, contact.topic);
        const start = text.indexOf(who);
        return reply(text, [], "handover", [], [{ ref: { kind: "person", id: person.id, resource: { workspace, type: CONVERSATION, id } }, start, length: who.length }]);
      }
    }

    // 4b. Off-topic thread suggestion (AGH-223, HAT-81): suggests once per thread the space where an off-topic question
    // belongs, checking configured related spaces first and then discoverable spaces in the organization.
    // AX2 / guest isolation: never reveal a private space to non-members or a discoverable org space in a space with guests.
    if (asking.size > 0 && record.duties.includes("housekeeping")) {
      const canSuggestSpace = async (targetId: string): Promise<boolean> => {
        const liveSource = await repository.conversation(workspace, id);
        if (!liveSource || liveSource.deletedAt) return false;
        const target = await repository.conversation(workspace, targetId);
        if (!target || target.deletedAt || target.kind !== "space" || target.id === id) return false;
        const sourceMembers = await repository.activeMemberIds(workspace, id);
        if (!sourceMembers.length) return false;
        const sourceRoles = await chat.rolesOf(workspace, sourceMembers);
        const hasGuest = Boolean(liveSource.allowsGuests) || sourceMembers.some((u) => sourceRoles.get(u) === "guest");
        if (target.discoverable && !hasGuest) return true;
        const targetMembers = new Set(await repository.activeMemberIds(workspace, target.id));
        return sourceMembers.every((u) => targetMembers.has(u));
      };
      const whole = await repository.timeline(workspace, id, { thread, from: 0, limit: 500, order: "asc" });
      const alreadySuggested = whole.some((entry) => entry.app && entry.sender === record.agent.id && entry.id.startsWith(ROUTE_PREFIX));
      if (!alreadySuggested) {
        let best: { id: string; name: string; score: number } | undefined;
        for (const route of record.relatedSpaces ?? []) {
          const target = await repository.conversation(workspace, route.conversation);
          if (!target || target.deletedAt || target.kind !== "space" || target.id === id) continue;
          if (!await canSuggestSpace(target.id)) continue;
          const targetWords = meaningfulWords(`${route.topic} ${target.name} ${target.description ?? ""}`);
          const score = [...targetWords].filter((word) => asking.has(word)).length;
          if (score > 0 && (!best || score > best.score)) best = { id: target.id, name: target.name, score };
        }
        if (!best) {
          for (const target of await repository.discoverable(workspace)) {
            if (target.id === id || target.deletedAt) continue;
            if (!await canSuggestSpace(target.id)) continue;
            const nameWords = meaningfulWords(target.name);
            const descWords = meaningfulWords(`${target.name} ${target.description ?? ""}`);
            const nameHits = [...nameWords].filter((word) => asking.has(word)).length;
            const totalHits = [...descWords].filter((word) => asking.has(word)).length;
            if ((nameHits >= 1 && totalHits >= 1) || totalHits >= 2) {
              if (!best || totalHits > best.score) best = { id: target.id, name: target.name, score: totalHits };
            }
          }
        }
        if (best) {
          const chosenId = best.id;
          return reply(words.offTopic(best.name, "#" + conversationRoute(chosenId)), [], "offTopic", [], [], async () => {
            if (!await canSuggestSpace(chosenId)) {
              throw new WorkspaceError("forbidden", "Someone in the space can no longer see the suggested space. Nothing is posted.");
            }
          });
        }
      }
    }
    return reply(words.unknown, [], "unknown");
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Resolving a thread, and the frequent questions it proposes (AGH-214, AGH-242).

  const faqView = ({ workspace: _workspace, conversation: _conversation, changedAt: _changedAt, changedBy: _changedBy, source: _source, ...entry }: StoredFaq): FaqEntry => entry;

  async function resolve(input: Input, context: ExecutionContext) {
    const { workspace } = context;
    const { conversation, member, role } = await chat.within(context, String(input.conversation));
    const root = await repository.message(workspace, String(input.thread));
    if (!root || root.conversation !== conversation.id || root.thread || root.notice || root.removedAt || root.position < member.firstPosition) {
      throw new WorkspaceError("not_found", "There is no such thread, or it is not one you may read.");
    }
    const manager = member.role === "manager" && role !== "guest";
    if (root.sender !== context.actor.id && !manager) throw new WorkspaceError("forbidden", "Only whoever started the thread or a manager of the space resolves it.");
    const before = await repository.resolution(workspace, root.id);
    if (before) return { conversation: conversation.id, thread: root.id, resolved: { at: before.at, by: before.by } };
    const at = now();
    const proposal = conversation.kind === "space" && !conversation.encrypted ? await proposeFaq(context, conversation, root) : undefined;
    await repository.atomically(workspace, async (store) => {
      if (await store.resolution(workspace, root.id)) return;
      await store.putResolution({ workspace, conversation: conversation.id, thread: root.id, at, by: context.actor.id });
      await events?.publish(context, "chat.thread.resolved", { conversation: conversation.id, thread: root.id }, { subject: conversation.id });
      if (proposal && !(await store.faqs(workspace, conversation.id)).some((entry) => entry.thread === root.id)) {
        await store.putFaq(proposal);
        await events?.publish(context, "chat.faq.changed", { conversation: conversation.id, faq: proposal.id, state: "proposed" }, { subject: conversation.id });
      }
    });
    if (proposal) {
      const managers = await deps.agents.managers(workspace, conversation.id);
      if (managers.length) await deps.notifications?.notify(systemContext(workspace), {
        recipients: managers, app: "chat", category: "agent", key: `chat-faq-proposed:${proposal.id}`, title: { id: "chat.faqProposed.title" },
        body: { id: "chat.faqProposed.body" }, link: `/#${conversationRoute(conversation.id, root.id)}`, resource: { type: CONVERSATION, id: conversation.id },
      }).catch((error) => deps.log?.(error));
    }
    return { conversation: conversation.id, thread: root.id, resolved: { at, by: context.actor.id } };
  }

  /**
   * The entry the agent proposes for a resolved thread: its question, and the last answer in it, a person's reply or
   * an answer of the agent's own that nobody disputes. The agent's "I cannot answer", "I don't know" or handover is
   * never taken for an answer, nor an app's post.
   */
  async function proposeFaq(context: ExecutionContext, conversation: StoredConversation, root: StoredMessage): Promise<StoredFaq | undefined> {
    const { workspace } = context;
    const record = await repository.spaceAgent(workspace, conversation.id);
    if (!appointedAgent(record) || !record.duties.includes("answering")) return undefined;
    const replies = (await repository.timeline(workspace, conversation.id, { thread: root.id, from: 0, limit: 200, order: "asc" })).filter((entry) => !entry.removedAt && !entry.notice);
    const answers = replies.filter((entry) => isAgentAnswer(entry) && entry.sender === record.agent.id);
    const said = answers.length ? await repository.feedback(workspace, answers.map((entry) => entry.id)) : [];
    const disputed = (entry: StoredMessage) => Boolean(answerState(said.filter((each) => each.message === entry.id), "").disputed);
    const last = [...replies].reverse().find((entry) => entry.app ? answers.includes(entry) && !disputed(entry) : true);
    if (!last) return undefined;
    const text = async (id: string) => (await chat.message(context, { conversation: conversation.id, message: id }).catch(() => undefined))?.text.trim() ?? "";
    const [question, answer] = await Promise.all([text(root.id), text(last.id)]);
    if (!question || !answer) return undefined;
    const at = now();
    return { workspace, conversation: conversation.id, id: randomUUID(), state: "proposed", thread: root.id, question: question.slice(0, 1000), answer: answer.slice(0, 4000), by: record.agent.id, at, changedAt: at, version: 1, source: last.id };
  }

  /**
   * The space's frequent questions a reader is shown: only those whose thread they may read, a thread that is still
   * there and starts within the history they were given (CHAT-004), managers included; proposed ones to managers alone.
   */
  async function listFaqs(input: Input, context: ExecutionContext) {
    const { conversation, member, role } = await chat.within(context, String(input.conversation));
    const manager = member.role === "manager" && role !== "guest";
    const shown: FaqEntry[] = [];
    for (const entry of await repository.faqs(context.workspace, conversation.id)) {
      if (!manager && entry.state !== "accepted") continue;
      const root = await repository.message(context.workspace, entry.thread);
      if (!root || root.conversation !== conversation.id || root.removedAt || root.position < member.firstPosition) continue;
      shown.push(faqView(entry));
    }
    return { entries: shown };
  }

  async function changeFaq(input: Input, context: ExecutionContext) {
    const { workspace } = context;
    if (namesAgent(context)) throw new WorkspaceError("forbidden", "Only a manager of the space, in person, decides its frequent questions.");
    const { conversation, member, role } = await chat.within(context, String(input.conversation));
    if (member.role !== "manager" || role === "guest") throw new WorkspaceError("forbidden", "Only the space's managers decide its frequent questions.");
    const action = String(input.action);
    const result = await repository.atomically(workspace, async (store) => {
      const entry = await store.faq(workspace, String(input.faq));
      if (!entry || entry.conversation !== conversation.id) throw new WorkspaceError("not_found", "There is no such frequent question in this space.");
      if (entry.version !== input.version) throw new WorkspaceError("conflict", "The frequent question changed since you read it. Read it again with chat.faq.list.");
      if (action === "remove") {
        await store.removeFaq(workspace, entry.id);
        await events?.publish(context, "chat.faq.changed", { conversation: conversation.id, faq: entry.id, state: "removed" }, { subject: conversation.id });
        return undefined;
      }
      const question = typeof input.question === "string" && input.question.trim() ? input.question.trim() : entry.question;
      const answer = typeof input.answer === "string" && input.answer.trim() ? input.answer.trim() : entry.answer;
      // An answer a manager rewrote is theirs: it no longer goes with the reply it was copied from.
      const { source, ...kept } = entry;
      const next: StoredFaq = { ...kept, ...(source !== undefined && answer === entry.answer ? { source } : {}), state: action === "accept" ? "accepted" : entry.state, question, answer, changedAt: now(), changedBy: context.actor.id, version: entry.version + 1 };
      await store.putFaq(next);
      await events?.publish(context, "chat.faq.changed", { conversation: conversation.id, faq: entry.id, state: next.state }, { subject: conversation.id });
      return next;
    });
    return result ? { entry: faqView(result) } : {};
  }

  /**
   * What was kept of a removed message goes with it, and of a deleted conversation all of it (AGH-214, AGH-215): a
   * thread's resolution and frequent questions with its root, what members said of an answer with the answer.
   */
  async function gone(workspace: string, conversation: string, message?: string) {
    await repository.atomically(workspace, async (store) => {
      for (const faq of await store.forgetAnswerRecords(workspace, conversation, message === undefined ? undefined : [message])) {
        await events?.publish(systemContext(workspace), "chat.faq.changed", { conversation, faq, state: "removed" }, { subject: conversation });
      }
    });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Feedback (AGH-215).

  async function feedback(input: Input, context: ExecutionContext) {
    const { workspace } = context;
    if (namesAgent(context)) throw new WorkspaceError("forbidden", "A member says what they think of an answer in person.");
    const { conversation, member, role } = await chat.within(context, String(input.conversation));
    const shown = await chat.message(context, { conversation: conversation.id, message: String(input.message) });
    if (shown.sender.kind !== "app" || !shown.agentAnswer) throw new WorkspaceError("invalid_input", "Only an answer of the space's agent takes feedback.");
    const verdict = input.verdict as AnswerFeedback["verdict"];
    if (verdict === "corrected" && (member.role !== "manager" || role === "guest")) throw new WorkspaceError("forbidden", "Only the space's managers mark an answer corrected.");
    const before = Boolean(shown.agentAnswer.disputed);
    await repository.atomically(workspace, async (store) => {
      await store.putFeedback({ workspace, conversation: conversation.id, message: shown.id, user: context.actor.id, verdict, at: now() });
    });
    const after = await chat.message(context, { conversation: conversation.id, message: shown.id });
    const disputed = Boolean(after.agentAnswer?.disputed);
    if (disputed !== before) {
      await events?.publish(context, "chat.agent.disputed", { conversation: conversation.id, message: shown.id, disputed }, { subject: conversation.id });
      if (disputed) {
        const managers = await deps.agents.managers(workspace, conversation.id);
        // One notice per answer until a manager marks it corrected: a later dispute after a correction is a new one.
        const corrected = Math.max(0, ...(await repository.feedback(workspace, [shown.id])).filter((entry) => entry.verdict === "corrected").map((entry) => entry.at));
        if (managers.length) await deps.notifications?.notify(systemContext(workspace), {
          recipients: managers, app: "chat", category: "agent", key: `chat-agent-disputed:${shown.id}:${corrected}`, title: { id: "chat.agentDisputed.title" },
          body: { id: "chat.agentDisputed.body" }, link: `/#${conversationRoute(conversation.id, shown.thread ?? shown.id, shown.id)}`, resource: { type: CONVERSATION, id: conversation.id }, actor: context.actor.id,
        }).catch((error) => deps.log?.(error));
      }
    }
    return { message: shown.id, ...after.agentAnswer };
  }

  const base = { module: "chat", version: 1, execution: "inline", openWorld: false } as const;
  const conversationId = { type: "string", minLength: 1, description: "The space's conversation id." } as const;
  const object = (properties: Record<string, unknown>, required: string[]) => ({ type: "object" as const, additionalProperties: false, required, properties });
  const faqSchema = object({ id: { type: "string" }, state: { enum: ["proposed", "accepted"] }, thread: { type: "string" }, question: { type: "string" }, answer: { type: "string" }, by: { type: "string" }, at: { type: "integer" }, version: { type: "integer" } },
    ["id", "state", "thread", "question", "answer", "by", "at", "version"]);
  const definitions = {
    answer: {
      ...base, id: "chat.agent.answer", kind: "command", effect: "write", idempotent: true, channels: ["automation"], requires: { scopes: ["write"] },
      leftOut: {
        http: "Only the run of the agent appointed to a space gives a public answer there. A member asks with chat.agent.ask or mentions the agent; a program reads the answer with chat.message.list.",
        mcp: "Only the run of the agent appointed to a space gives a public answer there. A member asks with chat.agent.ask or mentions the agent; a program reads the answer with chat.message.list.",
        cli: "Only the run of the agent appointed to a space gives a public answer there. A member asks with chat.agent.ask or mentions the agent; a program reads the answer with chat.message.list.",
      },
      acts: [{ act: "post", resource: CONVERSATION, target: "conversation", reaches: ["people"], undo: "chat.message.remove" }, { act: "read", resource: "drive.file", reaches: ["outside"] }, { act: "spend", resource: "models.use" }],
      description: "Answers a member's message in its thread, as the space's appointed agent, from what every member of the space may read: an accepted frequent question, or the space's files, named sources and messages, cited as file cards. Asked to sum a thread up, where the agent makes summaries, it gives the thread's conclusion. Mentioned on a commitment, where the agent tracks to-dos, it proposes a pending to-do. Says it cannot answer there where only something not everyone may read answers it, hands over to the person the managers name for the topic, or says it does not know. Only the appointed agent's own run calls it.",
      input: object({ conversation: conversationId, message: { type: "string", minLength: 1, description: "The member's message to answer." } }, ["conversation", "message"]),
      output: object({ message: { type: "string", description: "The agent's answer in the thread." }, kind: { enum: ["answer", "faq", "memory", "cannot", "handover", "unknown", "earlier", "conclusion", "todo-proposal", "meeting_proposal", "duplicate", "offTopic"] } }, ["message", "kind"]),
    },
    resolve: {
      ...base, id: "chat.thread.resolve", kind: "command", effect: "write", idempotent: true, channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["write"] },
      acts: [{ act: "reply", resource: "chat.thread", target: "thread", reaches: ["people"] }],
      description: "Marks a thread of a conversation as done, as whoever started it or a manager of the space. Where the space's agent answers questions, it proposes the thread as a frequent question to the managers. Resolving again answers the first resolution.",
      input: object({ conversation: conversationId, thread: { type: "string", minLength: 1, description: "The thread's root message." } }, ["conversation", "thread"]),
      output: object({ conversation: { type: "string" }, thread: { type: "string" }, resolved: object({ at: { type: "integer" }, by: { type: "string" } }, ["at", "by"]) }, ["conversation", "thread", "resolved"]),
    },
    faqList: {
      ...base, id: "chat.faq.list", kind: "query", effect: "none", idempotent: true, channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: CONVERSATION, target: "conversation" }],
      description: "Lists a space's frequent questions: the accepted ones for every member, and to its managers also those its agent proposed from resolved threads.",
      input: object({ conversation: conversationId }, ["conversation"]),
      output: object({ entries: { type: "array", items: faqSchema } }, ["entries"]),
    },
    faqUpdate: {
      ...base, id: "chat.faq.update", kind: "command", effect: "write", idempotent: true, channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["write"] },
      acts: [{ act: "manage_access", resource: CONVERSATION, target: "conversation" }],
      description: "Accepts, edits or removes a frequent question of a space, as one of its managers in person. Name the version read; a changed entry is a conflict. The agent answers from accepted entries and cites their thread.",
      input: object({ conversation: conversationId, faq: { type: "string", minLength: 1 }, version: { type: "integer", minimum: 1 }, action: { enum: ["accept", "edit", "remove"] },
        question: { type: "string", maxLength: 1000 }, answer: { type: "string", maxLength: 4000 } }, ["conversation", "faq", "version", "action"]),
      output: object({ entry: faqSchema }, []),
    },
    feedback: {
      ...base, id: "chat.agent.feedback", kind: "command", effect: "write", idempotent: true, channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["write"] },
      acts: [{ act: "read", resource: CONVERSATION, target: "conversation" }],
      description: "Says what you think of an answer of the space's agent: helpful or wrong. A wrong one is shown disputed to everyone and its managers are told, until a manager marks it corrected. One verdict per person; a later one replaces yours.",
      input: object({ conversation: conversationId, message: { type: "string", minLength: 1 }, verdict: { enum: ["helpful", "wrong", "corrected"] } }, ["conversation", "message", "verdict"]),
      output: object({ message: { type: "string" }, disputed: { const: true }, mine: { enum: ["helpful", "wrong", "corrected"] } }, ["message"]),
    },
  } satisfies Record<string, CapabilityDefinition>;
  const capabilities: Capability<Input>[] = [
    { definition: definitions.answer, run: (input, context, signal) => answer(input, context, signal) },
    { definition: definitions.resolve, run: resolve },
    { definition: definitions.faqList, run: listFaqs },
    { definition: definitions.faqUpdate, run: changeFaq },
    { definition: definitions.feedback, run: feedback },
  ];
  return { capabilities, gone };
}

/** What tells the managers of a proposed frequent question and of a disputed answer, without the space's name or its words. */
export const answerMessages = {
  "en-US": {
    "chat.faqProposed.title": "A frequent question is proposed",
    "chat.faqProposed.body": "A space's agent proposes a resolved thread as a frequent question. Accept or remove it in the space's agent settings.",
    "chat.agentDisputed.title": "An agent's answer is disputed",
    "chat.agentDisputed.body": "A member marked an answer of a space's agent as wrong. Correct it in the thread, then mark it corrected.",
    "chat.agentLimit.title": "A space's agent stopped answering for now",
    "chat.agentLimit.body": "It reached the most it may post by itself in the space. Questions waiting were left for people to answer.",
  },
  "zh-CN": {
    "chat.faqProposed.title": "有新的常见问题提议",
    "chat.faqProposed.body": "聊天室的智能体将一个已解决的讨论串提议为常见问题。请在聊天室的智能体设置中接受或移除。",
    "chat.agentDisputed.title": "智能体的回答被标记为有误",
    "chat.agentDisputed.body": "有成员将聊天室智能体的回答标记为错误。请在讨论串中更正后标记为已更正。",
    "chat.agentLimit.title": "聊天室智能体暂时停止主动回答",
    "chat.agentLimit.body": "它已达到在该聊天室主动发消息的上限。尚未回答的问题留给成员解答。",
  },
};
