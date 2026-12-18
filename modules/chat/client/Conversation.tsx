import { chatRoute, DEFAULT_HISTORY_OFF_EXPIRY_HOURS, MESSAGE_CREATED, quoteOf, type ChatMessage, type ChatPerson, type ConversationView, type EphemeralPolicy, type RecalledText } from "@open-workspace/chat-contracts";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { openedPartnerPlace, useFeatureSuite, useSession } from "@open-workspace/client-core/account";
import { getAppShellElement } from "@open-workspace/client-core/frames/shell-store";
import { Button } from "@open-workspace/client-core/ui/Button";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { inCall } from "@open-workspace/client-core/capture/call-presence";
import type { useChatCalls } from "./ChatCalls";
import { appById, turnedOff } from "@open-workspace/client-core/apps";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import {
  hasDecisionEvidencePicker,
  openDecisionEvidencePicker,
  subscribeDecisionEvidencePicker,
} from "@open-workspace/client-core/decision-evidence-menu";
import { useProjectIdentity } from "@open-workspace/client-core/project-identity";
import type { DecisionStanceProposalTarget } from "@open-workspace/client-core/decision-stance-slot";
import { API } from "@open-workspace/core/api";
import { FEATURE_SUITES } from "@open-workspace/core/feature-suites";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { Board, MemberPanel } from "./Board";
import { ChatLoading } from "./ChatLoading";
import { VisibleReceipts } from "./Receipts";
import { liveChannel, useLiveEvents } from "@open-workspace/client-core/live";
import { MentionNotice, mentionMade } from "@open-workspace/client-core/people/MentionNotice";
import { deviceTimeZone, displayFormats } from "@open-workspace/client-core/localization";
import { displayDate, displayDateFormatter, type WorkspaceFile } from "@open-workspace/client-core/model";
import { errorText, Popover } from "@open-workspace/client-core/shell";
import {
  ArrowLeft, ChevronDown, ChevronRight, Clock3, Headphones, Video, Minus, PictureInPicture, FolderOpen, CircleCheck, LayoutGrid, LogOut, Maximize, MessageCircleReply, Minimize, Phone, Pin, Search, Settings, Star, Trash2, Users, X,
} from "@open-workspace/client-core/ui/icons";
import type { EventEnvelope } from "@open-workspace/core/event";
import { Children, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTimelineCards } from "./timeline-cards";
import { mergeTimeline } from "./timeline-cache";
import { ConversationNotifications } from "./ConversationNotifications";
import { chatApi, type Draft, type Page, type VoiceDraft } from "./api";
import { lastReached, linkedPage, threadSummaries, timelineArrivals, type HistoryGap } from "./arrivals";
import { CatchUpOffer } from "./CatchUp";
import { Composer } from "./Composer";
import { dayBreaks, dayIn } from "./days";
import { AddPeopleDialog, ConfirmDialog, ConversationCoverDialog, Dialog, EphemeralTimerDialog, formatEphemeralDuration, MakeSpaceDialog, MembersDialog, SpaceSettingsDialog } from "./Dialogs";
import { conversationHref, searchHref, useHomePane } from "./home-pane";
import { FollowedStar } from "./ThreadNavigation";
import { ConversationAvatar } from "./GroupAvatar";
import { ConversationRules } from "./ForwardRules";
import { ForwardDialog } from "./ForwardDialog";
import { SpaceQuestion } from "./SpaceQuestion";
import { SpaceAgentDialog, SpaceAgentEntry } from "./SpaceAgent";
import { PersonalTaskPanel, SpaceTasksPanel } from "./SpaceTasks";
import { ArrangeMeetingDialog } from "./SpaceMeeting";
import { CreatePollDialog } from "./SpacePolls";
import { CreateSurveyDialog } from "./SpaceSurveys";
import { DirectActions, type DirectAction } from "./DirectActions";
import { nameOf } from "./conversation-name";
import { messageId, type ChatStorage, type Pending } from "./local";
import { AuthorName, Avatar, Card, External, MessageView, removedNoticeText, type DisplayMessage, type MessageActions, type Translation } from "./Message";
import { buildChatMessageEvidenceTarget } from "./evidence-anchor";

const STANCE_PROPOSED_EVENT = ["projects", "stance", "proposed"].join(".");
const STANCE_PROPOSED_EVENTS = [STANCE_PROPOSED_EVENT];

/*
 * An open conversation as Google Chat shows one: its name and people at the top, the main timeline grouped by day, the
 * composer below, and a thread in a panel beside the timeline, which keeps its place (CHAT-020); on a narrow screen
 * the thread covers the timeline and Back returns to the same place (CAT-21). A link may name a thread and a message:
 * it opens there, or says why it cannot (CHAT-013, CHAT-044). What the person reads is marked read for the timeline
 * and for each thread apart (CHAT-030). Messages written offline wait on this device and go once (CAT-04).
 */

function ConversationMenuGroup({ label, children }: { label: string; children: ReactNode }) {
  if (!Children.toArray(children).length) return null;
  return <div className="ch-menu-group" role="group" aria-label={label}>
    {children}
  </div>;
}

export { nameOf };

const retryable = (error: unknown) => !(error instanceof CapabilityRefusal) || ["unavailable", "internal", "rate_limited"].includes(error.code);

function usePending(outbox: ChatStorage["outbox"], conversation: string, user: string, messages: ChatMessage[], thread?: string) {
  const [pending, setPending] = useState<Pending[]>(() => outbox.of(conversation, thread));
  const refresh = useCallback(() => setPending(outbox.of(conversation, thread)), [outbox, conversation, thread]);
  useEffect(refresh, [refresh]);
  const confirmed = useMemo(() => {
    const ids = new Set<string>();
    if (!pending.length) return ids;
    const queued = new Set(pending.map(entry => entry.id));
    for (const message of messages) {
      if (queued.has(message.id) && message.sender.kind === "person" && message.sender.id === user && message.conversation === conversation && message.thread === thread) ids.add(message.id);
    }
    return ids;
  }, [pending, messages, user, conversation, thread]);
  useEffect(() => {
    if (!confirmed.size) return;
    for (const id of confirmed) outbox.remove(id);
    refresh();
  }, [confirmed, outbox, refresh]);
  return { pending: confirmed.size ? pending.filter(entry => !confirmed.has(entry.id)) : pending, refresh };
}

// Only the view includes local sends. Server positions, read marks and the timeline cache stay authoritative.
function withPending(messages: ChatMessage[], pending: Pending[], sender: ChatPerson, onRetry: (entry: Pending) => void, root?: ChatMessage): DisplayMessage[] {
  if (!pending.length) return messages;
  const rows: DisplayMessage[] = [...messages];
  for (const entry of pending) {
    const source = entry.quote && (root?.id === entry.quote ? root : messages.find(message => message.id === entry.quote));
    rows.push({
      id: entry.id, conversation: entry.conversation, thread: entry.thread, sentAt: entry.at, position: 0,
      sender: { ...sender, kind: "person" }, text: entry.text, mentions: entry.mentions ?? [], everyone: entry.everyone ?? false,
      quote: source ? quoteOf(source) : undefined, files: [], reactions: [], meeting: entry.meeting,
      pendingCards: entry.files?.length ? { files: entry.files.length, links: 0 } : undefined, clip: entry.clip,
      delivery: entry.failed ? { retry: () => onRetry(entry) } : "sending",
    });
  }
  return rows;
}

function Timeline({ readingSummary, messages, gap, fillGap, formatTime, conversation, me, people, actions, highlight, unreadFrom, unreadExplicit, meetReady, threadLink, canReedit, onReedit, stanceTargets }: {
  gap?: HistoryGap; fillGap(): void;
  messages: DisplayMessage[]; formatTime(time: number): string; conversation: ConversationView; me: string; people: Map<string, ChatPerson>; actions: MessageActions;
  highlight?: string; unreadFrom?: number; unreadExplicit?: boolean; meetReady: boolean; threadLink?(message: ChatMessage): string;
  readingSummary?: (active: boolean) => void;
  canReedit(message: ChatMessage): boolean; onReedit(message: ChatMessage): void;
  stanceTargets: ReadonlyMap<string, DecisionStanceProposalTarget>;
}) {
  const t = useT();
  const locale = useLocale();
  // The reader's own days, in the zone their settings resolved; the order is the server's for everyone (G7).
  const breaks = dayBreaks(messages, displayFormats()?.day ?? dayIn(deviceTimeZone()));
  const shown: React.ReactNode[] = [];
  let previous: ChatMessage | undefined;
  let marked = false;
  for (const message of messages) {
    if (!message.delivery && gap && previous && previous.position < gap.before && message.position >= gap.before) {
      shown.push(<Button key="gap" size="sm" className="ch-older" onClick={fillGap}>{t("chat.loadNewer")}</Button>);
      previous = undefined;
    }
    const today = breaks.get(message.id);
    if (today) {
      shown.push(<div key={`day-${today}-${message.id}`} className="ch-day" role="separator"><span>{displayDate(message.sentAt, locale, { weekday: "long", month: "long", day: "numeric" })}</span></div>);
      previous = undefined;
    }
    if (!message.delivery && !marked && unreadFrom !== undefined && message.position > unreadFrom && (unreadExplicit || message.sender.kind === "app" || message.sender.id !== me) && !message.notice) {
      marked = true;
      shown.push(<div key="unread" className="ch-unread-line" role="separator"><span>{t("chat.unread")}</span></div>);
      // A space whose agent makes summaries offers each reader a private catch-up here (AGH-240).
      if (conversation.kind === "space" && conversation.agent?.summaries && !conversation.encrypted) shown.push(<CatchUpOffer key="catch-up" conversation={conversation} readingSummary={readingSummary}/>);
    }
    const compact = Boolean(previous?.sender.kind === "person" && message.sender.kind === "person" && !previous.notice && !message.notice && previous.sender.id === message.sender.id && message.sentAt - previous.sentAt < 5 * 60_000 && !message.removed);
    const replies = message.replies;
    shown.push(<MessageView key={message.id} message={message} time={formatTime(message.sentAt)} conversation={conversation} me={me} people={people} actions={actions}
      compact={compact} highlighted={message.id === highlight} meetReady={meetReady} takeBack={conversation.takeBack} canReedit={canReedit(message)} onReedit={onReedit}
      stanceTarget={stanceTargets.get(message.id)}>
      {replies && replies.replies > 0 && threadLink && <a className={`ch-thread-summary ${replies.unread ? "unread" : ""}`} href={threadLink(message)}>
        <span className="ch-repliers">{replies.repliers.map((person) => <Avatar key={person.id} person={person} size={20}/>)}</span>
        <span className="ch-replies">{t("chat.replies", { count: replies.replies })}</span>
        {replies.unread > 0 && <span className="ch-badge" aria-label={t("chat.unreadReplies", { count: replies.unread })}>{t("chat.unreadCount", { count: replies.unread })}</span>}
        {replies.mentions > 0 && <span className="ch-badge mention" aria-label={t("chat.mentioned")}>@</span>}
        {replies.lastAt && <span className="ch-last">{formatTime(replies.lastAt)}</span>}
        {replies.following && <span className="ch-following"><Star size={14} filled/>{t("chat.following")}</span>}
      </a>}
    </MessageView>);
    previous = message;
  }
  return <>{shown}</>;
}

/** Translation where a translator serves Chat (CAT-46): by hand always, and automatically when the reader turned it on. */
export interface TranslationOffer { automatic: boolean }

/**
 * The translations of the messages a reader sees, asked for together as they are drawn: one request for up to a page
 * of messages, each version of a message once (CHAT-016). A refusal is said once, by `refused`.
 */
function shownTranslations(conversation: string, locale: string, refused: (reason: string) => void) {
  const asked = new Map<string, Promise<Translation | undefined>>();
  let waiting: { key: string; id: string; resolve(found: Translation | undefined): void; reject(failure: unknown): void }[] = [];
  let timer: number | undefined;
  async function flush() {
    timer = undefined;
    const batch = waiting.splice(0, 50);
    if (waiting.length) timer = window.setTimeout(() => void flush(), 0);
    try {
      const answer = await chatApi.translateShown(conversation, [...new Set(batch.map((entry) => entry.id))], locale);
      const byId = new Map(answer.messages.map((entry) => [entry.message, entry]));
      for (const entry of batch) {
        const found = byId.get(entry.id);
        entry.resolve(found?.state === "translated" ? { text: found.text, from: found.from, mentions: found.mentions } : undefined);
      }
    } catch (failure) {
      refused(errorText(failure));
      for (const entry of batch) { asked.delete(entry.key); entry.reject(failure); }
    }
  }
  return (message: ChatMessage) => {
    const key = JSON.stringify([message.id, message.edited, message.text]);
    let found = asked.get(key);
    if (!found) {
      found = new Promise((resolve, reject) => { waiting = [...waiting, { key, id: message.id, resolve, reject }]; });
      asked.set(key, found);
      timer ??= window.setTimeout(() => void flush(), 30);
    }
    return found;
  };
}

/** In-memory recalled text held on the author's client only for the re-edit window (CHAT-113, CHAT-114). */
interface RecalledDraft extends RecalledText {
  thread: string | null;
  expiresAt: number;
}

export type ComposerTool = "tasks" | "poll" | "survey";

export function Conversation({ onDirectAction, calls, narrow, popup, onPopup, requestedTool, onExpandTool, storage, initialView, id, thread, message, ask, me, catalog, translation, ephemeralPolicy, onStartEphemeral, quickReactions, onQuickReactionUsed, onQuickReactionUnavailable, hasMailbox, hasTasks, onLeft, onChanged, onBrowseThreads }: {
  calls: ReturnType<typeof useChatCalls>;
  popup?: { minimize(): void; close(): void }; onPopup?(): void;
  requestedTool?: ComposerTool; onExpandTool(tool: ComposerTool): void;
  narrow: boolean; initialView?: ConversationView;
  storage: ChatStorage; id: string; thread?: string; message?: string; ask?: string; me: string; catalog: WorkspaceFile[]; translation?: TranslationOffer;
  ephemeralPolicy?: EphemeralPolicy; onStartEphemeral?(person: ChatPerson): void;
  quickReactions?: readonly string[]; onQuickReactionUsed?(emoji: string): void; onQuickReactionUnavailable?(emoji: string): void; hasMailbox?: boolean; hasTasks?: boolean;
  onDirectAction(view: ConversationView, action: DirectAction): void;
  onLeft(): void; onChanged(): void; onBrowseThreads(conversation: string): void;
}) {
  const t = useT();
  const locale = useLocale();
  const inHome = useHomePane();
  const [view, setView] = useState<ConversationView | undefined>(thread || message ? undefined : initialView);
  const [unavailable, setUnavailable] = useState("");
  const [banner, setBanner] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [older, setOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const olderRequest = useRef<AbortController>(undefined);
  const historyVersion = useRef(0);
  const [mainGap, setMainGap] = useState<HistoryGap>();
  const [replyGap, setReplyGap] = useState<HistoryGap>();
  const [loading, setLoading] = useState(true);
  const [savingShortcut, setSavingShortcut] = useState(false);
  const [editing, setEditing] = useState<ChatMessage>();
  const [threadEditing, setThreadEditing] = useState<ChatMessage>();
  const [quotePick, setQuotePick] = useState<{ message: ChatMessage; thread?: string }>();
  const [recalledDrafts, setRecalledDrafts] = useState<Record<string, RecalledDraft>>({});
  const [reeditPick, setReeditPick] = useState<{ key: number; thread: string | null; draft: RecalledText }>();
  const reeditSeq = useRef(0);
  const [bridgeWarning, setBridgeWarning] = useState("");
  const [forwarding, setForwarding] = useState<ChatMessage>();
  const evidencePickerReady = useSyncExternalStore(
    subscribeDecisionEvidencePicker,
    hasDecisionEvidencePicker,
  );
  const projectIdentity = useProjectIdentity({ type: ["chat", "conversation"].join("."), id });
  const projectsCoreEnabled = useFeatureSuite(FEATURE_SUITES.projectsCore) && projectIdentity.loaded && !!projectIdentity.snapshot;
  // An open workspace policy alone does not put decision actions on every message.
  const canMarkDecision = projectsCoreEnabled && (projectIdentity.hasActiveDeciderIdentity
    || (projectIdentity.initiationPolicyMode === "scoped" && projectIdentity.canInitiateGoal));
  // Existing proposals are visible to authorized readers even when they collect no project materials.
  const projectsGovernanceEnabled = useFeatureSuite(FEATURE_SUITES.projectsGovernance) && projectsCoreEnabled;
  const [stanceTargets, setStanceTargets] = useState<Map<string, DecisionStanceProposalTarget>>(() => new Map());
  const loadStanceProposals = useCallback(async () => {
    if (!projectsGovernanceEnabled) {
      setStanceTargets(new Map());
      return;
    }
    try {
      const res = await fetch(
        `${API}/projects/stance-proposals?sourceKind=chat_message&sourcePrefix=${encodeURIComponent(`${id}:`)}`,
        { credentials: "include", cache: "no-store" },
      );
      if (!res.ok) return;
      const body = (await res.json()) as {
        proposals?: Array<{
          id: string;
          decisionId: string;
          optionId: string;
          optionVersion: number;
          sourceId: string;
          anchor: PinnedAnchor;
        }>;
      };
      const next = new Map<string, DecisionStanceProposalTarget>();
      for (const prop of body.proposals ?? []) {
        const msgId = prop.sourceId.startsWith(`${id}:`) ? prop.sourceId.slice(id.length + 1) : prop.anchor.resource.id;
        if (!msgId || next.has(msgId)) continue;
        next.set(msgId, {
          decisionId: prop.decisionId,
          optionId: prop.optionId,
          optionVersion: prop.optionVersion,
          proposalEvidenceId: prop.id,
          anchor: prop.anchor,
          sourceKind: "chat",
        });
      }
      setStanceTargets(next);
    } catch {
      // Decisions module may be unavailable; ordinary messages show nothing new.
    }
  }, [id, projectsGovernanceEnabled]);
  useEffect(() => {
    setStanceTargets(new Map());
    void loadStanceProposals();
  }, [loadStanceProposals]);
  useLiveEvents(
    STANCE_PROPOSED_EVENTS,
    useCallback(
      (event: EventEnvelope) => {
        if (event.type === STANCE_PROPOSED_EVENT) {
          void loadStanceProposals();
        }
      },
      [loadStanceProposals],
    ),
  );
  const meetingPicker = useRef<(() => void) | null>(null);
  const appPicker = useRef<(() => void) | null>(null);
  const taskMention = useRef<((person: ChatPerson, title: string) => void) | null>(null);
  const [addingTask, setAddingTask] = useState(false);
  const [dialog, setDialog] = useState<"apps" | "members" | "add" | "settings" | "cover" | "forwardRules" | "leave" | "delete" | "clear" | "space" | "agent" | "arrangeMeeting" | "privacy" | "ephemeralTimers" | "endEphemeral">();
  type Panel = ComposerTool | "threads" | "files" | "pins" | "members";
  const [panel, setPanel] = useState<Panel>();
  const [wide, setWide] = useState(false);
  const preview = inHome && !narrow;
  const compact = preview || !!popup;
  const side = compact ? undefined : panel;
  function setSide(next?: Panel, addTask = false) {
    if (!next) setWide(false);
    setAddingTask(addTask);
    setPanel(next);
  }
  function startTool(tool: ComposerTool) {
    setSide(tool, tool === "tasks");
  }
  useLayoutEffect(() => { if (requestedTool) startTool(requestedTool); }, [requestedTool]);
  // A thread temporarily occupies the panel slot. Returning to the space restores its previous tool.
  useEffect(() => { if (compact) setSide(undefined); }, [compact]);
  const [offline, setOffline] = useState(() => typeof navigator !== "undefined" && !navigator.onLine);
  const askRoute = (address?: string) => { location.hash = conversationHref({ conversation: id, thread, message, ask: address }, inHome); };
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const toastTimer = useRef<number | undefined>(undefined);
  const showToast = useCallback((text: string) => {
    setToast(text);
    if (toastTimer.current !== undefined) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => { setToast(""); toastTimer.current = undefined; }, 3500);
  }, []);
  useEffect(() => () => { if (toastTimer.current !== undefined) window.clearTimeout(toastTimer.current); }, []);
  const [unreadFromState, setUnreadFromState] = useState<number>();
  const [unreadExplicit, setUnreadExplicit] = useState(false);
  const [calling, setCalling] = useState(false);
  const [translationRefused, setTranslationRefused] = useState("");
  const automatic = useMemo(() => translation?.automatic ? shownTranslations(id, locale, setTranslationRefused) : undefined, [id, locale, translation?.automatic]);
  const { open: openCall, ready: meetReady } = calls;
  async function startCall(huddle = false) {
    if (inCall()) {
      showToast(t("chat.call.alreadyInCall"));
      return;
    }
    setCalling(true);
    try { await calls.start(id, huddle); }
    catch (failure) { setError(errorText(failure)); }
    finally { setCalling(false); }
  }
  const [openThread, setOpenThread] = useState<string>();
  // A tool or thread covers the timeline in Home even though its rows still have layout boxes.
  const mainCovered = openThread ? compact || narrow : !!side && (wide || narrow);
  const [replyTarget, setReplyTarget] = useState<string>();
  const [root, setRoot] = useState<ChatMessage>();
  const [replies, setReplies] = useState<ChatMessage[]>([]);
  const scroller = useRef<HTMLDivElement>(null);
  const timelineContent = useRef<HTMLDivElement>(null);
  const threadScroller = useRef<HTMLDivElement>(null);
  const readFrom = useRef<number>(undefined);
  const { outbox } = storage;
  const [voiceMode, setVoiceMode] = useState(storage.voiceMode.get);
  function chooseVoiceMode(mode: typeof voiceMode) {
    storage.voiceMode.set(mode);
    setVoiceMode(mode);
  }
  const main = usePending(outbox, id, me, messages);
  const threadPending = usePending(outbox, id, me, replies, openThread);
  const who = useSession();
  const connections = appById("connections");

  const people = useMemo(() => {
    const map = new Map<string, ChatPerson>();
    for (const person of view?.people ?? []) map.set(person.id, person);
    for (const each of [...messages, ...replies, ...(root ? [root] : [])]) if (each.sender.kind === "person" && !map.has(each.sender.id)) map.set(each.sender.id, each.sender);
    return map;
  }, [view, messages, replies, root]);

  const refuse = (failure: unknown) => {
    if (failure instanceof CapabilityRefusal && (failure.code === "not_found" || failure.code === "forbidden")) setUnavailable(failure.message);
    else setError(errorText(failure));
  };
  const refreshView = useCallback(() => chatApi.conversation(id, { omitPreview: true }).then(setView, refuse), [id]);
  async function saveShortcut(key: "pinned" | "starred", selected: boolean) {
    setSavingShortcut(true);
    try {
      await chatApi.preference({ conversation: id, [key]: selected });
      setView(current => current && { ...current, [key]: selected });
      onChanged();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSavingShortcut(false);
    }
  }

  type Arrivals = ReturnType<typeof timelineArrivals<ChatMessage>>;
  const mainArrivals = useRef<Arrivals>(undefined);
  const threadArrivals = useRef<Arrivals>(undefined);
  const summaries = useRef<ReturnType<typeof threadSummaries>>(undefined);
  const loadedRoots = useRef(new Set<string>());
  const pageInvalidations = useRef(new Set<Set<string>>());
  const openingChanges = useRef<Set<string>>(undefined);
  const displayAcked = useRef(new Set<string>());
  const displayInFlight = useRef(false);
  const activeThread = useRef(openThread);
  activeThread.current = openThread;
  const covered = useRef(mainCovered);
  covered.current = mainCovered;

  async function mainPage(input: Parameters<typeof chatApi.messages>[0], signal?: AbortSignal, previous?: Page) {
    // A reply can arrive after the server read a page but before React has displayed its root.
    const changed = new Set<string>();
    pageInvalidations.current.add(changed);
    try {
      const response = await chatApi.messages(input, signal);
      const page = mergeTimeline(id, previous, response) ?? await chatApi.messages({ ...input, windowToken: undefined }, signal);
      for (const entry of page.messages) {
        loadedRoots.current.add(entry.id);
        if (changed.has(entry.id)) summaries.current?.changed(entry.id);
      }
      return page;
    } finally {
      pageInvalidations.current.delete(changed);
    }
  }

  function arrivals(which?: string, advanced?: (cursor: number) => void) {
    return timelineArrivals<ChatMessage>({
      advanced,
      list: (after) => which ? chatApi.messages({ conversation: id, thread: which, after, limit: 100 })
        : mainPage({ conversation: id, after, limit: 100 }),
      append: (newMessages) => {
        // Live deltas and catch-up batches can reach the timeline without a page read.
        if (!which) for (const entry of newMessages) loadedRoots.current.add(entry.id);
        const element = (which ? threadScroller : scroller).current;
        const stay = element && element.scrollHeight - element.scrollTop - element.clientHeight < 120;
        (which ? setReplies : setMessages)((current) => merge(current, newMessages));
        if (stay) requestAnimationFrame(() => { if (element.isConnected) element.scrollTop = element.scrollHeight; });
      },
      mark: (last) => chatApi.read(id, which, last),
      canRead: () => document.visibilityState === "visible" && document.hasFocus() && activeThread.current === which && (which !== undefined || !covered.current),
      retry: retryable,
      failed: refuse,
    });
  }

  // Opening the conversation, or a link into it.
  useEffect(() => {
    let live = true;
    const controller = new AbortController();
    const { signal } = controller;
    let cursor: number | undefined;
    let release: (() => void) | undefined;
    let channel: Awaited<ReturnType<typeof liveChannel>> | undefined;
    function focus() {
      if (!channel || !live || cursor === undefined || document.hidden || !document.hasFocus()) {
        release?.();
        release = undefined;
        return;
      }
      release = channel.focus({ type: MESSAGE_CREATED, subject: id, after: cursor });
    }
    const stream = arrivals(undefined, position => { cursor = position; focus(); });
    window.addEventListener("focus", focus);
    window.addEventListener("blur", focus);
    document.addEventListener("visibilitychange", focus);
    mainArrivals.current = stream;
    const roots = threadSummaries((root) => refreshMessage(root, null));
    summaries.current = roots;
    loadedRoots.current.clear();
    const changes = new Set<string>();
    openingChanges.current = changes;
    setLoading(true);
    setUnavailable("");
    setBanner("");
    setMessages([]);
    setEditing(undefined);
    setQuotePick(undefined);
    setRecalledDrafts({});
    setReeditPick(undefined);
    setBridgeWarning("");
    displayAcked.current.clear();
    displayInFlight.current = false;
    readFrom.current = undefined;
    setUnreadFromState(undefined);
    setUnreadExplicit(false);
    void (async () => {
      try {
        const linked = Boolean(thread || message);
        const cached = linked ? undefined : storage.timelines.lookup(id);
        // A known change can be reconciled alongside the header, without waiting for a failed revision check.
        const latest = async () => {
          const previous = await cached?.pending;
          return mainPage({ conversation: id, limit: 50, deferCards: true, windowToken: previous?.windowToken ?? "" }, signal, previous);
        };
        const [found, first] = await Promise.all([
          chatApi.conversation(id, { checkTimeline: cached?.checkTimeline, omitPreview: true }, signal),
          linked || cached?.checkTimeline ? undefined : latest(),
        ]);
        if (!live) return;
        setView(found);
        if (found.kind === "space") void openedPartnerPlace({ type: "chat.conversation", id });
        readFrom.current = found.readPosition;
        setUnreadFromState(found.readPosition);
        setUnreadExplicit(Boolean(found.markedUnread));
        let target = message;
        let threadToOpen = thread;
        if (thread || message) {
          const where = await chatApi.locate({ conversation: id, ...(thread ? { thread } : {}), ...(message ? { message } : {}) });
          if (!live) return;
          if (where.conversation !== "ok") { setUnavailable(where.reason ?? t("chat.unavailable")); return; }
          // A removed message opens its thread; a removed thread, the conversation, with the reason (CHAT-044).
          if (where.thread === "missing" || (where.thread === "removed" && where.message !== "ok")) { threadToOpen = undefined; target = undefined; }
          if (where.message === "removed" || where.message === "missing") target = undefined;
          if (where.reason) setBanner(where.reason);
        }
        setOpenThread(threadToOpen);
        setReplyTarget(threadToOpen && target !== threadToOpen ? target : undefined);
        let restored = first ? undefined : await cached?.restore(found);
        if (!live) return;
        const readPage = () => linked
          ? linkedPage(around => mainPage({ conversation: id, around, limit: 50 }, signal), threadToOpen ?? target)
          : latest();
        let page: Page & { gap?: HistoryGap } = restored ?? first ?? await readPage();
        // The list may finish before the header. An edit or recall in between cannot be
        // applied to the still-empty timeline. Reconcile affected rows before showing or caching it.
        while (live && changes.size && page.messages.some(row => changes.has(row.id) ||
          (row.quote?.state === "available" && changes.has(row.quote.message)))) {
          changes.clear();
          restored = undefined;
          page = await readPage();
        }
        if (!live) return;
        if (restored) {
          for (const entry of restored.messages) loadedRoots.current.add(entry.id);
        } else if (!linked) storage.timelines.keep(found, page);
        setMessages(page.messages);
        setMainGap(page.gap);
        setOlder(page.older);
        stream.start(page.messages, found.readPosition);
        if (found.kind !== "ephemeral" && !found.encrypted) {
          void liveChannel().then(current => { if (live) { channel = current; focus(); } }).catch(() => {});
        }
      } catch (failure) {
        if (live) {
          storage.timelines.forget(id);
          setView(undefined);
          refuse(failure);
        }
      } finally {
        if (live) {
          openingChanges.current = undefined;
          setLoading(false);
        }
      }
    })();
    return () => {
      live = false;
      controller.abort();
      olderRequest.current?.abort();
      release?.();
      window.removeEventListener("focus", focus);
      window.removeEventListener("blur", focus);
      document.removeEventListener("visibilitychange", focus);
      stream.stop();
      roots.stop();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  // A link to another thread or message of the same conversation.
  useEffect(() => {
    if (loading) return;
    const version = historyVersion.current;
    let live = true;
    void (async () => {
      if (!thread && !message) { setOpenThread(undefined); return; }
      const where = await chatApi.locate({ conversation: id, ...(thread ? { thread } : {}), ...(message ? { message } : {}) }).catch(() => undefined);
      if (!where || !live || version !== historyVersion.current) return;
      if (where.conversation !== "ok") { setUnavailable(where.reason ?? t("chat.unavailable")); return; }
      setBanner(where.reason ?? "");
      const nextThread = where.thread === "ok" || (where.thread === "removed" && where.message === "ok") ? thread : undefined;
      const mainTarget = !thread && where.message === "ok" ? message : nextThread;
      if (mainTarget && !messages.some(entry => entry.id === mainTarget)) {
        const page = await linkedPage(around => mainPage({ conversation: id, around, limit: 50 }), mainTarget).catch(failure => { if (live) setError(errorText(failure)); });
        if (!live || !page || version !== historyVersion.current) return;
        firstScroll.current = true;
        setMessages(page.messages);
        setMainGap(page.gap);
        setOlder(page.older);
        mainArrivals.current?.changed();
      }
      setReplyTarget(nextThread && message !== nextThread && where.message === "ok" ? message : undefined);
      setOpenThread(nextThread);
    })();
    return () => { live = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, thread, message]);

  // The thread beside the timeline.
  useEffect(() => {
    const version = ++historyVersion.current;
    setRoot(undefined);
    setReplies([]);
    setThreadEditing(undefined);
    setQuotePick(current => current?.thread ? undefined : current);
    threadArrivals.current = undefined;
    if (!openThread) return;
    let live = true;
    const stream = arrivals(openThread);
    threadArrivals.current = stream;
    void linkedPage(around => chatApi.messages({ conversation: id, thread: openThread, around, limit: 200 }), replyTarget).then((page) => {
      if (!live || version !== historyVersion.current) return;
      setRoot(page.root);
      setReplyGap(page.gap);
      setReplies(page.messages);
      firstThreadScroll.current = true;
      stream.start(page.messages);
    }, (failure) => { if (live) refuse(failure); });
    return () => { live = false; stream.stop(); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, openThread, replyTarget]);

  // Where the reader is looking: the message a link names, or the newest.
  const firstScroll = useRef(true);
  const pinnedBottom = useRef(true);
  const lastTop = useRef(0);
  const restorePosition = useRef<() => void>(undefined);
  // Measure at response time so scrolling while a request is in flight remains possible.
  const preservePosition = useCallback(() => {
    const element = scroller.current;
    if (!element || restorePosition.current) return;
    if (element.scrollHeight - element.scrollTop - element.clientHeight <= 1 && element.scrollTop > 0) {
      restorePosition.current = () => { element.scrollTop = element.scrollHeight; };
      return;
    }
    const top = element.getBoundingClientRect().top;
    const row = Array.from(timelineContent.current?.children ?? []).find(child => child.id.startsWith("message-") && child.getBoundingClientRect().bottom > top);
    if (!row) return;
    const offset = row.getBoundingClientRect().top - top;
    restorePosition.current = () => {
      if (element.contains(row)) element.scrollTop += row.getBoundingClientRect().top - element.getBoundingClientRect().top - offset;
    };
  }, []);
  const cards = useTimelineCards(id, scroller, messages, setMessages, preservePosition);
  useLayoutEffect(() => { if (openThread || message) firstScroll.current = true; }, [id, message, openThread]);
  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => {
      if (!pinnedBottom.current || !element.isConnected || element.scrollTop < lastTop.current) return;
      element.scrollTop = element.scrollHeight;
      lastTop.current = element.scrollTop;
    }) : undefined;
    observer?.observe(element);
    // A preview or font can change the height of the rows without resizing the scrollport.
    if (timelineContent.current) observer?.observe(timelineContent.current);
    return () => observer?.disconnect();
  }, [id, loading, unavailable]);
  useLayoutEffect(() => {
    const element = scroller.current;
    restorePosition.current?.();
    restorePosition.current = undefined;
    if (element) lastTop.current = element.scrollTop;
    if (!element || !messages.length || !firstScroll.current) return;
    firstScroll.current = false;
    const anchor = openThread ?? message;
    const target = anchor ? document.getElementById(`message-${anchor}`) : undefined;
    if (!target) {
      pinnedBottom.current = true;
      element.scrollTop = element.scrollHeight;
      lastTop.current = element.scrollTop;
      return;
    }
    pinnedBottom.current = false;
    // Opening the reply link under a visible message must preserve the reader's place (CAT-21).
    const box = element.getBoundingClientRect();
    const row = target.getBoundingClientRect();
    if (row.bottom <= box.top || row.top >= box.bottom || !openThread) target.scrollIntoView({ block: "center" });
    lastTop.current = element.scrollTop;
  }, [messages, message, openThread]);
  const firstThreadScroll = useRef(true);
  useEffect(() => {
    const element = threadScroller.current;
    if (!element || !openThread || !replies.length || replies[0].thread !== openThread || !firstThreadScroll.current) return;
    firstThreadScroll.current = false;
    const target = replyTarget ? document.getElementById(`reply-${replyTarget}`) : undefined;
    if (target) target.scrollIntoView({ block: "center" });
    else element.scrollTop = element.scrollHeight;
  }, [replies, openThread, replyTarget]);

  const merge = (list: ChatMessage[], updated: ChatMessage[]) => {
    const byId = new Map(list.map((entry) => [entry.id, entry]));
    for (const entry of updated) byId.set(entry.id, entry);
    return [...byId.values()].sort((left, right) => left.position - right.position);
  };
  // Keep a bounded, explicitly pageable gap between a linked message and the latest page.
  async function fillGap(which?: string) {
    const version = historyVersion.current;
    const gap = which ? replyGap : mainGap;
    if (!gap) return;
    const input = { conversation: id, after: gap.after, limit: 50 };
    const page = await (which ? chatApi.messages({ ...input, thread: which }) : mainPage(input)).catch(refuse);
    if (!page || version !== historyVersion.current || (which && which !== activeThread.current)) return;
    const last = page.messages.at(-1);
    const next = page.newer && last && last.position < gap.before ? { ...gap, after: last.position } : undefined;
    (which ? setReplyGap : setMainGap)(current => current === gap ? next : current);
    (which ? setReplies : setMessages)(current => merge(current, page.messages.filter(row => row.position < gap.before)));
  }
  async function loadOlder() {
    const first = messages[0]?.position;
    if (!older || first === undefined || olderRequest.current || loadingOlder) return;
    const version = historyVersion.current;
    const controller = new AbortController();
    olderRequest.current = controller;
    setLoadingOlder(true);
    try {
      const page = await mainPage({ conversation: id, before: first, limit: 50, deferCards: true }, controller.signal);
      if (controller.signal.aborted || version !== historyVersion.current) return;
      preservePosition();
      setMessages(current => merge(current, page.messages));
      setOlder(page.older);
    } catch (failure) {
      if (!controller.signal.aborted && version === historyVersion.current) refuse(failure);
    } finally {
      olderRequest.current = undefined;
      if (!controller.signal.aborted) setLoadingOlder(false);
    }
  }
  function applyMessage(fresh: ChatMessage, insert = false) {
    if (fresh.conversation !== id) return;
    if (fresh.thread) {
      if (fresh.thread === activeThread.current) setReplies((current) => merge(current, [fresh]));
    } else {
      if (insert) loadedRoots.current.add(fresh.id);
      setMessages((current) => insert || current.some((entry) => entry.id === fresh.id) ? merge(current, [fresh]) : current);
      if (fresh.id === activeThread.current) setRoot(fresh);
    }
  }
  async function refreshMessage(messageId: string, inThread: string | null) {
    if (openingChanges.current) {
      openingChanges.current.add(messageId);
      // A deep link can already be showing the thread and its root beside the pending timeline.
      if (!activeThread.current) return;
    }
    const fresh = await chatApi.message(id, messageId).catch(() => undefined);
    if (!fresh) {
      if (view?.kind === "ephemeral") setMessages((current) => current.filter((entry) => entry.id !== messageId));
      return;
    }
    if ((fresh.thread ?? null) !== inThread) return;
    applyMessage(fresh);
    const updateQuote = (items: ChatMessage[]) => items.map(item =>
      item.quote?.state === "available" && item.quote.message === fresh.id ? { ...item, quote: quoteOf(fresh) } : item);
    setMessages(updateQuote);
    setReplies(updateQuote);
    setRoot(current => current && updateQuote([current])[0]);
  }
  function updateSummary(rootId: string) {
    for (const changed of pageInvalidations.current) changed.add(rootId);
    if (rootId === activeThread.current || loadedRoots.current.has(rootId)) summaries.current?.changed(rootId);
  }

  // Single next-deadline client timer: drops expired history-off and ephemeral messages live and on visibility/reconnect (CHAT-157, CHAT-160, CHAT-162).
  useEffect(() => {
    const all = [...messages, ...replies, ...(root ? [root] : [])];
    const deadlines = all
      .filter((entry) => !entry.notice && typeof entry.expiresAt === "number")
      .map((entry) => entry.expiresAt as number);
    if (!deadlines.length) return;
    const pruneExpired = () => {
      const cutoff = Date.now();
      setMessages((current) => current.some((entry) => !entry.notice && entry.expiresAt !== undefined && entry.expiresAt <= cutoff)
        ? current.filter((entry) => entry.notice || entry.expiresAt === undefined || entry.expiresAt > cutoff) : current);
      setReplies((current) => current.some((entry) => !entry.notice && entry.expiresAt !== undefined && entry.expiresAt <= cutoff)
        ? current.filter((entry) => entry.notice || entry.expiresAt === undefined || entry.expiresAt > cutoff) : current);
      setRoot((current) => current && !current.notice && current.expiresAt !== undefined && current.expiresAt <= cutoff ? undefined : current);
    };
    const nowMs = Date.now();
    const earliest = Math.min(...deadlines);
    if (earliest <= nowMs) { pruneExpired(); return; }
    const delay = Math.min(Math.max(0, earliest - nowMs) + 25, 2_147_483_000);
    const timer = window.setTimeout(pruneExpired, delay);
    const onVisible = () => { if (document.visibilityState === "visible") pruneExpired(); };
    window.addEventListener("online", pruneExpired);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("online", pruneExpired);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [messages, replies, root]);

  // Clear expired client-only recalled drafts right when their re-edit window ends (CHAT-113).
  useEffect(() => {
    const entries = Object.entries(recalledDrafts);
    if (!entries.length) return;
    const now = Date.now();
    if (entries.some(([, entry]) => entry.expiresAt <= now)) {
      setRecalledDrafts((current) => {
        const next: Record<string, RecalledDraft> = {};
        for (const [key, value] of Object.entries(current)) {
          if (value.expiresAt > now) next[key] = value;
        }
        return next;
      });
      return;
    }
    const earliest = Math.min(...entries.map(([, entry]) => entry.expiresAt));
    const timer = window.setTimeout(() => {
      const cutoff = Date.now();
      setRecalledDrafts((current) => {
        const next: Record<string, RecalledDraft> = {};
        for (const [key, value] of Object.entries(current)) {
          if (value.expiresAt > cutoff) next[key] = value;
        }
        return next;
      });
    }, Math.max(0, earliest - now) + 50);
    return () => window.clearTimeout(timer);
  }, [recalledDrafts]);

  // What others do arrives over the live channel (K2), for this conversation and the reader's own inbox.
  useLiveEvents(["chat.*"], (event: EventEnvelope, detail) => {
    // The types are named without the module's prefix, which the page's message ids share.
    const kind = event.type.slice(event.module.length + 1);
    if (kind === "policy.changed") { void refreshView(); return; }
    const data = event.data as { conversation?: string; message?: string; thread?: string | null; member?: boolean; by?: string; expiresAt?: number; clearedBeforePosition?: number };
    if (data.conversation !== id) return;
    switch (kind) {
      case "conversation.cleared": {
        historyVersion.current++;
        setMainGap(undefined);
        setReplyGap(undefined);
        const floor = data.clearedBeforePosition ?? 0;
        setMessages((current) => current.filter((entry) => entry.position > floor));
        setReplies((current) => current.filter((entry) => entry.position > floor));
        setRoot((current) => (current && current.position > floor ? current : undefined));
        setOlder(false);
        setEditing((current) => (current && current.position > floor ? current : undefined));
        setThreadEditing((current) => (current && current.position > floor ? current : undefined));
        void refreshView();
        onChanged();
        break;
      }
      case "message.created":
        if (!data.thread) {
          const delta = detail as { after: number; message: ChatMessage; catchUp?: { after: number; messages: ChatMessage[] } } | undefined;
          if (!delta || delta.message?.id !== data.message || delta.message.conversation !== id ||
              delta.catchUp?.messages.some(item => item.conversation !== id || item.thread) ||
              !mainArrivals.current?.accept(delta.after, delta.message, delta.catchUp)) mainArrivals.current?.changed();
        } else {
          updateSummary(data.thread);
          if (data.thread === openThread) threadArrivals.current?.changed();
        }
        break;
      case "ephemeral.displayed":
        if (data.message && typeof data.expiresAt === "number") {
          const expiresAt = data.expiresAt;
          const triggeredAt = Date.now();
          setMessages((current) => current.map((entry) =>
            entry.id === data.message ? { ...entry, expiresAt, readTriggeredAt: entry.readTriggeredAt ?? triggeredAt } : entry));
        }
        break;
      case "ephemeral.timer.changed":
        void refreshView();
        mainArrivals.current?.changed();
        break;
      case "ephemeral.ended":
        setMessages([]);
        void refreshView();
        onChanged();
        break;
      case "meeting.voted":
      case "meeting.scheduled":
      case "meeting.minutes.posted":
      case "poll.opened":
      case "poll.voted":
      case "poll.closed":
      case "survey.opened":
      case "survey.answered":
      case "survey.closed":
      case "standup.compiled":
        if (data.message) void refreshMessage(data.message, data.thread ?? null);
        if (data.thread && data.thread === openThread) threadArrivals.current?.changed();
        else mainArrivals.current?.changed();
        break;
      case "standup.configured":
      case "standup.started":
        break;
      case "message.removed":
        if (data.message && data.by === "expiry") {
          openingChanges.current?.add(data.message);
          setMessages((current) => current.filter((entry) => entry.id !== data.message));
          break;
        }
        if (data.message) void refreshMessage(data.message, data.thread ?? null);
        if (data.thread) updateSummary(data.thread);
        break;
      case "message.edited": case "message.transcribed": case "reaction.changed": case "call.changed":
        if (data.message) void refreshMessage(data.message, data.thread ?? null);
        if (data.thread) updateSummary(data.thread);
        break;
      case "read.changed":
        // The navigation list owns unread counts. A receipt does not change the open header.
        if (data.thread) updateSummary(data.thread);
        break;
      case "preference.changed":
        if (data.thread) updateSummary(data.thread);
        void refreshView();
        break;
      case "forwardrule.changed": case "forwardrule.progressed": break;
      case "notification.created":
        // The inbox and launcher handle this. The timeline already receives message.created.
        break;
      case "membership.changed":
        if (data.member === false) {
          mainArrivals.current?.stop();
          threadArrivals.current?.stop();
          summaries.current?.stop();
          setUnavailable(t("chat.noLongerMember"));
        }
        break;
      default:
        void refreshView();
    }
  }, reason => {
    // The room is already covered by Chat's subscription. Mounting a new panel is not a reconnect.
    if (reason === "subscribed") return;
    const cutoff = Date.now();
    setMessages((current) => {
      const next = current.filter((entry) => entry.notice || entry.expiresAt === undefined || entry.expiresAt > cutoff);
      return next.length === current.length ? current : next;
    });
    setReplies((current) => {
      const next = current.filter((entry) => entry.notice || entry.expiresAt === undefined || entry.expiresAt > cutoff);
      return next.length === current.length ? current : next;
    });
    setRoot((current) => current && !current.notice && current.expiresAt !== undefined && current.expiresAt <= cutoff ? undefined : current);
    void refreshView();
    mainArrivals.current?.changed();
    threadArrivals.current?.changed();
  });

  useEffect(() => {
    if (loading || unavailable || (mainCovered && !openThread)) return;
    const element = openThread ? threadScroller.current : scroller.current;
    if (!element) return;
    const markVisible = () => {
      const prefix = openThread ? "reply-" : "message-";
      const entries = openThread ? replies : messages;
      const reached = lastReached(entries, element.getBoundingClientRect(), (entry) => {
        const row = document.getElementById(prefix + entry.id);
        return row && element.contains(row) ? row.getBoundingClientRect() : undefined;
      });
      if (reached && reached.conversation === id && reached.thread === openThread) {
        (openThread ? threadArrivals : mainArrivals).current?.rendered(reached);
      }
    };
    markVisible();
    element.addEventListener("scroll", markVisible, { passive: true });
    window.addEventListener("focus", markVisible);
    document.addEventListener("visibilitychange", markVisible);
    return () => {
      element.removeEventListener("scroll", markVisible);
      window.removeEventListener("focus", markVisible);
      document.removeEventListener("visibilitychange", markVisible);
    };
  }, [id, loading, unavailable, openThread, mainCovered, messages, replies]);

  // Batched first-display confirmation for visible incoming ephemeral messages in a focused timeline (CHAT-159).
  useEffect(() => {
    if (view?.kind !== "ephemeral" || view.ephemeral?.endedAt !== undefined || loading || unavailable) return;
    const element = scroller.current;
    if (!element) return;
    let live = true;
    const confirmDisplayed = () => {
      if (!live || displayInFlight.current) return;
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      const box = element.getBoundingClientRect();
      if (box.height <= 0 || box.width <= 0) return;
      const now = Date.now();
      const ids: string[] = [];
      for (const entry of messages) {
        if (entry.notice || entry.removed) continue;
        if (entry.sender.kind !== "person" || entry.sender.id === me) continue;
        if (entry.readTriggeredAt !== undefined) continue;
        if (entry.expiresAt !== undefined && entry.expiresAt <= now) continue;
        if (displayAcked.current.has(entry.id)) continue;
        const row = document.getElementById(`message-${entry.id}`);
        if (!row || !element.contains(row)) continue;
        const rect = row.getBoundingClientRect();
        if (rect.height > 0 && rect.bottom > box.top && rect.top < box.bottom) ids.push(entry.id);
      }
      if (!ids.length) return;
      for (const messageId of ids) displayAcked.current.add(messageId);
      displayInFlight.current = true;
      void chatApi.displayEphemeral(id, ids).then((result) => {
        if (!live || !result.updated.length) return;
        const byId = new Map(result.updated.map((entry) => [entry.id, entry]));
        setMessages((current) => current.map((entry) => {
          const patch = byId.get(entry.id);
          return patch ? { ...entry, expiresAt: patch.expiresAt, readTriggeredAt: patch.readTriggeredAt } : entry;
        }));
      }, () => {
        for (const messageId of ids) displayAcked.current.delete(messageId);
      }).finally(() => {
        displayInFlight.current = false;
      });
    };
    const frame = requestAnimationFrame(confirmDisplayed);
    element.addEventListener("scroll", confirmDisplayed, { passive: true });
    window.addEventListener("focus", confirmDisplayed);
    document.addEventListener("visibilitychange", confirmDisplayed);
    return () => {
      live = false;
      cancelAnimationFrame(frame);
      element.removeEventListener("scroll", confirmDisplayed);
      window.removeEventListener("focus", confirmDisplayed);
      document.removeEventListener("visibilitychange", confirmDisplayed);
    };
  }, [id, view?.kind, view?.ephemeral?.endedAt, loading, unavailable, messages, me]);

  /** Sends now, or keeps it on this device for when the connection returns (CHAT-010, CAT-04). */
  async function send(draft: Draft, which?: string, entry?: Pending) {
    if (view?.kind === "ephemeral") {
      // Ephemeral messages never write offline outbox entries to local storage (CHAT-161).
      const sent = await chatApi.send(id, { text: draft.text, id: messageId() }, storage.workspace, storage.user);
      applyMessage(sent, true);
      requestAnimationFrame(() => { const element = scroller.current; if (element) element.scrollTop = element.scrollHeight; });
      return;
    }
    const pending: Pending = entry ?? { ...draft, id: messageId(), conversation: id, at: Date.now(), ...(which ? { thread: which } : {}) };
    outbox.put({ ...pending, failed: false });
    (which ? threadPending : main).refresh();
    requestAnimationFrame(() => {
      const element = which ? threadScroller.current : scroller.current;
      if (element && (!which || which === activeThread.current)) element.scrollTop = element.scrollHeight;
    });
    try {
      const { id: _id, conversation: _conversation, at: _at, failed: _failed, ...rest } = pending;
      // Create a room for the queued message, leaving the composer free for the next draft.
      if (rest.meeting && !rest.meeting.link) {
        const { meeting: { link, code } } = await chatApi.createMeeting(pending.id);
        rest.meeting = { ...rest.meeting, link, code };
        outbox.put({ ...pending, meeting: rest.meeting, failed: false });
      }
      const sent = await chatApi.send(id, { ...rest, id: pending.id }, storage.workspace, storage.user);
      outbox.remove(pending.id);
      applyMessage(sent, true);
      // Whoever it names is told after the organization's delay: the platform's notice offers Undo until then (MN1).
      if (rest.mentions?.length || rest.everyone) mentionMade();
    } catch (failure) {
      if (retryable(failure) || (failure instanceof CapabilityRefusal && failure.code === "precondition_failed")) outbox.failed(pending.id);
      else { outbox.remove(pending.id); throw failure; }
    } finally {
      main.refresh();
      threadPending.refresh();
    }
  }
  /**
   * Sends a recording as a voice message (VOI-033). It is not kept for later as a typed message is: megabytes do not
   * fit the device's storage for unsent messages, so a failure leaves it in the recorder, to be sent again.
   */
  async function sendVoice(clip: VoiceDraft, which?: string) {
    const sent = await chatApi.sendVoice(id, { ...clip, id: messageId(), ...(which ? { thread: which } : {}) });
    applyMessage(sent, true);
    if (!which) requestAnimationFrame(() => { const element = scroller.current; if (element) element.scrollTop = element.scrollHeight; });
  }
  // What waited while offline goes once the connection is back (CHAT-010, CAT-04, CHT-BP-011).
  useEffect(() => {
    const onOffline = () => setOffline(true);
    const resend = () => {
      setOffline(false);
      for (const entry of outbox.all().filter((each) => each.conversation === id)) void send(entry, entry.thread, entry).catch(() => {});
    };
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", resend);
    if (navigator.onLine) resend();
    else setOffline(true);
    return () => {
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", resend);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const directPeer = view?.kind === "direct" ? (view.people.find((person) => person.id !== me) ?? view.people[0]) : undefined;
  const peerDeparted = Boolean(view?.kind === "direct" && (view.peerDeparted || view.peerState === "departed" || view.peerState === "erased" || directPeer?.state === "departed" || directPeer?.state === "erased"));
  const peerErased = Boolean(view?.kind === "direct" && (view.peerState === "erased" || directPeer?.state === "erased"));
  const threadLink = (root: ChatMessage) => conversationHref({ conversation: id, thread: root.id }, inHome);
  const actions = (inThread: boolean): MessageActions => {
    if (view?.kind === "ephemeral") {
      return {
        react: (entry, emoji, on) => void chatApi.react(id, entry.id, emoji, on).then((fresh) => {
          applyMessage(fresh);
        }, (failure) => setError(errorText(failure))),
        remove: (entry) => void chatApi.removeMessage(id, entry.id).then(() => {
          return refreshMessage(entry.id, null);
        }, (failure) => setError(errorText(failure))),
        cancelTask: async () => {},
      };
    }
    return {
    openCall,
    // An end-to-end encrypted conversation is never sent to a translator.
    ...(translation && !view?.encrypted ? {
      translate: async (entry: ChatMessage) => {
        const found = await chatApi.translate(id, entry.id, locale);
        return { text: found.text, from: found.from, mentions: found.mentions ?? [] };
      },
      ...(automatic ? { automatic } : {}),
    } : {}),
    quickReactions,
    onQuickReactionUnavailable,
    react: (entry, emoji, on) => {
      void chatApi.react(id, entry.id, emoji, on).then((fresh) => {
        if (on) onQuickReactionUsed?.(emoji);
        applyMessage(fresh);
      }, (failure) => setError(errorText(failure)));
    },
    ...(inThread || peerDeparted ? {} : { reply: (entry: ChatMessage) => { location.hash = threadLink(entry); } }),
    ...(view?.may.post.allowed && { quote: (entry: ChatMessage) => {
      if (inThread) setThreadEditing(undefined); else setEditing(undefined);
      const targetThread = inThread ? openThread : undefined;
      const existing = storage.drafts.get(id, targetThread);
      storage.drafts.set(id, targetThread, { ...(existing ?? { text: "", picked: [] }), quote: entry.id });
      setQuotePick({ message: entry, ...(inThread && { thread: openThread }) });
    } }),
    ...(view?.may.post.allowed ? { edit: (entry: ChatMessage) => inThread ? setThreadEditing(entry) : setEditing(entry) } : {}),
    remove: (entry) => void chatApi.removeMessage(id, entry.id).then((result) => {
      if (editing?.id === entry.id) setEditing(undefined);
      if (threadEditing?.id === entry.id) setThreadEditing(undefined);
      const takeBack = view?.takeBack;
      if (result.mode === "recall" && result.recalledText && takeBack?.reedit) {
        const expiresAt = Date.now() + takeBack.reeditMinutes * 60_000;
        setRecalledDrafts((current) => ({
          ...current,
          [entry.id]: { ...result.recalledText!, thread: entry.thread ?? null, expiresAt },
        }));
      }
      if (result.bridgeWarnings?.length) {
        setBridgeWarning(result.bridgeWarnings.map((warning) => warning.message).join(" "));
      }
      return refreshMessage(entry.id, entry.thread ?? null);
    }, (failure) => setError(errorText(failure))),
    cancelTask: async (entry, task) => {
      await chatApi.cancelTask(task);
      await refreshMessage(entry.id, entry.thread ?? null);
    },
    forward: setForwarding,
    markUnread: (entry) => {
      const stream = (entry.thread ? threadArrivals : mainArrivals).current;
      const write = async () => {
        const res = await chatApi.markUnread(id, entry.id, entry.thread);
        if (!entry.thread) {
          readFrom.current = res.position;
          setUnreadFromState(res.position);
          setUnreadExplicit(true);
        }
        onChanged();
        showToast(t("chat.markedAsUnread"));
      };
      void (stream ? stream.markUnread(write) : write()).catch(failure => setError(errorText(failure)));
    },
    toggleStar: (entry) => {
      const next = !entry.starred;
      const updateStar = (list: ChatMessage[]) => list.map((item) => item.id === entry.id ? { ...item, ...(next ? { starred: true } : { starred: undefined }) } : item);
      setMessages(updateStar);
      setReplies(updateStar);
      if (root?.id === entry.id) setRoot((current) => current ? { ...current, ...(next ? { starred: true } : { starred: undefined }) } : current);
      void (next ? chatApi.starMessage(id, entry.id) : chatApi.unstarMessage(id, entry.id)).then(() => {
        showToast(t(next ? "chat.message.starred" : "chat.message.unstarred"));
      }, (failure) => {
        const revert = (list: ChatMessage[]) => list.map((item) => item.id === entry.id ? { ...item, ...(entry.starred ? { starred: true } : { starred: undefined }) } : item);
        setMessages(revert);
        setReplies(revert);
        setError(errorText(failure));
      });
    },
    pin: (entry) => void chatApi.pin(id, entry.id).then(() => {
      if (compact || openThread) setBanner(t("chat.board.saved"));
      else setSide("pins");
    }, (failure) => setError(errorText(failure))),
    ...(hasMailbox ? {
      toInbox: (entry: ChatMessage) => void chatApi.toInbox(id, entry.id).then(() => {
        showToast(t("chat.forwardedToInbox"));
      }, (failure) => setError(errorText(failure))),
    } : {}),
    ...(hasTasks ? {
      toTask: (entry: ChatMessage) => void chatApi.toTask(id, entry.id).then(() => {
        showToast(t("chat.addedToTasks"));
      }, (failure) => setError(errorText(failure))),
    } : {}),
    ...(canMarkDecision
      ? {
          makeDecision: (entry: ChatMessage) => {
            const params = new URLSearchParams();
            params.set("new", "1");
            params.set("sourceKind", "chat_thread");
            params.set("conversationId", id);
            params.set("messageId", entry.id);
            if (entry.thread) params.set("threadId", entry.thread);
            const snippet = (entry.text ?? "").trim().replace(/\s+/g, " ");
            params.set("title", snippet ? snippet.slice(0, 140) : name);
            if (snippet) params.set("question", snippet.slice(0, 240));
            const participantIds = [...new Set([
              ...(view?.people.map((person) => person.id) ?? []),
              ...(entry.sender.kind === "person" ? [entry.sender.id] : []),
            ])].filter(Boolean);
            if (participantIds.length) params.set("participants", participantIds.join(","));
            location.hash = `#/projects?${params.toString()}`;
          },
        }
      : {}),
    ...(evidencePickerReady && projectsCoreEnabled && projectIdentity.hasActiveCollectorIdentity
      ? {
          useAsEvidence: (entry: ChatMessage) => {
            openDecisionEvidencePicker(
              buildChatMessageEvidenceTarget({
                workspace: storage.workspace,
                conversationId: id,
                conversationName: name,
                message: entry,
              }),
            );
          },
        }
      : {}),
    copyLink: (entry) => {
      const url = `${location.origin}${location.pathname}#${chatRoute({ conversation: id, ...(entry.thread ? { thread: entry.thread } : {}), message: entry.id })}`;
      void Promise.resolve(navigator.clipboard?.writeText(url)).catch(() => {}).finally(() => showToast(t("chat.linkCopied")));
    },
    };
  };
  const canReedit = (entry: ChatMessage) => Boolean(recalledDrafts[entry.id] && recalledDrafts[entry.id].expiresAt > Date.now());
  function handleReedit(entry: ChatMessage) {
    const recalled = recalledDrafts[entry.id];
    if (!recalled || recalled.expiresAt <= Date.now()) return;
    const draft: RecalledText = { text: recalled.text, mentions: recalled.mentions, everyone: recalled.everyone };
    const key = ++reeditSeq.current;
    if (recalled.thread) {
      setThreadEditing(undefined);
      if (openThread !== recalled.thread) setOpenThread(recalled.thread);
      setReeditPick({ key, thread: recalled.thread, draft });
    } else {
      setEditing(undefined);
      setReeditPick({ key, thread: null, draft });
    }
  }
  async function edit(entry: ChatMessage, draft: Draft) {
    const fresh = await chatApi.edit(id, entry.id, draft.text, draft.mentions ?? [], Boolean(draft.everyone), draft.links, draft.linkPreview);
    applyMessage(fresh);
    // An edit that takes a name out cancels what was held for it: the notice asks the server again.
    mentionMade();
    if (!entry.thread) setEditing(undefined);
    else if (entry.thread === activeThread.current) setThreadEditing(undefined);
  }

  if (unavailable) {
    return <section className="ch-panel ch-unavailable" aria-label={t("chat.conversation")}>
      <h1>{t("chat.cannotOpen")}</h1><p role="alert">{unavailable}</p><a href="#/chat">{t("chat.backHome")}</a>
    </section>;
  }
  if (!view) return <section className="ch-panel" aria-label={t("chat.conversation")}>
    {loading ? <ChatLoading/> : <p className="ch-empty" role="alert">{error}</p>}
  </section>;
  const formatTime = displayDateFormatter(locale, { hour: "numeric", minute: "2-digit" });
  const sender = people.get(me) ?? { id: me, name: t("chat.you") };
  const retry = (entry: Pending) => void send(entry, entry.thread, entry).catch(() => {});
  const name = nameOf(view, me, t);
  const memberList = view.people;
  const huddle = initialView ? initialView.huddle : view.huddle;
  const directUnavailable = !view.may.post.allowed && view.may.post.why === "directUnavailable";
  const unavailableBanner = <div className="ch-readonly-banner" role="status">
    {view.blockedByMe ? <>{t("chat.dm.blocked", { name })} <Button onClick={() => onDirectAction(view, "unblock")}>{t("chat.dm.unblock")}</Button></>
      : t("chat.why.directUnavailable")}
  </div>;
  const canSendLink = view.may.post.allowed && (openThread ? !!root && !threadEditing : !editing && !mainCovered);
  const refused = (permission: { allowed: boolean; why?: string }) => permission.allowed ? undefined : t(`chat.why.${(permission as { why: string }).why}`);

  const starLabel = t(view.starred ? "chat.unstar" : "chat.star");
  const pinLabel = t(view.pinned ? "chat.unpinConversation" : "chat.pinConversation");
  const canUseTasks = hasTasks && view.kind === "space" && !view.encrypted;
  const canCreate = view.kind !== "ephemeral" && view.may.post.allowed && !view.encrypted;
  const canCreateTask = canCreate && hasTasks && !view.people.some(person => person.id === me && person.external);
  const canCreateActivity = canCreate && (view.kind === "group" || view.kind === "space");
  const createInPanel = compact || openThread ? onExpandTool : startTool;
  const createTask = canCreateTask ? () => createInPanel("tasks") : undefined;
  function togglePanel(kind: Panel) {
    if (openThread) location.hash = conversationHref({ conversation: id }, inHome);
    setSide(side === kind && !openThread ? undefined : kind);
  }
  function panelButton(kind: Panel, label: string, icon: ReactNode, caption = label) {
    const active = side === kind && !openThread;
    return <button type="button" className="ch-icon-button ch-tool" data-panel={kind} aria-pressed={active} title={label} aria-label={label}
      onClick={() => togglePanel(kind)}>
      {icon}{active && <span className="ch-tool-label">{caption}</span>}
    </button>;
  }
  const manage = <nav className="ch-manage-nav" aria-label={t("chat.menu.manage")}>
    <h2>{t("chat.menu.manage")}</h2>
    {(view.kind === "space" || view.kind === "group") && <button type="button" aria-current={dialog === "cover" ? "page" : undefined}
      disabled={!view.may.changeAvatar?.allowed} title={view.may.changeAvatar && refused(view.may.changeAvatar)} onClick={() => setDialog("cover")}>
      <Users size={18}/>{t("chat.cover.change")}
    </button>}
    {view.kind === "space" && <>
      <button type="button" aria-current={dialog === "settings" ? "page" : undefined} onClick={() => setDialog("settings")}>
        <Settings size={18}/>{t("chat.spaceSettings")}
      </button>
      <button type="button" aria-current={dialog === "agent" ? "page" : undefined}
        disabled={!view.agent && !view.may.appointAgent.allowed && view.may.appointAgent.why !== "managers" && view.may.appointAgent.why !== "guest"}
        title={view.agent ? undefined : refused(view.may.appointAgent)} onClick={() => setDialog("agent")}>
        <AgentEntryMark size={18}/>{t(view.agent ? "chat.spaceAgent.about" : "chat.spaceAgent.title")}
      </button>
    </>}
    <button type="button" aria-current={dialog === "apps" ? "page" : undefined} disabled={!view.may.enableApps.allowed} title={refused(view.may.enableApps)} onClick={() => setDialog("apps")}>
      <LayoutGrid size={18}/>{t("chat.appsAndIntegrations")}
    </button>
    <button type="button" aria-current={dialog === "privacy" ? "page" : undefined} onClick={() => setDialog("privacy")}>
      <Clock3 size={18}/>{t("chat.menu.history")}
    </button>
  </nav>;
  const previewControls = preview && <>
    <a className="ch-icon-button ch-expand" href={conversationHref({ conversation: id, thread, message, ask })} aria-label={t("chat.expandConversation")} title={t("chat.expandConversation")}><Maximize size={20}/></a>
    <a className="ch-icon-button ch-close" href="#/chat" aria-label={t("chat.closeConversation")} title={t("chat.closeConversation")}><X size={20}/></a>
  </>;
  const mainLink = conversationHref({ conversation: id }, inHome);
  const threadOnly = preview || narrow;
  const canCall = !popup && view.kind !== "ephemeral" && (view.may.call.allowed || view.may.call.why === "callsOff") && meetReady;
  const callMenu = (standalone: boolean) => <Popover className="ch-call-menu" label={t("chat.call.options")} icon={standalone ? <Phone size={20}/> : <ChevronDown size={16}/>}>
    <Button disabled={calling || !!huddle || !view.may.call.allowed} title={refused(view.may.call)} onClick={() => void startCall()}>
      <Phone size={20}/>{view.kind === "direct" ? t("chat.call.person", { name }) : t("chat.call.start")}
    </Button>
    <Button disabled={!canSendLink} title={refused(view.may.post)} onClick={() => meetingPicker.current?.()}><Video size={20}/>{t("chat.call.sendLink")}</Button>
    <Button disabled={calling || !view.may.call.allowed} title={refused(view.may.call)} onClick={() => huddle ? openCall(huddle) : void startCall(true)}>
      <Headphones size={20}/>{t(huddle ? "chat.huddle.join" : "chat.huddle.start")}
    </Button>
  </Popover>;
  return <VisibleReceipts conversation={view}><section data-wide={wide && !!side && !openThread} className={`ch-panel ch-conversation ${openThread && !compact ? "with-thread" : ""}`} aria-label={name}>
    {!(threadOnly && openThread) && <header className="ch-conversation-head" data-kind={view.kind}>
      {!popup && <a className="ch-icon-button ch-back" href="#/chat" aria-label={t("chat.backHome")} title={t("chat.backHome")}><ArrowLeft size={20}/></a>}
      <span className="ch-conversation-avatar">
        {view.kind === "space" || view.kind === "group"
          ? (!compact && view.may.changeAvatar?.allowed
            ? <button type="button" className="ch-avatar-trigger" aria-label={t("chat.cover.change")} title={t("chat.cover.change")} onClick={() => setDialog("cover")}><ConversationAvatar conversation={view} size={32}/></button>
            : <ConversationAvatar conversation={view} size={32}/>)
          : <Avatar person={view.people.find((person) => person.id !== me) ?? view.people[0]} size={32}/>}
      </span>
      <div className="ch-conversation-title">
        <div className="ch-name-row">
          <h1 aria-label={name}>{preview ? name : (
            <Popover className="ch-menu ch-conversation-menu" align="start" label={t("chat.moreOptions")} title={name} icon={<><span>{name}</span><ChevronDown size={16}/></>}>
              <ConversationNotifications conversation={view} onSaved={changes => {
                setView(current => current?.id === id ? { ...current, ...changes } : current);
                onChanged();
              }}/>
              <div className="ch-menu-group">
                <button type="button" title={starLabel} aria-pressed={!!view.starred} disabled={savingShortcut} onClick={event => { event.stopPropagation(); void saveShortcut("starred", !view.starred); }}>
                  <Star size={18} filled={view.starred}/>{starLabel}
                </button>
                {view.kind !== "self" && <button type="button" aria-label={pinLabel} title={pinLabel} aria-pressed={!!view.pinned} disabled={savingShortcut} onClick={event => { event.stopPropagation(); void saveShortcut("pinned", !view.pinned); }}>
                  <Pin size={18} filled={view.pinned}/>{view.pinned ? pinLabel : t("chat.pin")}
                </button>}
              </div>
              <ConversationMenuGroup label={t("chat.menu.tools")}>
                {view.kind === "space" && view.agent?.meetings && !view.encrypted && view.may.post.allowed &&
                  <button type="button" onClick={() => setDialog("arrangeMeeting")}>{t("chat.meeting.arrange")}</button>}
                {view.kind !== "ephemeral" && view.mentionableOrganizationAgents?.map(agent => <button type="button" key={agent.id} onClick={() => askRoute(agent.id)}><span aria-hidden><Avatar person={{ ...agent, kind: "app", organizationAgent: true, owner: { kind: "organization" } }} size={20}/></span>{t(view.settings.agentMessageAnswers ? "chat.spaceQuestion.withMessages" : "chat.spaceQuestion", { name: agent.name })}</button>)}
                {view.kind === "direct" && !peerDeparted && !directUnavailable && ephemeralPolicy?.enabled && onStartEphemeral && (() => {
                  const other = view.people.find((person) => person.id !== me);
                  return other ? <button type="button" onClick={() => onStartEphemeral(other)}>{t("chat.ephemeral.start")}</button> : null;
                })()}
              </ConversationMenuGroup>
              <ConversationMenuGroup label={t("chat.menu.manage")}>
                {view.kind !== "ephemeral" && <button type="button" aria-haspopup="dialog" onClick={() => setDialog(view.kind === "space" ? "settings" : "privacy")}>
                  <Settings size={18}/>{t("chat.menu.manage")}
                </button>}
                {view.kind === "group" && view.may.manageRoles.allowed && <button type="button" onClick={() => setDialog("space")}>{t("chat.makeSpace")}</button>}
              </ConversationMenuGroup>
              <ConversationMenuGroup label={t("chat.menu.exit")}>
                {view.kind === "direct" && <DirectActions view={view} onAction={onDirectAction}/>}
                {view.kind === "space" && <button type="button" disabled={!view.may.deleteSpace.allowed} title={refused(view.may.deleteSpace)} onClick={() => setDialog("delete")}><Trash2 size={18}/>{t("chat.deleteSpace")}</button>}
                {view.may.leave.allowed && <button type="button" onClick={() => setDialog("leave")}><LogOut size={18}/>{t(view.kind === "group" ? "chat.leaveGroup" : "chat.leave")}</button>}
              </ConversationMenuGroup>
            </Popover>
          )}</h1>
          {compact && view.external && <External/>}
          {compact && view.kind === "ephemeral" && <span className="ch-chip ch-ephemeral-badge"><Clock3 size={14}/>{t(view.ephemeral?.endedAt !== undefined ? "chat.ephemeral.endedBadge" : "chat.ephemeral.badge")}</span>}
          {onPopup && <IconButton className="ch-popout" icon={PictureInPicture} label={t("chat.popup.open")} onClick={onPopup}/>}
        </div>
        {!compact && <span>{view.kind === "space" ? t("chat.memberCount", { count: view.memberCount }) : view.kind === "group" ? t("chat.groupOf", { count: view.memberCount })
          : view.kind === "self" ? t("chat.self.subtitle") : ""}
          {peerDeparted && <span className="ch-chip ch-former-badge" data-testid="chat-peer-departed-badge">{t(peerErased ? "chat.deletedUser" : "chat.formerMember")}</span>}
          {view.external && <External/>}
          {view.kind === "ephemeral" && <span className={`ch-chip ch-ephemeral-badge ${view.ephemeral?.endedAt !== undefined ? "ended" : ""}`}>
            <Clock3 size={14}/>{t(view.ephemeral?.endedAt !== undefined ? "chat.ephemeral.endedBadge" : "chat.ephemeral.badge")}
          </span>}
          {view.kind !== "self" && view.kind !== "ephemeral" && <span className={`ch-chip ch-history-state ${view.historyEnabled ? "on" : "off"}`}>
            {t(view.historyEnabled ? "chat.history.isOn" : "chat.history.isOff")}
          </span>}
          {/* The space's agent, its mark, whose it is and its mode, beside the member count (AGH-203). */}
          {view.agent && <SpaceAgentEntry agent={view.agent} onOpen={() => setDialog("agent")}/>}
          {view.kind === "space" && <ConversationRules key={view.id} room={view} open={dialog === "forwardRules"} onOpen={() => setDialog("forwardRules")} onClose={() => setDialog(undefined)}/>}
        </span>}
      </div>
      <div className="ch-conversation-tools">
        {!compact && <>
        {view.kind === "ephemeral" && view.ephemeral?.endedAt === undefined && view.ephemeral?.initiator === me && ephemeralPolicy?.enabled && (
          <button type="button" className="text-button ch-head-ephemeral" data-testid="chat-ephemeral-timers" onClick={() => setDialog("ephemeralTimers")}>
            {t("chat.ephemeral.timersAction")}
          </button>
        )}
        {view.kind === "ephemeral" && view.ephemeral?.endedAt === undefined && (
          <button type="button" className="text-button ch-head-ephemeral ch-ephemeral-end" data-testid="chat-ephemeral-end" onClick={() => setDialog("endEphemeral")}>
            {t("chat.ephemeral.endAction")}
          </button>
        )}
        </>}
        {canCall && <div className="ch-call-actions">
          {huddle && view.may.call.allowed
            ? <IconButton className="ch-icon-button ch-join-huddle" icon={Headphones} label={t("chat.huddle.join")} onClick={() => openCall(huddle)}/>
            : <button type="button" className="ch-icon-button" aria-label={t("chat.call.start")}
                aria-description={refused(view.may.call)} title={refused(view.may.call) ?? t("chat.call.start")} disabled={calling || !view.may.call.allowed} onClick={() => void startCall()}><Phone size={20}/></button>}
          {callMenu(false)}
        </div>}
        {inHome && view.kind !== "ephemeral" && <a className="ch-icon-button" href={searchHref(new URLSearchParams({ conversation: id }), inHome)} aria-label={t("chat.searchConversation")} title={t("chat.searchConversation")}><Search size={20}/></a>}
        {!compact && <>
        {view.kind !== "ephemeral" && <>
          {panelButton("members", t("chat.viewMembers"), <><Users size={20}/><small>{t("chat.panel.count", { count: view.memberCount })}</small></>, t("chat.people"))}
          {panelButton("files", t("chat.sharedFiles"), <FolderOpen size={20} filled={side === "files"}/>)}
          {canUseTasks && panelButton("tasks", t("chat.tasks.title"), <CircleCheck size={20}/>)}
          {panelButton("threads", t("chat.thread.viewAll"), <MessageCircleReply size={20} filled={side === "threads"}/>, t("chat.threads"))}
          {view.kind !== "self" && panelButton("pins", t("chat.board"), <Pin size={20} filled={side === "pins"}/>)}
        </>}
        {!narrow && side && !openThread && <IconButton icon={wide ? Minimize : Maximize} aria-expanded={wide} label={t(wide ? "chat.panel.restore" : "chat.panel.expand")} onClick={() => setWide(!wide)}/>}
        </>}
        {popup && <>
          <IconButton icon={Minus} label={t("chat.popup.hide")} onClick={popup.minimize}/>
          <a className="ch-icon-button" href={conversationHref({ conversation: id })} aria-label={t("chat.expandConversation")} title={t("chat.expandConversation")} onClick={popup.close}><Maximize size={18}/></a>
          <IconButton icon={X} label={t("chat.closeConversation")} onClick={popup.close}/>
        </>}
        {previewControls}
      </div>
    </header>}
    <div className="ch-conversation-body">
      {!popup && calls.placement}
      <div className="ch-main" inert={mainCovered}>
        {view.kind === "ephemeral" && view.ephemeral && (
          <div className="ch-banner ch-ephemeral-banner" data-testid="chat-ephemeral-banner" role="status">
            <Clock3 size={18}/>
            <div className="ch-ephemeral-banner-text">
              {view.ephemeral.endedAt !== undefined ? (
                <p>{t("chat.ephemeral.endedBanner")}</p>
              ) : (
                <>
                  <p><strong>{t("chat.ephemeral.bannerTimers", {
                    read: formatEphemeralDuration(view.ephemeral.readSeconds, t),
                    unread: formatEphemeralDuration(view.ephemeral.unreadSeconds, t),
                  })}</strong> {t("chat.ephemeral.bannerEndRights")}</p>
                  <p className="ch-ephemeral-limits">{t("chat.ephemeral.bannerLimits")}</p>
                </>
              )}
            </div>
          </div>
        )}
        {offline && <p className="ch-banner ch-offline-banner" role="status">
          {t(main.pending.length + threadPending.pending.length > 0 ? "chat.offline.queued" : "chat.offline.banner", { count: main.pending.length + threadPending.pending.length })}
        </p>}
        {view.external && <p className="ch-external-banner"><External/> {t("chat.externalConversation")}</p>}
        {view.kind !== "self" && view.kind !== "ephemeral" && !view.historyEnabled && <p className="ch-banner ch-history-banner" role="status">
          {t("chat.history.offBanner", { hours: view.historyOffExpiryHours ?? DEFAULT_HISTORY_OFF_EXPIRY_HOURS })}
        </p>}
        {translationRefused && <p className="ch-banner" role="status">{t("chat.translationRefused", { reason: translationRefused })}<button type="button" aria-label={t("chat.dismiss")} onClick={() => setTranslationRefused("")}><X size={16}/></button></p>}
        {banner && <p className="ch-banner" role="status">{banner}<button type="button" aria-label={t("chat.dismiss")} onClick={() => setBanner("")}><X size={16}/></button></p>}
        {bridgeWarning && <p className="ch-banner ch-bridge-warning" role="status">{bridgeWarning}<button type="button" aria-label={t("chat.bridgeWarning.dismiss")} onClick={() => setBridgeWarning("")}><X size={16}/></button></p>}
        {error && <p className="ch-error" role="alert">{error}<button type="button" aria-label={t("chat.dismiss")} onClick={() => setError("")}><X size={16}/></button></p>}
        {cards.failure && <p className="ch-error" role="alert">{cards.failure}<button type="button" onClick={cards.retry}>{t("chat.retry")}</button></p>}
        <div ref={scroller} className="ch-timeline" role="log" aria-live="polite" aria-label={t("chat.messages")}
          onScroll={({ currentTarget: element }) => {
            const upward = element.scrollTop < lastTop.current;
            // Chrome can advance the scroll anchor before ResizeObserver sees a taller preview.
            // Only an upward move should release a reader following the newest message.
            if (upward || !pinnedBottom.current) {
              pinnedBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight <= 1;
            }
            lastTop.current = element.scrollTop;
            if (upward && element.scrollTop < 120) void loadOlder();
          }}>
          {loading && <ChatLoading/>}
          {older && <Button size="sm" className="ch-older" disabled={loadingOlder} onClick={() => void loadOlder()}>{t(loadingOlder ? "chat.loading" : "chat.loadOlder")}</Button>}
          {!loading && !messages.length && !main.pending.length && <p className="ch-empty">{view.kind === "self" ? t("chat.self.empty") : t("chat.noMessagesYet")}</p>}
          <div ref={timelineContent}>
            <Timeline readingSummary={mainArrivals.current?.readingSummary} messages={withPending(messages, main.pending, sender, retry)} gap={mainGap} fillGap={() => void fillGap()} formatTime={formatTime} conversation={view} me={me} people={people} actions={actions(false)} highlight={openThread ?? message}
              unreadFrom={unreadFromState ?? readFrom.current} unreadExplicit={unreadExplicit} meetReady={meetReady} threadLink={threadLink} canReedit={canReedit} onReedit={handleReedit} stanceTargets={stanceTargets}/>
          </div>
        </div>
        {directUnavailable ? unavailableBanner : peerDeparted
          ? <div className="ch-readonly-banner" role="status" data-testid="chat-departed-readonly-banner">
              {peerErased ? t("chat.readonly.erased") : t("chat.readonly.departed", { name })}
            </div>
          : <Composer meetingPicker={meetingPicker} appPicker={appPicker} taskMention={taskMention} onCreateTask={createTask} onCreateActivity={canCreateActivity ? createInPanel : undefined} activeSurface={!mainCovered && !loading && view.id === id && !unavailable && thread === openThread && !openThread} workspace={storage.workspace} drafts={storage.drafts} voiceMode={voiceMode} onVoiceMode={chooseVoiceMode} key={`${id}/main`} conversation={view} me={me} people={memberList} editing={editing} quotePick={quotePick?.message.conversation === id && !quotePick.thread ? quotePick : undefined}
              reedit={reeditPick && reeditPick.thread === null ? { key: reeditPick.key, draft: reeditPick.draft } : undefined}
              onReeditApplied={() => setReeditPick((current) => current?.thread === null ? undefined : current)}
              onSend={(draft) => send(draft)} onVoice={(clip) => sendVoice(clip)} onEdit={edit} onCancelEdit={() => setEditing(undefined)} onNotice={showToast}
              label={t("chat.messageField")} placeholder={view.kind === "ephemeral" ? t("chat.ephemeral.plainTextPlaceholder", { name }) : t("chat.messagePlaceholder", { name })}/>}
      </div>
      {openThread && <aside className="ch-thread" data-kind={view.kind} aria-label={t("chat.thread")}>
        <header>
          {narrow && <a className="ch-icon-button" href={mainLink} aria-label={t("chat.closeThread")}><ArrowLeft size={20}/></a>}
          {threadOnly ? <h2 className="ch-thread-path" aria-label={t("chat.thread")}>
            <a href={mainLink} aria-label={t("chat.thread.backToChat", { name })} title={t("chat.thread.backToChat", { name })}>
              {view.kind === "space" || view.kind === "group" ? <ConversationAvatar conversation={view} size={20}/>
                : <Avatar person={view.people.find(person => person.id !== me) ?? view.people[0]} size={20}/>}
              <span className="ch-thread-name">{name}</span><ChevronRight size={18}/>{t("chat.thread")}
            </a>
          </h2> : <>
            <a className="ch-icon-button" href={mainLink} aria-label={t("chat.closeThread")} title={t("chat.closeThread")}><X size={20}/></a>
            <div><h2><a href={mainLink} title={t("chat.thread.backToChat", { name })}>{t("chat.thread")}</a></h2><span>{name}</span></div>
          </>}
          {threadOnly && canCall && callMenu(true)}
          {/* A thread is resolved by whoever started it or a manager (AGH-242); resolved, it says so. */}
          {view.kind === "space" && view.agent?.meetings && !view.encrypted && view.may.post.allowed &&
            <button type="button" className="text-button ch-arrange-trigger" onClick={() => setDialog("arrangeMeeting")}>{t("chat.meeting.arrange")}</button>}
          {root && root.replies?.resolved ? <span className="ch-chip ch-resolved" role="status">{t("chat.thread.resolved")}</span>
            : root && root.replies && (root.sender.id === me || (view.kind === "space" && view.role === "manager")) && <button type="button" className="text-button ch-resolve"
              onClick={() => void chatApi.resolveThread(id, root.id).then(() => { onChanged(); return refreshMessage(root.id, null); }, (failure) => setError(errorText(failure)))}>{t("chat.thread.resolve")}</button>}
          {root && root.replies && <button type="button" className={`ch-follow ${root.replies.following ? "on" : ""}`} aria-pressed={root.replies.following}
            onClick={() => void chatApi.follow(id, root.id, !root.replies!.following).then(() => { onChanged(); return refreshMessage(root.id, null); }, failure => setError(errorText(failure)))}><Star size={16} filled={root.replies.following}/>{root.replies.following ? t("chat.following") : t("chat.follow")}</button>}
          {previewControls}
        </header>
        <div ref={threadScroller} className="ch-timeline thread" role="log" aria-live="polite" aria-label={t("chat.threadReplies")}>
          {root ? <MessageView message={root} time={formatTime(root.sentAt)} conversation={view} me={me} people={people} actions={actions(true)} meetReady={meetReady} takeBack={view.takeBack} canReedit={canReedit(root)} onReedit={handleReedit} stanceTarget={stanceTargets.get(root.id)}/>
            : <p className="ch-notice">{t("chat.rootNotShared")}</p>}
          <div className="ch-reply-count">{t("chat.replies", { count: root?.replies?.replies ?? replies.length })}</div>
          {withPending(replies, threadPending.pending, sender, retry, root).map((reply, index) => <Fragment key={reply.id}>
            {!reply.delivery && replyGap && index > 0 && replies[index - 1].position < replyGap.before && reply.position >= replyGap.before &&
              <Button size="sm" className="ch-older" onClick={() => void fillGap(openThread)}>{t("chat.loadNewer")}</Button>}
            <div id={`reply-${reply.id}`}>
              <MessageView message={reply} time={formatTime(reply.sentAt)} conversation={view} me={me} people={people} actions={actions(true)} highlighted={reply.id === message} meetReady={meetReady} takeBack={view.takeBack} canReedit={canReedit(reply)} onReedit={handleReedit} stanceTarget={stanceTargets.get(reply.id)}/>
            </div>
          </Fragment>)}
        </div>
        {directUnavailable ? unavailableBanner : peerDeparted
          ? <div className="ch-readonly-banner" role="status" data-testid="chat-departed-readonly-banner">
              {peerErased ? t("chat.readonly.erased") : t("chat.readonly.departed", { name })}
            </div>
          : <Composer meetingPicker={meetingPicker} appPicker={appPicker} onCreateTask={createTask} activeSurface={!loading && view.id === id && !unavailable && thread === openThread} workspace={storage.workspace} drafts={storage.drafts} voiceMode={voiceMode} onVoiceMode={chooseVoiceMode} key={`${id}/${openThread}`} conversation={view} thread={openThread} me={me} people={memberList} editing={threadEditing} quotePick={quotePick?.message.conversation === id && quotePick.thread === openThread ? quotePick : undefined}
              reedit={reeditPick && reeditPick.thread === openThread ? { key: reeditPick.key, draft: reeditPick.draft } : undefined}
              onReeditApplied={() => setReeditPick((current) => current?.thread === openThread ? undefined : current)}
              onSend={(draft) => send(draft, openThread)} onVoice={(clip) => sendVoice(clip, openThread)} onEdit={edit} onCancelEdit={() => setThreadEditing(undefined)} onNotice={showToast}
              label={t("chat.replyField")} placeholder={t("chat.replyPlaceholder")}/>}
      </aside>}
      {side === "members" && !openThread && <MemberPanel conversation={view} onAdd={() => setDialog("add")} addReason={refused(view.may.addMembers)} onManage={() => setDialog("members")} onClose={() => setSide(undefined)}/>}
      {side === "tasks" && canUseTasks && !openThread && <SpaceTasksPanel key={view.id} conversation={view} me={me}
        adding={addingTask} onAdding={setAddingTask} onClose={() => setSide(undefined)}
        onMention={!editing && view.may.post.allowed ? (person, title) => {
          if (narrow || wide) setSide(undefined);
          requestAnimationFrame(() => taskMention.current?.(person, title));
        } : undefined}/>}
      {side === "tasks" && canCreateTask && view.kind !== "space" && !openThread && <PersonalTaskPanel me={me}
        onClose={() => setSide(undefined)} onCreated={() => { setSide(undefined); showToast(t("chat.addedToTasks")); }}/>}
      {side === "poll" && canCreateActivity && !openThread && <CreatePollDialog conversation={view} onClose={() => setSide(undefined)} onCreated={() => mainArrivals.current?.changed()}/>}
      {side === "survey" && canCreateActivity && !openThread && <CreateSurveyDialog conversation={view} onClose={() => setSide(undefined)} onCreated={() => mainArrivals.current?.changed()}/>}
      {side === "pins" && !openThread && <Board conversation={view} me={me} workspace={storage.workspace} onClose={() => setSide(undefined)}/>}
      {(side === "threads" || side === "files") && !openThread && <SidePanel inHome={inHome} kind={side} conversation={view} me={me} onBrowse={() => onBrowseThreads(id)} onClose={() => setSide(undefined)}/>}
    </div>
    {forwarding?.conversation === id && <ForwardDialog key={forwarding.id} message={forwarding} onClose={() => setForwarding(undefined)}/>}
    {view.mentionableOrganizationAgents?.filter(agent => agent.id === ask).map(agent =>
      <SpaceQuestion key={agent.id} conversation={id} agent={agent} includeMessages={view.settings.agentMessageAnswers === true} files={catalog} close={() => askRoute()}/>)}
    {ask && !view.mentionableOrganizationAgents?.some(agent => agent.id === ask) && <Dialog title={t("chat.spaceQuestion.unavailable")} onClose={() => askRoute()}>
      <div className="dialog-actions"><button type="button" className="text-button" onClick={() => askRoute()}>{t("chat.close")}</button></div>
    </Dialog>}
    {dialog === "privacy" && <Dialog navigation={manage} title={t("chat.menu.history")} onClose={() => setDialog(undefined)}>
      {view.kind !== "self" && <button type="button" className="text-button" disabled={!view.may.toggleHistory.allowed} title={refused(view.may.toggleHistory)}
        onClick={() => void chatApi.setHistory(id, !view.historyEnabled).then((fresh) => {
          setView(fresh); setDialog(undefined); onChanged(); mainArrivals.current?.changed();
        }, (failure) => { setDialog(undefined); setError(errorText(failure)); })}>
        {t(view.historyEnabled ? "chat.history.turnOff" : "chat.history.turnOn")}
      </button>}
      <p className="ch-note">{t("chat.clearHistory.text")}</p>
      <button type="button" className="text-button" onClick={() => setDialog("clear")}>{t("chat.clearHistory.action")}</button>
      <div className="dialog-actions"><button type="button" className="text-button" onClick={() => setDialog(undefined)}>{t("chat.done")}</button></div>
    </Dialog>}
    {dialog === "apps" && view.may.enableApps.allowed && <Dialog navigation={manage} title={t("chat.appsAndIntegrations")} onClose={() => setDialog(undefined)}>
      <div className="ch-app-list">
        {view.mentionableConnectors.map(app => <div key={app.id}><strong>{app.name}</strong><p>{app.description}</p></div>)}
        {view.mentionableConnectors.length > 0 && view.may.post.allowed && <button type="button" className="text-button" onClick={() => { setDialog(undefined); requestAnimationFrame(() => appPicker.current?.()); }}>{t("chat.apps.mention")}</button>}
        {view.mentionableOrganizationAgents?.map(agent => <button type="button" key={agent.id} className="text-button" onClick={() => { setDialog(undefined); askRoute(agent.id); }}>{agent.name}</button>)}
        {!view.mentionableConnectors.length && !view.mentionableOrganizationAgents?.length && <p>{t("chat.apps.empty")}</p>}
      </div>
      <div className="dialog-actions">
        {connections && !turnedOff(connections, who?.servicesOff) && <a className="text-button" href="#/connections">{t("chat.apps.connections")}</a>}
        <button type="button" className="text-button" onClick={() => setDialog(undefined)}>{t("chat.done")}</button>
      </div>
    </Dialog>}
    {dialog === "members" && <MembersDialog conversation={view} me={me} onAgent={() => setDialog("agent")} onClose={() => setDialog(undefined)} onChanged={() => { void refreshView(); onChanged(); }}/>}
    {dialog === "agent" && <SpaceAgentDialog navigation={manage} conversation={view} catalog={catalog} onClose={() => setDialog(undefined)} onChanged={() => { void refreshView(); onChanged(); }}/>}
    {dialog === "arrangeMeeting" && <ArrangeMeetingDialog conversation={view} thread={openThread} me={me} onClose={() => setDialog(undefined)} onProposed={() => {
      if (openThread) threadArrivals.current?.changed();
      else mainArrivals.current?.changed();
    }}/>}
    {dialog === "add" && <AddPeopleDialog conversation={view} me={me} onClose={() => setDialog(undefined)} onDone={() => { setDialog(undefined); void refreshView(); mainArrivals.current?.changed(); }}/>}
    {dialog === "settings" && <SpaceSettingsDialog navigation={manage} conversation={view} onForwardRules={() => setDialog("forwardRules")} onClose={() => setDialog(undefined)} onChanged={() => { void refreshView(); onChanged(); }}/>}
    {dialog === "cover" && <ConversationCoverDialog navigation={manage} conversation={view} onClose={() => setDialog(undefined)} onUpdated={(next) => { setView(next); mainArrivals.current?.changed(); onChanged(); }}/>}
    {dialog === "space" && <MakeSpaceDialog conversation={view} onClose={() => setDialog(undefined)} onDone={() => { void refreshView(); onChanged(); }}/>}
    {dialog === "clear" && <ConfirmDialog title={t("chat.clearHistory.title", { name })} text={t("chat.clearHistory.text")} action={t("chat.clearHistory.confirm")} onClose={() => setDialog(undefined)}
      onConfirm={async () => {
        const res = await chatApi.clearHistory(id);
        storage.timelines.forget(id);
        historyVersion.current++;
        setMainGap(undefined);
        setReplyGap(undefined);
        const floor = res.clearedBeforePosition;
        setMessages((current) => current.filter((entry) => entry.position > floor));
        setReplies((current) => current.filter((entry) => entry.position > floor));
        setRoot((current) => (current && current.position > floor ? current : undefined));
        setOpenThread(undefined);
        setOlder(false);
        setEditing(undefined);
        setThreadEditing(undefined);
        setDialog(undefined);
        void refreshView();
        onChanged();
      }}/>}
    {dialog === "leave" && <ConfirmDialog title={t("chat.leaveTitle", { name })} text={t("chat.leaveText")} action={t("chat.leave")} onClose={() => setDialog(undefined)}
      onConfirm={async () => { await chatApi.leave(id); onLeft(); }}/>}
    {toast && createPortal(<div className="ch-toast" role="status" aria-live="polite" data-testid="chat-toast">{toast}</div>, getAppShellElement() ?? document.body)}
    {/* The message is delivered at once and only the mention's own alert is held (the owner, 2026-12-10); above the composer. */}
    <MentionNotice app="chat" resource={{ type: "chat.conversation", id }} delivered above={136}/>
    {dialog === "delete" && <ConfirmDialog title={t("chat.deleteTitle", { name })} text={t("chat.deleteText")} action={t("chat.deleteSpace")} onClose={() => setDialog(undefined)}
      onConfirm={async () => { await chatApi.remove(id); onLeft(); }}/>}
    {dialog === "ephemeralTimers" && ephemeralPolicy && <EphemeralTimerDialog conversation={view} policy={ephemeralPolicy} onClose={() => setDialog(undefined)}
      onSaved={(updated) => { setView(updated); mainArrivals.current?.changed(); onChanged(); }}/>}
    {dialog === "endEphemeral" && <ConfirmDialog title={t("chat.ephemeral.endTitle")} text={t("chat.ephemeral.endText", { name })} action={t("chat.ephemeral.endAction")} onClose={() => setDialog(undefined)}
      onConfirm={async () => { await chatApi.endEphemeral(id); setMessages([]); await refreshView(); onChanged(); }}/>}
  </section></VisibleReceipts>;
}

/** The threads of the conversation, filtered as Google Chat's, or the files sent in it (CHAT-022, CHAT-045). */
const replyEvents = ["message.created", "message.edited", "message.removed", "member.removed", "membership.changed", "preference.changed"].map(type => "chat." + type);

function SidePanel({ kind, conversation, me, onClose, onBrowse, inHome }: { inHome: boolean; onBrowse(): void; kind: "threads" | "files"; conversation: ConversationView; me: string; onClose(): void }) {
  const t = useT();
  const locale = useLocale();
  const [filter, setFilter] = useState<"all" | "following" | "mentions" | "awaitingReply">("all");
  const [threads, setThreads] = useState<ChatMessage[]>();
  const [files, setFiles] = useState<Awaited<ReturnType<typeof chatApi.files>>>();
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(value => value + 1);
  useLiveEvents(kind === "threads" && filter === "awaitingReply" ? replyEvents : [], event => {
    if ((event.data as { conversation?: string }).conversation === conversation.id) refresh();
  }, refresh);
  useEffect(() => {
    let current = true;
    if (kind === "threads") {
      setThreads(undefined);
      void chatApi.threads({ conversation: conversation.id, filter }).then(result => { if (current) setThreads(result); }, () => { if (current) setThreads([]); });
    } else void chatApi.files(conversation.id).then(result => { if (current) setFiles(result); }, () => { if (current) setFiles([]); });
    return () => { current = false; };
  }, [kind, filter, conversation.id, revision]);
  const people = new Map(conversation.people.map((person) => [person.id, person]));
  const title = kind === "threads" ? t("chat.threads") : t("chat.sharedFiles");
  return <aside className="ch-side" aria-label={title}>
    <header><h2>{title}</h2>
      {kind === "threads" && <IconButton size="sm" className="ch-icon-button" icon={Search} label={t("chat.thread.search")} onClick={onBrowse}/>}
      <button type="button" className="ch-icon-button" aria-label={t("chat.close")} onClick={onClose}><X size={20}/></button></header>
    {kind === "threads" && <div className="ch-filters" role="tablist" aria-label={t("chat.threadFilter")}>
      {(["all", "following", "mentions", "awaitingReply"] as const).map((each) => <button key={each} type="button" role="tab" aria-selected={filter === each} onClick={() => setFilter(each)}>{t(`chat.threadFilter.${each}`)}</button>)}
    </div>}
    <ul className={kind === "threads" ? "ch-side-threads" : "ch-side-files"}>
      {kind === "threads" && threads?.map((root) => <li key={root.id}>
        <a href={conversationHref({ conversation: conversation.id, thread: root.id }, inHome)}>
          <Avatar person={root.sender} size={32}/>
          <span className="ch-side-info">
            <strong>{root.replies?.following && <FollowedStar/>}<AuthorName author={root.sender}/></strong>
            <small>{root.removed ? removedNoticeText(root, me, t) : root.text.slice(0, 120)}</small>
          </span>
          <small>{t("chat.replies", { count: root.replies?.replies ?? 0 })}{root.replies?.unread ? ` · ${t("chat.unreadCount", { count: root.replies.unread })}` : ""}{root.replies?.resolved && ` · ${t("chat.thread.resolved")}`}</small>
        </a>
      </li>)}
      {kind === "files" && files?.map((entry) => <li key={`${entry.message}/${entry.file.id}`}>
        <Card card={entry.file} message={{ id: entry.message, conversation: conversation.id, ...(entry.thread ? { thread: entry.thread } : {}) } as ChatMessage}/>
        <small>{people.get(entry.sender.id)?.name ?? entry.sender.name} · {displayDate(entry.sentAt, locale, { month: "short", day: "numeric" })}</small>
      </li>)}
      {(kind === "threads" ? threads : files)?.length === 0 && <li className="ch-empty">{kind === "threads" ? t("chat.noThreads") : t("chat.noFiles")}</li>}
    </ul>
  </aside>;
}
