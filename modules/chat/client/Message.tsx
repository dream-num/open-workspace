import { callCardState, chatRoute, describeHistory, type CallNotice, type ChatApprovalCard, type ChatAuthor, type ChatMessage, type ChatPerson, type ConversationView, type FileCard, type Notice, type TakeBackPolicy, type TodoReminderCard } from "@open-workspace/chat-contracts";
import { Quote } from "./Quote";
import type { TranslatedMention } from "@open-workspace/core/translation";
import { routes } from "@open-workspace/core/api";
import { displayDate } from "@open-workspace/client-core/model";
import { withReturn } from "@open-workspace/core/navigation";
import type { AgentFace, FaceState } from "@open-workspace/core/agent-face";
import { appById, kindById } from "@open-workspace/client-core/apps";
import { DecisionStanceSlot, type DecisionStanceProposalTarget } from "@open-workspace/client-core/decision-stance-slot";
import type { Kind } from "@open-workspace/client-core/model";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText, Popover, ProductIcon } from "@open-workspace/client-core/shell";
import { Bookmark, Check, CirclePause, Clock3, EllipsisVertical, File, Globe, Link as LinkIcon, ListChecks, Lock, Pencil, Play, Reply, SmilePlus, Trash2, Undo2, Video } from "@open-workspace/client-core/ui/icons";
import { uploadIcon, viewerFor } from "@open-workspace/client-core/uploads";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { chatApi } from "./api";
import { EmojiPicker } from "./Emoji";
import { ImageLightbox, InlineVideoCard } from "./MediaViewer";
import { clock } from "./recording";
import { MessageText } from "./Text";
import { ThreadTaskStatus } from "./Task";
import { formatMeetingRange, MeetingProposalCard } from "./SpaceMeeting";
import { PollCard } from "./SpacePolls";
import { SurveyCard } from "./SpaceSurveys";

/*
 * One message as Google Chat draws it: the picture and name of who wrote it, the time, the text, the files as cards,
 * reactions, and under a message of the main timeline its thread: how many replies, who replied, how many are unread
 * by this reader (CHAT-021). A removed message leaves "Message removed" so that its thread stays readable (CHAT-012).
 */

export function Avatar({ person, size = 32, state }: { person: ChatPerson & { kind?: string; face?: AgentFace }; size?: number; state?: FaceState }) {
  const Face = person.face && appById("copilot")?.AgentFace;
  if (Face && person.face) return <Face face={person.face} seed={person.id} label={person.name} size={size} state={state}/>;
  return person.kind !== "app" && person.picture ? <img className="ch-avatar" src={person.picture} alt="" width={size} height={size}/>
    : <span className="ch-avatar" style={{ width: size, height: size, fontSize: Math.round(size * .45) }} aria-hidden>{[...(person.name.trim() || "?")][0].toUpperCase()}</span>;
}

export function AuthorName({ author }: { author: ChatAuthor }) {
  const t = useT();
  // A person's agent says that it is one wherever it writes (WSA-031, AGH-210): the "AI" mark always, and whose it is
  // where its person is still known to the reader; a past message of one who left keeps the mark.
  if (author.kind === "app" && author.personalAgent) {
    return <>{author.name}<span className="ch-app-label ch-agent-mark" data-testid="chat-ai-badge" title={t("chat.spaceAgent.markMeans")}>{t("chat.spaceAgent.mark")}</span>
      {author.of && <span className="ch-agent-of">{t("chat.spaceAgent.of", { person: author.of })}</span>}</>;
  }
  return <>{author.name}{author.kind === "app" && !author.platform && !author.personalAgent && <span className="ch-app-label" data-testid={author.organizationAgent ? "chat-ai-badge" : undefined}>{t(author.organizationAgent ? "chat.organizationAgent" : "chat.appLabel")}</span>}</>;
}

export function External() {
  const t = useT();
  return <span className="ch-chip external" title={t("chat.externalMeans")}>{t("chat.external")}</span>;
}

/** The way back from a file to the message that sent it (CHAT-043). */
export function fileLink(message: ChatMessage, file: string) {
  const route = chatRoute({ conversation: message.conversation, ...(message.thread ? { thread: message.thread } : {}), message: message.id });
  return `#${withReturn(`/file/${encodeURIComponent(file)}`, { route, label: message.thread ? "thread" : "conversation" })}`;
}

/**
 * The cover of a document posted into the conversation (the owner's answer of 2026-12-04, item 10): drawn by the server
 * from its saved content and asked for again each time the conversation is entered, never kept, so that it shows the
 * document as it is now and only to a reader who may open it. Without a cover, the kind's icon.
 */
function SharedCover({ card }: { card: FileCard }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const unit = card.kind ? kindById(card.kind as Kind)?.cover?.unit : undefined;
    if (!unit) return;
    let live = true;
    let made: string | undefined;
    void (async () => {
      const content = await fetch(routes.fileContent(card.id), { cache: "no-store" });
      if (!content.ok || content.status === 204 || content.headers.get("Content-Type")?.includes("json") === false) return;
      const drawn = await fetch(window.location.origin + routes.cover(unit), { method: "POST", headers: { "Content-Type": "application/json" }, body: await content.text(), cache: "no-store" });
      if (!drawn.ok) return;
      made = URL.createObjectURL(await drawn.blob());
      if (live) setUrl(made);
      else URL.revokeObjectURL(made);
    })().catch(() => {});
    return () => { live = false; if (made) URL.revokeObjectURL(made); };
  }, [card.id, card.kind]);
  return url ? <img className="ch-card-cover" src={url} alt="" draggable={false}/> : <span className="ch-card-cover none" aria-hidden><ProductIcon kind={card.kind ?? ""} size={32}/></span>;
}

export function Card({ card, message }: { card: FileCard; message: ChatMessage }) {
  const t = useT();
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const imageTriggerRef = useRef<HTMLButtonElement>(null);
  if (card.state !== "ok") {
    // A reader without access (or for trashed/deleted cards) learns nothing of the file: no preview, player or name (CHAT-040, CHAT-044, CHAT-152).
    const text = card.state === "restricted" ? t("chat.fileRestricted") : card.state === "trashed" ? t("chat.fileTrashed") : t("chat.fileDeleted");
    return <div className={`ch-card ${card.state}`} role="group" aria-label={text}><Lock size={20}/><span>{text}</span></div>;
  }
  const upload = card.kind === "upload";
  const viewer = upload ? viewerFor({ name: card.name ?? "", mediaType: card.mediaType }) : "none";
  const Icon = upload ? uploadIcon({ name: card.name ?? "", mediaType: card.mediaType }) : File;
  const image = upload && viewer === "image";
  const video = upload && viewer === "video";
  const driveHref = fileLink(message, card.id);
  const name = card.name ?? "";
  return <div className={`ch-card ${card.shared ? "shared" : ""} ${image ? "ch-card-image" : ""} ${video ? "ch-card-video" : ""}`} role="group" aria-label={t("chat.fileCard", { name })}>
    {card.shared && !upload && <a className="ch-preview" href={driveHref} tabIndex={-1}><SharedCover card={card}/></a>}
    {image && (
      <button
        ref={imageTriggerRef}
        type="button"
        className="ch-preview ch-preview-button"
        aria-label={t("chat.media.viewImage", { name })}
        onClick={() => setLightboxOpen(true)}
      >
        <img src={card.preview ?? routes.fileContent(card.id)} alt={name} loading="lazy" draggable={false}/>
      </button>
    )}
    {video && <InlineVideoCard card={card} driveHref={driveHref}/>}
    <a className="ch-card-row" href={driveHref}>
      {upload ? <Icon size={20} className="ch-card-icon"/> : <ProductIcon kind={card.kind ?? ""} size={20}/>}
      <span className="ch-card-name">{name}</span>
      {card.aiDisclosure?.containsAiGenerated && <span className="ch-chip ch-ai-disclosure" data-testid="chat-attachment-ai-badge" title={t("chat.aiDisclosure.fileMeans")}>{t("chat.aiDisclosure.containsAi")}</span>}
      {card.shared && <span className="ch-chip ch-card-shared" title={t("chat.shared.means")}>{t(`chat.shared.${card.shared}`)}</span>}
      <span className="ch-card-open">{t("chat.open")}</span>
    </a>
    {lightboxOpen && image && <ImageLightbox card={card} driveHref={driveHref} triggerRef={imageTriggerRef} onClose={() => setLightboxOpen(false)}/>}
  </div>;
}

/**
 * A call started from the conversation (RTC-014), as Google Chat draws one: who started it and when on a line of its
 * own, then a small card with what became of the call, and Join while it rings or runs. Join opens Meet's call page,
 * which is where a call is held.
 */
export function CallCardView({ id, notice, me, caller, time, ready }: { id: string; notice: CallNotice; me: string; caller: string; time: string; ready: boolean }) {
  const t = useT();
  const state = callCardState(notice, me);
  const open = notice.endedAt === undefined;
  const missed = state === "missed" || state === "noAnswer" || state === "cancelled";
  const minutes = notice.startedAt !== undefined && notice.endedAt !== undefined ? Math.round((notice.endedAt - notice.startedAt) / 60_000) : undefined;
  return <div className="ch-call" role="group" id={id} aria-label={t("chat.call.card")} data-state={state}>
    <div className="ch-call-head"><span>{caller}</span><time>{time}</time>{minutes !== undefined && <span className="ch-call-length">{t("chat.call.lasted", { minutes })}</span>}</div>
    <div className={`ch-call-card ${missed ? "missed" : ""}`}>
      <Video size={24} aria-hidden/>
      <strong>{t(`chat.call.${state}`)}</strong>
      {open && (ready ? <a className="ch-call-join" href={`#/meet/call/${encodeURIComponent(notice.call)}`}>{t("chat.join")}</a>
        : <span className="ch-call-join disabled" title={t("chat.meetingWaits")}>{t("chat.join")}</span>)}
    </div>
  </div>;
}

export function MeetingCardView({ meeting, ready }: { meeting: NonNullable<ChatMessage["meeting"]>; ready: boolean }) {
  const t = useT();
  const locale = useLocale();
  const rich = Boolean(meeting.start || meeting.agenda);
  return <div className={`ch-card meeting ${rich ? "rich" : ""}`} role="group" aria-label={t("chat.meeting")}>
    <div className="ch-card-meeting-top">
      <Video size={20} aria-hidden/>
      <div className="ch-card-meeting-meta">
        <span className="ch-card-name">{meeting.title || t("chat.meeting")}</span>
        {meeting.start && meeting.end && <small className="ch-card-meeting-time">{formatMeetingRange(meeting.start, meeting.end, locale)}</small>}
      </div>
      {meeting.link && ready ? <a className="ch-card-open" href={meeting.link} target={meeting.link.startsWith("#") ? undefined : "_blank"} rel="noopener noreferrer">{t("chat.join")}</a>
        : <span className="ch-card-open disabled" title={t("chat.meetingWaits")}>{t("chat.join")}</span>}
    </div>
    {meeting.agenda && <p className="ch-card-meeting-agenda">{meeting.agenda}</p>}
  </div>;
}

/** A recording's loudness over time, as bars: drawn for the eye; the time beside them says how long it is. */
export function Bars({ values, played = 0 }: { values: number[]; played?: number }) {
  const bars = values.length ? values : [0];
  return <span className="ch-voice-bars" aria-hidden="true">
    {bars.map((value, index) => <i key={index} className={(index + 1) / bars.length <= played ? "played" : undefined} style={{ height: `${Math.max(12, Math.round(value / 1024 * 100))}%` }}/>)}
  </span>;
}

/**
 * A voice message (VOI-033), as Google Chat draws one: play and pause, the waveform, how long it is, and its transcript
 * under "View transcript". The recording is fetched when it is first played, through the capability a program reads it
 * by, so that who may hear it is decided where who may read the message is.
 */
export function VoiceMessage({ message }: { message: ChatMessage }) {
  const t = useT();
  const voice = message.voice!;
  const [playing, setPlaying] = useState(false);
  const [played, setPlayed] = useState(0);
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState("");
  const [open, setOpen] = useState(false);
  const audio = useRef<HTMLAudioElement | undefined>(undefined);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      const element = audio.current;
      if (element) { element.pause(); URL.revokeObjectURL(element.src); }
    };
  }, []);

  async function toggle() {
    setProblem("");
    try {
      if (!audio.current) {
        if (loading) return;
        setLoading(true);
        const recording = await chatApi.voice(message.conversation, message.id);
        const bytes = Uint8Array.from(atob(recording.audio), (character) => character.charCodeAt(0));
        const element = new Audio(URL.createObjectURL(new Blob([bytes], { type: recording.mediaType })));
        if (!alive.current) { URL.revokeObjectURL(element.src); return; }
        element.addEventListener("play", () => setPlaying(true));
        element.addEventListener("pause", () => setPlaying(false));
        element.addEventListener("ended", () => { setPlaying(false); setPlayed(0); });
        element.addEventListener("timeupdate", () => setPlayed(Math.min(1, element.currentTime / Math.max(voice.seconds, .1))));
        audio.current = element;
      }
      if (audio.current.paused) await audio.current.play();
      else audio.current.pause();
    } catch (failure) {
      // A browser that cannot play the container says so, as a refusal of the server does.
      if (alive.current) setProblem(failure instanceof DOMException ? t("chat.voice.cannotPlay") : errorText(failure));
    } finally {
      if (alive.current) setLoading(false);
    }
  }

  const label = playing ? t("chat.voice.pause") : t("chat.voice.play");
  return <div className="ch-voice" role="group" aria-label={t("chat.voice.message")} data-transcript={voice.transcript}>
    <div className="ch-voice-row">
      <button type="button" className="ch-voice-play" aria-label={label} title={label} aria-pressed={playing} disabled={loading} onClick={() => void toggle()}>
        {playing ? <CirclePause aria-hidden="true" size={24}/> : <Play aria-hidden="true" size={24}/>}
      </button>
      <Bars values={voice.waveform} played={played}/>
      <span className="ch-voice-time">{clock(voice.seconds)}</span>
    </div>
    {voice.transcript === "ready" && message.text && <button type="button" className="ch-voice-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? t("chat.voice.hideTranscript") : t("chat.voice.viewTranscript")}</button>}
    {voice.transcript === "pending" && <p className="ch-voice-note" role="status">{t("chat.voice.transcribing")}</p>}
    {voice.transcript === "failed" && <p className="ch-voice-note">{t("chat.voice.noTranscript")}</p>}
    {open && voice.transcript === "ready" && <p className="ch-voice-transcript" lang={voice.language} dir="auto">{message.text}</p>}
    {problem && <p className="ch-voice-note" role="alert">{problem}</p>}
  </div>;
}

/** Live card under a space agent's to-do reminder: the owner marks it done right from the card (AGH-234). */
function TodoReminderCardView({ card }: { card: TodoReminderCard }) {
  const t = useT();
  const [state, setState] = useState(card.state);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => setState(card.state), [card.state]);
  async function markDone() {
    setBusy(true);
    setError("");
    try { await chatApi.completeTodo(card.todo); setState("done"); }
    catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }
  return <div className={`ch-todo-reminder ${state}`} role="group" aria-label={t("chat.todoReminder.card")} data-todo={card.todo} data-state={state}>
    <div className="ch-todo-reminder-info">
      <strong>{card.title}</strong>
      <small>{card.owner.name ?? card.owner.id}{card.due ? ` · ${card.due}` : ""}</small>
    </div>
    {state === "done"
      ? <span className="ch-chip ch-todo-done" role="status"><Check size={14} aria-hidden/>{t("chat.tasks.done")}</span>
      : card.canComplete
        ? <button type="button" className="text-button ch-todo-complete" disabled={busy} onClick={() => void markDone()}>{t("chat.tasks.markDone")}</button>
        : <span className="ch-chip" title={t("chat.tasks.ownerOnly")}>{t("chat.tasks.openBadge")}</span>}
    {error && <span className="ch-error" role="alert">{error}</span>}
  </div>;
}

/** Interactive Approval card in Chat: approvers click Approve or Decline directly from the card (BP55; B.2). */
function ApprovalCardView({ card, conversationId, messageId }: { card: ChatApprovalCard; conversationId: string; messageId: string }) {
  const t = useT();
  const [live, setLive] = useState(card);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => setLive(card), [card]);
  async function decide(decision: "approved" | "declined") {
    setBusy(true);
    setError("");
    try {
      const updated = await chatApi.decideApprovalCard(conversationId, messageId, decision);
      setLive(updated);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }
  return <div className={`ch-todo-reminder ${live.status}`} role="group" aria-label={t("chat.approvalCard.card")} data-approval-card={live.requestId} data-state={live.status}>
    <div className="ch-todo-reminder-info">
      <strong>{live.title}</strong>
      <small>{live.requesterName} · {live.summary}</small>
    </div>
    {live.canDecide
      ? <span style={{ display: "inline-flex", gap: 8 }}>
          <button type="button" className="text-button" disabled={busy} onClick={() => void decide("approved")}>{t("chat.approvalCard.approve")}</button>
          <button type="button" className="text-button" disabled={busy} onClick={() => void decide("declined")}>{t("chat.approvalCard.decline")}</button>
        </span>
      : <span className="ch-chip" role="status">{t(`chat.approvalCard.status.${live.status}`)}</span>}
    <a className="text-button" href={live.link}>{t("chat.approvalCard.open")}</a>
    {error && <span className="ch-error" role="alert">{error}</span>}
  </div>;
}

/** What a member says of an answer of the space's agent: helpful or wrong; a wrong one shows disputed until a manager corrects it (AGH-215). */
function AnswerFeedback({ message, conversation }: { message: ChatMessage; conversation: ConversationView }) {
  const t = useT();
  const [state, setState] = useState(message.agentAnswer!);
  const [error, setError] = useState("");
  useEffect(() => setState(message.agentAnswer!), [message.agentAnswer]);
  const manager = conversation.kind === "space" && conversation.role === "manager";
  const say = (verdict: "helpful" | "wrong" | "corrected") => void chatApi.answerFeedback(conversation.id, message.id, verdict)
    .then((next) => setState({ ...(next.disputed ? { disputed: true as const } : {}), ...(next.mine ? { mine: next.mine as "helpful" } : {}) }), (failure) => setError(errorText(failure)));
  return <div className="ch-answer-feedback" role="group" aria-label={t("chat.answer.feedback")}>
    {state.disputed && <span className="ch-chip ch-disputed" role="status">{t("chat.answer.disputed")}</span>}
    <button type="button" className="text-button" aria-pressed={state.mine === "helpful"} onClick={() => say("helpful")}>{t("chat.answer.helpful")}</button>
    <button type="button" className="text-button" aria-pressed={state.mine === "wrong"} onClick={() => say("wrong")}>{t("chat.answer.wrong")}</button>
    {manager && state.disputed && <button type="button" className="text-button" onClick={() => say("corrected")}>{t("chat.answer.corrected")}</button>}
    {error && <span className="ch-error" role="alert">{error}</span>}
  </div>;
}

export function noticeText(notice: Notice, names: (ids: string[]) => string, t: ReturnType<typeof useT>, known: (id: string) => string | undefined = () => undefined) {
  switch (notice.kind) {
    case "agent": {
      // The agent by its name, then whose it is where its person is known to this reader (AGH-203, AGH-005).
      const person = notice.agent.of && known(notice.agent.of);
      const agent = notice.agent.kind === "organization" ? t("chat.notice.agentName", { agent: notice.agent.name, whose: t("chat.spaceAgent.organization") })
        : person ? t("chat.notice.agentName", { agent: notice.agent.name, whose: t("chat.spaceAgent.of", { person }) }) : notice.agent.name;
      const by = notice.by ? names([notice.by]) : "";
      if (notice.change === "appointed") return t("chat.notice.agentAppointed", { by, agent });
      if (notice.change === "managed") return t("chat.notice.agentManaged", { by, agent });
      if (notice.change === "mentioned") return t("chat.notice.agentMentioned", { by, agent });
      return notice.by ? t("chat.notice.agentStoppedBy", { by, agent }) : t("chat.notice.agentStopped", { agent, reason: notice.reason ?? "other" });
    }
    case "created": return t("chat.notice.created", { name: names([notice.by]) });
    case "added": return t("chat.notice.added", { people: names(notice.people), count: notice.people.length, history: t(`chat.history.${notice.history.mode}`, { count: notice.history.count ?? 0 }) });
    case "removed": return t("chat.notice.removed", { people: names(notice.people), by: names([notice.by]) });
    case "left": return t("chat.notice.left", { people: names(notice.people) });
    case "renamed": return t("chat.notice.renamed", { by: names([notice.by]), name: notice.name });
    case "space": return t("chat.notice.space", { by: names([notice.by]), name: notice.name });
    case "guests_off": return t("chat.notice.guestsOff", { by: names([notice.by]) });
    case "history": return t(notice.enabled ? "chat.notice.historyOn" : "chat.notice.historyOff", { by: names([notice.by]) });
    case "ephemeral_timer": {
      const fmt = (seconds: number) => seconds >= 86_400 && seconds % 86_400 === 0 ? t("chat.ephemeral.unitDays", { count: seconds / 86_400 })
        : seconds >= 3600 && seconds % 3600 === 0 ? t("chat.ephemeral.unitHours", { count: seconds / 3600 })
        : seconds >= 60 && seconds % 60 === 0 ? t("chat.ephemeral.unitMinutes", { count: seconds / 60 })
        : t("chat.ephemeral.unitSeconds", { count: seconds });
      return t("chat.notice.ephemeralTimer", { by: names([notice.by]), read: fmt(notice.readSeconds), unread: fmt(notice.unreadSeconds) });
    }
    case "ephemeral_ended": return t("chat.notice.ephemeralEnded", { by: names([notice.by]) });
    case "call": return t("chat.notice.call", { name: names([notice.by]) });
  }
}
export { describeHistory };

/** A message as its reader reads it in their language: the text, the language it was written in, its mentions there. */
export interface Translation { text: string; from?: string; mentions: TranslatedMention[] }

export interface MessageActions {
  /** Translates the message by hand for its reader, where a translator is offered (CHAT-016). */
  translate?(message: ChatMessage): Promise<Translation>;
  /** Its translation for a reader who turned automatic translation on; nothing when it reads as written. */
  automatic?(message: ChatMessage): Promise<Translation | undefined>;
  react(message: ChatMessage, emoji: string, on: boolean): void;
  reply?(message: ChatMessage): void;
  edit?(message: ChatMessage): void;
  remove?(message: ChatMessage): void;
  cancelTask(message: ChatMessage, task: string): Promise<void>;
  quote?(message: ChatMessage): void;
  forward?(message: ChatMessage): void;
  pin?(message: ChatMessage): void;
  makeDecision?(message: ChatMessage): void;
  proposeForDecision?(message: ChatMessage): void;
  copyLink?(message: ChatMessage): void;
}

export function isOwnMessageSender(sender: ChatAuthor, me: string): boolean {
  return sender.kind === "person" && !("platform" in sender && sender.platform) && sender.id === me;
}

/** Notice shown for a removed or recalled message (CHAT-012, CHAT-112 to CHAT-115, CHAT-117). */
export function removedNoticeText(message: ChatMessage, me: string, t: ReturnType<typeof useT>): string {
  if (message.removed?.kind === "recall") {
    return isOwnMessageSender(message.sender, me) ? t("chat.youRecalled") : t("chat.recalledBy", { name: message.sender.name });
  }
  if (message.removed?.mode === "recall" && (message.removed.by === "manager" || message.removed.by === "administrator")) {
    return t("chat.managerRemoved", { name: message.sender.name });
  }
  return t("chat.messageRemoved");
}

function formatRecallReason(windowMinutes: number, t: ReturnType<typeof useT>): string {
  if (windowMinutes >= 2880 && windowMinutes % 1440 === 0) {
    return t("chat.recall.expiredDays", { count: windowMinutes / 1440 });
  }
  if (windowMinutes >= 60 && windowMinutes < 2880 && windowMinutes % 60 === 0) {
    return t("chat.recall.expiredHours", { count: windowMinutes / 60 });
  }
  return t("chat.recall.expiredMinutes", { count: windowMinutes });
}

function formatMessageWindowReason(action: "edit" | "delete", windowMinutes: number, t: ReturnType<typeof useT>): string {
  if (windowMinutes >= 2880 && windowMinutes % 1440 === 0) {
    return t(`chat.${action}.expiredDays`, { count: windowMinutes / 1440 });
  }
  if (windowMinutes >= 60 && windowMinutes < 2880 && windowMinutes % 60 === 0) {
    return t(`chat.${action}.expiredHours`, { count: windowMinutes / 60 });
  }
  return t(`chat.${action}.expiredMinutes`, { count: windowMinutes });
}

interface MessageProps {
  message: ChatMessage; time: string; conversation: ConversationView; me: string; people: Map<string, ChatPerson>; actions: MessageActions;
  compact?: boolean; highlighted?: boolean; meetReady: boolean; takeBack?: TakeBackPolicy; canReedit?: boolean; onReedit?: (message: ChatMessage) => void;
  stanceTarget?: DecisionStanceProposalTarget; children?: ReactNode;
}

/** Live per-message countdown badge shown on messages inside an ephemeral conversation (CHAT-158, CHAT-159). */
function EphemeralCountdown({ expiresAt, readTriggeredAt }: { expiresAt: number; readTriggeredAt?: number }) {
  const t = useT();
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    const remainingMs = expiresAt - Date.now();
    if (remainingMs <= 0) return;
    const stepMs = remainingMs <= 120_000 ? 1000 : 15_000;
    const timer = window.setInterval(() => setTick(Date.now()), stepMs);
    return () => window.clearInterval(timer);
  }, [expiresAt]);
  const seconds = Math.max(0, Math.ceil((expiresAt - tick) / 1000));
  const remaining = seconds >= 86_400 ? t("chat.ephemeral.unitDays", { count: Math.ceil(seconds / 86_400) })
    : seconds >= 3600 ? t("chat.ephemeral.unitHours", { count: Math.ceil(seconds / 3600) })
    : seconds >= 60 ? t("chat.ephemeral.unitMinutes", { count: Math.ceil(seconds / 60) })
    : t("chat.ephemeral.unitSeconds", { count: seconds });
  return <span
    className={`ch-chip ch-ephemeral-countdown ${readTriggeredAt !== undefined ? "triggered" : "unread"}`}
    data-testid="ephemeral-countdown"
    data-read-triggered={readTriggeredAt !== undefined ? "true" : "false"}
    data-expires-at={String(expiresAt)}
  >
    <Clock3 size={12} aria-hidden/>
    {t(readTriggeredAt !== undefined ? "chat.ephemeral.countdownRead" : "chat.ephemeral.countdownUnread", { remaining })}
  </span>;
}

export function MessageView(props: MessageProps) {
  const locale = useLocale();
  const { message, me } = props;
  // Matrix can deliver different edit events in the same millisecond.
  // A voice message keeps its player while its transcript arrives: what is playing goes on playing.
  const version = JSON.stringify([me, message.conversation, message.id, message.edited, message.voice ? "" : message.text, message.unavailable, message.removed, message.expiresAt, message.readTriggeredAt, locale]);
  return <MessageRow key={version} {...props} locale={locale}/>;
}

/** The language's name in the reader's language, or nothing where the page cannot name it. */
function languageName(tag: string | undefined, locale: string) {
  if (!tag) return undefined;
  try { return new Intl.DisplayNames([locale], { type: "language" }).of(tag); } catch { return undefined; }
}

/**
 * The text button under a translated message, as Google Chat's: it shows the original and names its language, then
 * the translation again. The reader's alone; nothing about it reaches the server.
 */
export function TranslationToggle({ from, original, onToggle }: { from?: string; original: boolean; onToggle(): void }) {
  const t = useT();
  const locale = useLocale();
  const language = languageName(from, locale);
  const label = original ? t("chat.showTranslation") : language ? t("chat.viewOriginalIn", { language }) : t("chat.viewOriginal");
  return <button type="button" className="ch-translation-toggle" onClick={onToggle}><Globe size={14}/>{label}</button>;
}

function MessageRow({ message, time, conversation, me, people, actions, compact, highlighted, meetReady, takeBack, canReedit, onReedit, stanceTarget, children, locale }: MessageProps & { locale: string }) {
  const t = useT();
  // A3's action and A5's automatic translation show their result the same way: in place of the text, with the
  // control under it that shows the original and the translation again (docs/ui/chat.md, "Translate").
  const [translation, setTranslation] = useState<Translation & { automatic?: true }>();
  const [asking, setAsking] = useState<"loading" | { error: string }>();
  const [original, setOriginal] = useState(false);
  // A voice message's words are behind "View transcript"; a translation beside words not shown would stand alone.
  const app = message.sender.kind === "app";
  const mine = !app && message.sender.id === me;
  const readable = Boolean(message.text && !message.voice && !message.unavailable && !message.removed && !message.notice);
  const canTranslate = Boolean(actions.translate && readable && !translation);
  const automatic = actions.automatic;
  useEffect(() => {
    if (!automatic || !readable || mine) {
      // Turned off: what it translated goes, and what the reader asked for by hand stays.
      setTranslation((shown) => shown?.automatic ? undefined : shown);
      return;
    }
    let live = true;
    // A refusal is told once for the conversation, not under each message (design/models.md, section 8).
    void automatic(message).then((found) => { if (live && found) setTranslation((shown) => shown ?? { ...found, automatic: true }); }, () => {});
    return () => { live = false; };
  // The row is made again when the message's text changes (MessageView's key), so this runs once for each version.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [automatic, readable]);
  async function translate() {
    if (!actions.translate || asking === "loading") return;
    setAsking("loading");
    try { setTranslation(await actions.translate(message)); setOriginal(false); setAsking(undefined); }
    catch (failure) { setAsking({ error: errorText(failure) }); }
  }
  const [reacting, setReacting] = useState(false);
  const effectiveTakeBack = takeBack ?? conversation.takeBack;
  const messageWindows = conversation.messageWindows;
  const nonMessageCard = Boolean(message.notice || message.approvalCard || message.meetingProposal);
  const recallDeadline = effectiveTakeBack?.mode === "recall" ? message.sentAt + effectiveTakeBack.windowMinutes * 60_000 : undefined;
  const editDeadline = messageWindows && messageWindows.editEnabled && messageWindows.editWindowMinutes > 0
    ? message.sentAt + messageWindows.editWindowMinutes * 60_000 : undefined;
  const deleteDeadline = messageWindows && messageWindows.deleteEnabled && messageWindows.deleteWindowMinutes > 0
    ? message.sentAt + messageWindows.deleteWindowMinutes * 60_000 : undefined;
  const [now, setNow] = useState(() => Date.now());
  const nextDeadline = [recallDeadline, editDeadline, deleteDeadline]
    .filter((deadline): deadline is number => deadline !== undefined && deadline >= now)
    .sort((left, right) => left - right)[0];
  useEffect(() => {
    if (nextDeadline === undefined || !mine || Boolean(message.removed) || nonMessageCard) return;
    const current = Date.now();
    const remaining = nextDeadline - current;
    if (remaining <= 0) {
      setNow(current);
      return;
    }
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(remaining + 250, 2_147_000_000));
    return () => window.clearTimeout(timer);
  }, [nextDeadline, mine, message.removed, nonMessageCard]);
  const refreshClock = () => {
    if (nextDeadline !== undefined) setNow(Date.now());
  };
  const names = (ids: string[]) => ids.map((id) => people.get(id)?.name ?? t("chat.someone")).join(", ");
  if (!app && message.notice?.kind === "call") return <CallCardView id={`message-${message.id}`} notice={message.notice} me={me} caller={message.notice.by === me ? t("chat.you") : names([message.notice.by])} time={time} ready={meetReady}/>;
  if (!app && message.notice) {
    return <div className="ch-notice" role="note" id={`message-${message.id}`} data-notice={message.notice.kind}>{noticeText(message.notice, names, t, (id) => people.get(id)?.name)}</div>;
  }
  const manager = conversation.kind === "space" && conversation.role === "manager";
  const removed = Boolean(message.removed);
  const isRecallNotice = message.removed?.kind === "recall" || (message.removed?.mode === "recall" && (message.removed.by === "manager" || message.removed.by === "administrator"));
  const isOwnRecall = message.removed?.kind === "recall" && isOwnMessageSender(message.sender, me);
  const recallExpired = recallDeadline !== undefined && now > recallDeadline;
  const recallReason = effectiveTakeBack?.mode === "recall" ? formatRecallReason(effectiveTakeBack.windowMinutes, t) : undefined;
  const editDisabledReason = messageWindows && !messageWindows.editEnabled
    ? t("chat.edit.disabled")
    : editDeadline !== undefined && now > editDeadline && messageWindows
      ? formatMessageWindowReason("edit", messageWindows.editWindowMinutes, t)
      : undefined;
  const deleteDisabledReason = conversation.kind === "ephemeral"
    ? undefined
    : messageWindows && !messageWindows.deleteEnabled
      ? t("chat.delete.disabled")
      : deleteDeadline !== undefined && now > deleteDeadline && messageWindows
        ? formatMessageWindowReason("delete", messageWindows.deleteWindowMinutes, t)
        : undefined;
  return <article className={`ch-message ${mine ? "own" : ""} ${compact ? "compact" : ""} ${highlighted ? "highlighted" : ""} ${removed ? "removed" : ""}`} id={`message-${message.id}`}
    tabIndex={removed ? undefined : 0} data-message={message.id} aria-label={t("chat.messageFrom", { name: message.sender.name, time })}
    onMouseEnter={refreshClock} onFocus={refreshClock}>
    <div className="ch-gutter">{compact ? <span className="ch-hover-time">{time}</span> : <Avatar person={message.sender}/>}</div>
    <div className="ch-body">
      {!compact && <div className="ch-head">
        <span className="ch-name"><AuthorName author={message.sender}/></span>
        {message.sender.kind === "person" && message.sender.external && <External/>}
        <time dateTime={new Date(message.sentAt).toISOString()}>{time}</time>
        {conversation.kind === "ephemeral" && message.expiresAt !== undefined && !removed && (
          <EphemeralCountdown expiresAt={message.expiresAt} readTriggeredAt={message.readTriggeredAt}/>
        )}
      </div>}
      {compact && conversation.kind === "ephemeral" && message.expiresAt !== undefined && !removed && (
        <div className="ch-head ch-head-ephemeral">
          <EphemeralCountdown expiresAt={message.expiresAt} readTriggeredAt={message.readTriggeredAt}/>
        </div>
      )}
      {removed ? (isRecallNotice ? <p className="ch-removed ch-recalled">
        <span>{removedNoticeText(message, me, t)}</span>
        {isOwnRecall && canReedit && onReedit && <button type="button" className="ch-reedit" onClick={() => onReedit(message)}>{t("chat.reedit")}</button>}
      </p> : <p className="ch-removed">{t("chat.messageRemoved")}</p>) : <>
        <div className={!app && !message.voice && !message.unavailable && (message.text || message.quote) ? "ch-bubble" : undefined}>
          {message.quote && <Quote quote={message.quote} conversation={conversation.id} me={me} link/>}
          {message.forwarded && <p className="ch-forward-origin">
            {t("chat.forward.origin", { conversation: message.forwarded.conversationName, author: message.forwarded.authorName,
              time: displayDate(message.forwarded.sentAt, locale, { dateStyle: "medium", timeStyle: "short" }) })}
            {message.forwarded.source && <> <a href={`#${chatRoute(message.forwarded.source)}`}>{t("chat.forward.original")}</a></>}
          </p>}
          {message.voice && !app ? <VoiceMessage message={message}/>
            : message.unavailable ? <p className="ch-removed">{t("chat.messageUnavailable")}</p>
            : app ? message.text && <div className="ch-text"><p dir="auto">{translation && !original ? translation.text : message.text}</p></div>
            : translation && !original ? <div lang={locale} dir="auto"><MessageText text={translation.text} mentions={translation.mentions} everyone={message.everyone} people={people} me={me}/></div>
            : message.text && <MessageText text={message.text} mentions={message.mentions} everyone={message.everyone} people={people} me={me}/>}
        </div>
        {translation && readable && <TranslationToggle from={translation.from} original={original} onToggle={() => setOriginal(!original)}/>}
        {asking && !translation && <div className="ch-translation">
          {asking === "loading" ? <p role="status">{t("chat.translating")}</p> : <p role="alert">{asking.error}</p>}
        </div>}
        {app && message.thread && message.task && <ThreadTaskStatus key={message.task.task} conversation={conversation.id} task={message.task} me={me} onCancel={(id) => actions.cancelTask(message, id)}/>}
        {message.edited && <span className="ch-edited">{t("chat.edited")}</span>}
        {/* The space agent's answer cites its files as cards, and a shared document it posts is shown as a card too, each opened under its reader's own access (AGH-210, AGH-243, CHAT-040). */}
        {message.files.filter((card) => !app || message.agentAnswer || card.shared).map((card) => <Card key={card.id} card={card} message={message}/>)}
        {message.agentAnswer && <AnswerFeedback message={message} conversation={conversation}/>}
        {message.todoReminder && <TodoReminderCardView card={message.todoReminder}/>}
        {message.approvalCard && <ApprovalCardView card={message.approvalCard} conversationId={conversation.id} messageId={message.id}/>}
        {message.meetingProposal && <MeetingProposalCard proposal={message.meetingProposal} conversation={conversation} me={me} people={people} meetReady={meetReady}/>}
        {message.poll && <PollCard poll={message.poll} conversation={conversation} me={me} people={people}/>}
        {message.survey && <SurveyCard survey={message.survey} conversation={conversation} me={me}/>}
        {(message.sender.kind !== "app" || message.sender.personalAgent || message.sender.organizationAgent) && message.meeting && <MeetingCardView meeting={message.meeting} ready={meetReady}/>}
        {message.reactions.length > 0 && <div className="ch-reactions">
          {message.reactions.map((reaction) => <button key={reaction.emoji} type="button" className={reaction.mine ? "mine" : ""} aria-pressed={reaction.mine}
            title={names(reaction.people)} aria-label={t("chat.reaction", { emoji: reaction.emoji, count: reaction.count })}
            onClick={() => actions.react(message, reaction.emoji, !reaction.mine)}>{reaction.emoji} <span>{reaction.count}</span></button>)}
        </div>}
        {stanceTarget && <DecisionStanceSlot target={stanceTarget}/>}
      </>}
      {children}
    </div>
    {!removed && <div className="ch-actions" role="toolbar" aria-label={t("chat.messageActions")}>
      {["👍", "❤️", "🎉"].map((emoji) => {
        const pressed = message.reactions.some((reaction) => reaction.emoji === emoji && reaction.mine);
        const label = t("chat.quickReaction", { emoji });
        return <button key={emoji} type="button" aria-label={label} title={label} aria-pressed={pressed}
          onClick={() => actions.react(message, emoji, !pressed)}>{emoji}</button>;
      })}
      <button type="button" aria-label={t("chat.addReaction")} title={t("chat.addReaction")} onClick={() => setReacting(!reacting)}><SmilePlus size={18}/></button>
      {canTranslate && <button type="button" disabled={asking === "loading"} aria-label={t("chat.translateMessage")} title={t("chat.translateMessage")}
        onClick={() => void translate()}><Globe size={18}/></button>}
      {actions.reply && <button type="button" aria-label={t("chat.replyInThread")} title={t("chat.replyInThread")} onClick={() => actions.reply!(message)}><Reply size={18}/></button>}
      {mine && actions.edit && !message.voice && (editDisabledReason
        ? <button type="button" disabled aria-label={t("chat.edit")} title={editDisabledReason} aria-description={editDisabledReason}><Pencil size={18}/></button>
        : <button type="button" aria-label={t("chat.edit")} title={t("chat.edit")} onClick={() => actions.edit!(message)}><Pencil size={18}/></button>)}
      {!nonMessageCard && actions.remove && (conversation.kind !== "ephemeral" && effectiveTakeBack?.mode === "recall" ? (
        mine ? (
          !deleteDisabledReason && !recallExpired
            ? <button type="button" aria-label={t("chat.recall")} title={t("chat.recall")} onClick={() => actions.remove!(message)}><Undo2 size={18}/></button>
            : manager
              ? <button type="button" aria-label={t("chat.remove")} title={t("chat.remove")} onClick={() => actions.remove!(message)}><Trash2 size={18}/></button>
              : <button type="button" disabled aria-label={t("chat.recall")} title={deleteDisabledReason ?? recallReason} aria-description={deleteDisabledReason ?? recallReason}><Undo2 size={18}/></button>
        ) : manager
          ? <button type="button" aria-label={t("chat.remove")} title={t("chat.remove")} onClick={() => actions.remove!(message)}><Trash2 size={18}/></button>
          : null
      ) : (
        mine ? (
          !deleteDisabledReason
            ? <button type="button" aria-label={t("chat.remove")} title={t("chat.remove")} onClick={() => actions.remove!(message)}><Trash2 size={18}/></button>
            : manager
              ? <button type="button" aria-label={t("chat.remove")} title={t("chat.remove")} onClick={() => actions.remove!(message)}><Trash2 size={18}/></button>
              : <button type="button" disabled aria-label={t("chat.remove")} title={deleteDisabledReason} aria-description={deleteDisabledReason}><Trash2 size={18}/></button>
        ) : manager
          ? <button type="button" aria-label={t("chat.remove")} title={t("chat.remove")} onClick={() => actions.remove!(message)}><Trash2 size={18}/></button>
          : null
      ))}
      {(actions.quote || actions.forward || actions.pin || actions.makeDecision || actions.proposeForDecision) && !message.unavailable && <Popover className="ch-forward-options" label={t("chat.moreOptions")} icon={<EllipsisVertical size={18}/>}>
        {actions.quote && <button type="button" onClick={() => actions.quote!(message)}><Reply size={18}/>{t("chat.quote.action")}</button>}
        {actions.forward && <button type="button" onClick={() => actions.forward!(message)}><Reply size={18} className="ch-forward-icon"/>{t("chat.forward.action")}</button>}
        {actions.pin && conversation.kind !== "self" && <button type="button" onClick={() => actions.pin!(message)}><Bookmark size={18}/>{t("chat.pin.action")}</button>}
        {actions.makeDecision && <button type="button" data-testid="chat-make-decision" onClick={() => actions.makeDecision!(message)}><ListChecks size={18}/>{t("chat.makeDecision")}</button>}
        {actions.proposeForDecision && <button type="button" data-testid="chat-propose-for-decision" onClick={() => actions.proposeForDecision!(message)}><ListChecks size={18}/>{t("chat.proposeForDecision")}</button>}
      </Popover>}
      {actions.copyLink && <button type="button" aria-label={t("chat.copyLink")} title={t("chat.copyLink")} onClick={() => actions.copyLink!(message)}><LinkIcon size={18}/></button>}
      {reacting && <EmojiPicker onPick={(emoji) => { setReacting(false); actions.react(message, emoji, true); }} onClose={() => setReacting(false)}/>}
    </div>}
  </article>;
}
