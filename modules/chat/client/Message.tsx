import { LazyHairlineStage } from "@open-workspace/client-core/atmosphere";
import { googleMeeting, workspaceMeeting } from "./meeting-link";
import { callCardState, chatRoute, isTaskMention, extractFirstOutsideUrl, DEFAULT_QUICK_REACTIONS, MESSAGE, TODO_REMINDER_EVENT, TODO_REMINDER_MESSAGE_PREFIX, describeHistory, type CallNotice, type ChatApprovalCard, type ChatAuthor, type ChatMessage, type ChatPerson, type ConversationAgent, type ConversationView, type FileCard, type Notice, type TakeBackPolicy, type TodoReminderCard } from "@open-workspace/chat-contracts";
import { MessageReceipt, Readers } from "./Receipts";
import { Quote } from "./Quote";
import { conversationHref, paneRoute, useHomePane } from "./home-pane";
import type { TranslatedMention } from "@open-workspace/core/translation";
import { routes } from "@open-workspace/core/api";
import type { ResolvedCard, ResolvedCardKind, ResolvedCardOk, ResourceLinkTarget } from "@open-workspace/core/resource-links";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { displayDate } from "@open-workspace/client-core/model";
import { withReturn } from "@open-workspace/core/navigation";
import { firstFace, type AgentFace, type AgentOwnerBadge, type FaceState } from "@open-workspace/core/agent-face";
import type { DirectoryCard } from "@open-workspace/core/people";
import { Avatar as PersonAvatar } from "@open-workspace/client-core/PersonAvatar";
import { AgentAvatar } from "@open-workspace/client-core/AgentAvatar";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { PersonChip, PersonName } from "@open-workspace/client-core/people/PersonCard";
import { ResourceCard } from "@open-workspace/client-core/ResourceCard";
import { DRIVE_FILE_TYPE, DRIVE_FOLDER_TYPE, isDriveFileCardType } from "@open-workspace/client-core/resource-links";
import { errorText, ProductIcon } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Bookmark, Check, CircleCheck, CirclePause, Clock3, EllipsisVertical, Globe, Headphones, Link as LinkIcon, MarkChatUnread, MessageCircleReply, MoveToInbox, Pencil, Pin, Play, RefreshCw, Reply, SmilePlus, Star, StarFilled, Trash2, Undo2, Users, Video } from "@open-workspace/client-core/ui/icons";
import { viewerFor } from "@open-workspace/client-core/uploads";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { chatApi } from "./api";
import { EmojiGlyph, isSingleEmoji } from "./AnimatedEmoji";
import { EmojiPicker } from "@open-workspace/client-core/ui/EmojiPicker";
import { FileCardAccess } from "./FileCardAccess";
import { ImageLightbox, InlineVideoCard } from "./MediaViewer";
import { clock } from "./recording";
import { MessageText } from "./Text";
import { ThreadTaskStatus } from "./Task";
import { formatMeetingRange, MeetingProposalCard } from "./SpaceMeeting";
import { SpaceTaskCard } from "./SpaceTaskCard";
import { PollCard } from "./SpacePolls";
import { SurveyCard } from "./SpaceSurveys";
import { OutsideLinkPreviewCard } from "./OutsideLinkPreviewCard";

/*
 * One message as Google Chat draws it: the picture and name of who wrote it, the time, the text, the files as cards,
 * reactions, and under a message of the main timeline its thread: how many replies, who replied, how many are unread
 * by this reader (CHAT-021). A removed message leaves "Message removed" so that its thread stays readable (CHAT-012).
 */

/** The space has its own face. Only personal and organization agents carry an owner badge. */
export function agentPortrait(agent: ConversationAgent) {
  if (agent.kind === "space") return { face: agent.face ?? firstFace(agent.id) };
  if (agent.kind === "organization") return { face: agent.face, organizationAgent: true, owner: agent.owner };
  const owner: AgentOwnerBadge = agent.owner ?? {
    kind: "person", ...(agent.of && { id: agent.of.id, name: agent.of.name, picture: agent.of.picture }),
  };
  return { face: agent.face, personalAgent: true, owner };
}

export function Avatar({ person, size = 32, state, plain, embedded = true }: {
  plain?: boolean;
  embedded?: boolean;
  person: ChatPerson & { kind?: string; face?: AgentFace; owner?: AgentOwnerBadge; personalAgent?: boolean; organizationAgent?: boolean; of?: string };
  size?: number;
  state?: FaceState;
}) {
  const isAgentKind = person.kind === "app" || person.kind === "agent" || person.kind === "organizationAgent";
  if (!plain && !isAgentKind) {
    return <PersonName id={person.id} entry={person} label={person.name} fallbackCard={personCardOf(person)} defer embedded={embedded}>
      <Avatar plain person={person} size={size} state={state}/>
    </PersonName>;
  }
  if (isAgentKind && (person.face || person.personalAgent || person.organizationAgent || person.owner)) {
    const resolvedOwner: AgentOwnerBadge | undefined = person.owner
      ?? (person.organizationAgent || person.kind === "organizationAgent"
        ? { kind: "organization" }
        : person.personalAgent && person.of
          ? { kind: "person", name: person.of }
          : undefined);
    return <AgentAvatar agentId={person.id} agentName={person.name} face={person.face} state={state} size={size} owner={resolvedOwner}/>;
  }
  const departed = person.state === "departed" || person.state === "erased";
  const erased = person.state === "erased";
  if (!departed && !isAgentKind) return <PersonAvatar user={person} size={size} className="ch-avatar"/>;
  if (!erased && person.kind !== "app" && person.picture) {
    return <img className={`ch-avatar${departed ? " departed" : ""}`} src={person.picture} alt="" width={size} height={size} data-member-state={person.state}/>;
  }
  return <span className={`ch-avatar${departed ? " departed" : ""}`} style={{ width: size, height: size, fontSize: Math.round(size * .45) }} aria-hidden data-member-state={person.state}>
    {erased ? <Users size={Math.max(12, Math.round(size * 0.55))}/> : [...(person.name.trim() || "?")][0].toUpperCase()}
  </span>;
}

export function AuthorName({ author }: { author: ChatAuthor }) {
  const t = useT();
  // A person's agent says that it is one wherever it writes (WSA-031, AGH-210): the "AI" mark always, and whose it is
  // where its person is still known to the reader; a past message of one who left keeps the mark.
  if (author.kind === "app" && author.spaceAgent) return <>{author.name}<span className="ch-app-label" data-testid="chat-ai-badge">{t("chat.spaceAgent.dedicated")}</span></>;
  if (author.kind === "app" && author.personalAgent) {
    return <>{author.name}<span className="ch-app-label ch-agent-mark" data-testid="chat-ai-badge" title={t("chat.spaceAgent.markMeans")}>{t("chat.spaceAgent.mark")}</span>
      {author.of && <span className="ch-agent-of">{t("chat.spaceAgent.of", { person: author.of })}</span>}</>;
  }
  if (author.kind === "person" && author.state === "erased") {
    return <>{t("chat.deletedUser")}</>;
  }
  return <>{author.name}{author.kind === "app" && !author.platform && !author.personalAgent && <span className="ch-app-label" data-testid={author.organizationAgent ? "chat-ai-badge" : undefined}>{t(author.organizationAgent ? "chat.organizationAgent" : "chat.appLabel")}</span>}</>;
}

/** Builds a DirectoryCard fallback for a Chat person so PersonCard opens cleanly even before or without directory indexing (OFF2). */
export function personCardOf(person: ChatPerson): DirectoryCard {
  return {
    kind: "person",
    id: person.id,
    name: person.name,
    ...(person.email ? { email: person.email } : {}),
    ...(person.picture ? { picture: person.picture } : {}),
    ...(person.external ? { guest: true as const } : {}),
    ...(person.state ? { memberState: person.state } : {}),
  };
}

/** Builds a DirectoryCard fallback for a Chat message sender so PersonCard opens cleanly even without Copilot directory indexing (OFF2). */
function senderCardOf(sender: ChatAuthor): DirectoryCard | undefined {
  if (sender.kind === "person") return personCardOf(sender);
  if (sender.personalAgent || sender.organizationAgent || sender.spaceAgent) {
    return {
      kind: "agent",
      id: sender.id,
      name: sender.name,
      ...(sender.organizationAgent ? { organizationAgent: true as const } : {}),
      ...(sender.owner?.kind === "person" && sender.owner.id ? { of: sender.owner.id } : {}),
      ...(sender.owner?.kind === "person" && sender.owner.name ? { ofName: sender.owner.name } : sender.of ? { ofName: sender.of } : {}),
      ...(sender.owner?.kind === "person" && sender.owner.picture ? { ofPicture: sender.owner.picture } : {}),
      ...(sender.owner?.kind === "person" && sender.owner.state ? { ofState: sender.owner.state } : {}),
      ...(sender.face ? { face: sender.face } : {}),
    };
  }
  return undefined;
}

export function External() {
  const t = useT();
  return <span className="ch-chip external" title={t("chat.externalMeans")}>{t("chat.external")}</span>;
}

/** The way back from a file or resource link to the message that sent it (CHAT-043, CHAT-134). */
function fileLink(message: ChatMessage, file: string, inHome: boolean, target?: ResourceLinkTarget, type = DRIVE_FILE_TYPE) {
  const route = paneRoute(chatRoute({ conversation: message.conversation, thread: message.thread, message: message.id }), inHome);
  const params = new URLSearchParams();
  if (target?.range) params.set("range", target.range);
  if (target?.slide) params.set("slide", target.slide);
  if (target?.heading) params.set("heading", target.heading);
  const query = params.toString();
  const basePath = type === DRIVE_FOLDER_TYPE
    ? `/drive/folder/${encodeURIComponent(file)}`
    : `/file/${encodeURIComponent(file)}`;
  const withTarget = query ? `${basePath}?${query}` : basePath;
  return `#${withReturn(withTarget, { route, label: message.thread ? "thread" : "conversation" })}`;
}

function cardFromFile(file: FileCard): ResolvedCard {
  const ref = { workspace: "", type: DRIVE_FILE_TYPE, id: file.id };
  if (file.card) {
    if (file.card.state === "ok" && file.kind === "upload" && !file.card.cover && viewerFor({ name: file.name ?? "", mediaType: file.mediaType }) === "image") {
      return { ...file.card, cover: { image: routes.fileContent(file.id) } };
    }
    return file.card;
  }
  if (file.state === "restricted") return { ref, state: "restricted" };
  if (file.state === "deleted") return { ref, state: "deleted" };
  if (file.state === "trashed") return { ref, state: "trashed", ...(file.name ? { name: file.name } : {}) };
  const image = file.kind === "upload" && viewerFor({ name: file.name ?? "", mediaType: file.mediaType }) === "image";
  const kind = (file.kind ?? "upload") as ResolvedCardKind;
  return {
    ref,
    state: "ok",
    kind,
    name: file.name ?? "",
    ...(image ? { cover: { image: routes.fileContent(file.id) } } : {}),
    owner: { id: "", name: "", isCaller: false },
    activity: { savedAt: 0 },
    reader: { role: file.shared ?? "viewer", canShare: Boolean(file.canShare), canManage: false },
    ...(file.shared ? { grant: { to: "conversation", role: file.shared } } : {}),
    summarize: false,
  };
}

export function MessageResourceCard({
  card,
  message,
  conversation,
  me,
  aiDisclosure,
}: {
  card: ResolvedCard;
  message: ChatMessage;
  conversation?: ConversationView;
  me?: string;
  aiDisclosure?: FileCard["aiDisclosure"];
}) {
  const t = useT();
  const [live, setLive] = useState<ResolvedCard>(card);
  useEffect(() => setLive(card), [card]);
  const inHome = useHomePane();
  let href = live.url;
  if (isDriveFileCardType(live.ref.type) || live.ref.type === DRIVE_FOLDER_TYPE) {
    href = fileLink(message, live.ref.id, inHome, live.target, live.ref.type);
  } else if (inHome && live.state === "ok" && live.kind === "message" && live.target?.params?.conversation) {
    const conversation = live.target.params.conversation;
    if (live.ref.type === "chat.thread") href = conversationHref({ conversation, thread: live.ref.id }, inHome);
    else if (live.ref.type === MESSAGE) href = conversationHref({ conversation, thread: live.target.thread, message: live.ref.id }, inHome);
  }
  if (live.state === "ok" && live.kind === "meeting" && live.url && workspaceMeeting(live.url)) {
    return <MeetingCardView meeting={{ link: live.url }} ready/>;
  }
  const accessControl = live.state === "ok" && (isDriveFileCardType(live.ref.type) || live.ref.type === DRIVE_FOLDER_TYPE) && conversation && me !== undefined
    ? <FileCardAccess card={live as ResolvedCardOk} conversation={conversation} me={me} onCardUpdated={setLive}/>
    : undefined;
  return (
    <div className="ch-rc-wrap" onClick={(event) => event.stopPropagation()}>
      <ResourceCard card={live} href={href} openInNewTab={isDriveFileCardType(live.ref.type)} accessControl={accessControl}/>
      {aiDisclosure?.containsAiGenerated && (
        <span className="ch-chip ch-ai-disclosure" data-testid="chat-attachment-ai-badge" title={t("chat.aiDisclosure.fileMeans")}>
          {t("chat.aiDisclosure.containsAi")}
        </span>
      )}
    </div>
  );
}

/**
 * Renders an uploaded media attachment (image with in-chat lightbox or video with click-to-play 206 Range streaming;
 * CHAT-043, CHAT-152), or falls back to the unified LK3 ResourceCard for documents, non-media uploads, and restricted/
 * trashed/deleted states so unauthorized readers never learn the filename or fetch media bytes.
 */
function MediaAttachmentCard({ card, message, conversation, me, viewer }: { card: FileCard; message: ChatMessage; conversation?: ConversationView; me?: string; viewer: "image" | "video" }) {
  const t = useT();
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [live, setLive] = useState<ResolvedCard>(() => cardFromFile(card));
  useEffect(() => setLive(cardFromFile(card)), [card]);
  const imageTriggerRef = useRef<HTMLButtonElement>(null);
  const image = viewer === "image";
  const video = viewer === "video";
  const inHome = useHomePane();
  const driveHref = fileLink(message, card.id, inHome);
  const name = card.name ?? "";
  return <div className={`ch-card ${card.shared ? "shared" : ""} ${image ? "ch-card-image" : ""} ${video ? "ch-card-video" : ""}`} role="group" aria-label={t("chat.fileCard", { name })}>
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
    {video && message.clip && <p className="ch-clip-label"><Video size={16} aria-hidden="true"/>{t("chat.video.label", { time: clock(message.clip.seconds) })}</p>}
    {video && <InlineVideoCard card={card} driveHref={driveHref}/>}
    {card.aiDisclosure?.containsAiGenerated && <span className="ch-chip ch-ai-disclosure" data-testid="chat-attachment-ai-badge" title={t("chat.aiDisclosure.fileMeans")}>{t("chat.aiDisclosure.containsAi")}</span>}
    {live.state === "ok" && conversation && me !== undefined && (
      <div className="ch-media-access" onClick={(event) => event.stopPropagation()}>
        <FileCardAccess card={live as ResolvedCardOk} conversation={conversation} me={me} onCardUpdated={setLive}/>
      </div>
    )}
    {lightboxOpen && image && <ImageLightbox name={name} src={routes.fileContent(card.id)} driveHref={driveHref} triggerRef={imageTriggerRef} onClose={() => setLightboxOpen(false)}/>}
  </div>;
}

export function Card({ card, message, conversation, me }: { card: FileCard; message: ChatMessage; conversation?: ConversationView; me?: string }) {
  if (card.state === "ok" && card.kind === "upload") {
    const viewer = viewerFor({ name: card.name ?? "", mediaType: card.mediaType });
    if (viewer === "image" || viewer === "video") {
      return <MediaAttachmentCard card={card} message={message} conversation={conversation} me={me} viewer={viewer}/>;
    }
  }
  return <MessageResourceCard card={cardFromFile(card)} message={message} conversation={conversation} me={me} aiDisclosure={card.aiDisclosure}/>;
}

/**
 * A call started from the conversation (RTC-014), as Google Chat draws one: who started it and when on a line of its
 * own, then a small card with what became of the call, and Join while it rings or runs. Keep the Meet address usable in another tab.
 */
export function CallCardView({ id, notice, me, caller, time, ready, openCall }: { id: string; notice: CallNotice; me: string; caller: string; time: string; ready: boolean; openCall?(call: string): void }) {
  const t = useT();
  const huddle = notice.mode === "huddle";
  const state = callCardState(notice, me);
  const open = notice.endedAt === undefined;
  const href = `#/meet/call/${encodeURIComponent(notice.call)}`;
  const missed = !huddle && (state === "missed" || state === "noAnswer" || state === "cancelled");
  const minutes = notice.startedAt !== undefined && notice.endedAt !== undefined ? Math.round((notice.endedAt - notice.startedAt) / 60_000) : undefined;
  return <div className="ch-call" role="group" id={id} aria-label={t(huddle ? "chat.huddle.card" : "chat.call.card")} data-state={huddle ? (open ? "active" : "ended") : state}>
    <div className="ch-call-head"><span>{caller}</span><time>{time}</time>{!huddle && minutes !== undefined && <span className="ch-call-length">{t("chat.call.lasted", { minutes })}</span>}</div>
    <div className={`ch-call-card ${missed ? "missed" : ""}`}>
      {huddle ? <>
        <Headphones size={24} aria-hidden/>
        <span className="ch-huddle-info">
          <strong>{t(open ? "chat.huddle.started" : "chat.huddle.ended")}</strong>
          {open && <small dir="ltr">{new URL(href, location.href).href}</small>}
        </span>
      </> : <><Video size={24} aria-hidden/><strong>{t(`chat.call.${state}`)}</strong></>}
      {open && (ready ? <a className="ch-call-join" href={href} onClick={event => {
        if (!openCall || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        openCall(notice.call);
      }}>{t("chat.join")}</a>
        : <span className="ch-call-join disabled" title={t("chat.meetingWaits")}>{t("chat.join")}</span>)}
    </div>
  </div>;
}

export function MeetingCardView({ meeting, ready }: { meeting: NonNullable<ChatMessage["meeting"]>; ready: boolean }) {
  const t = useT();
  const locale = useLocale();
  const rich = Boolean(meeting.start || meeting.agenda);
  const external = googleMeeting(meeting.link);
  if (!rich && meeting.link && (external || (ready && workspaceMeeting(meeting.link)))) {
    return <div className="ch-meet-invite" role="group" aria-label={t("chat.meeting")}>
      <a href={meeting.link} target={external ? "_blank" : undefined} rel="noopener noreferrer">
        <div className="ch-meet-art" aria-hidden="true"><LazyHairlineStage variant="meet-empty" frameless alive/></div>
        <span><Video size={20} filled/>{t("chat.meeting.joinVideo")}</span>
      </a>
    </div>;
  }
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

/** A public post can reach the thread before the worker has recorded its reminder. */
function PendingTodoReminder({ conversation, message }: { conversation: string; message: string }) {
  const [card, setCard] = useState<TodoReminderCard>();
  const version = useRef(0);
  const refresh = useCallback(async () => {
    const reading = ++version.current;
    const fresh = await chatApi.message(conversation, message).catch(() => undefined);
    if (reading === version.current) setCard(fresh?.todoReminder);
  }, [conversation, message]);

  useLiveEvents([TODO_REMINDER_EVENT], (event) => {
    const data = event.data as { conversation?: string; message?: string };
    if (data.conversation === conversation && data.message === message) void refresh();
  }, () => { setCard(undefined); void refresh(); });
  useEffect(() => {
    // The event may already have arrived while the thread's first page was in flight.
    void refresh();
    return () => { ++version.current; };
  }, [refresh]);
  return card ? <TodoReminderCardView card={card}/> : null;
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
      <small><PersonChip id={card.owner.id} name={card.owner.name} size={20}/>{card.due ? ` · ${card.due}` : ""}</small>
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
      <small><PersonChip name={live.requesterName} size={20}/> · {live.summary}</small>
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
      const agent = notice.agent.kind === "space" ? t("chat.notice.agentName", { agent: notice.agent.name, whose: t("chat.spaceAgent.dedicated") })
        : notice.agent.kind === "organization" ? t("chat.notice.agentName", { agent: notice.agent.name, whose: t("chat.spaceAgent.organization") })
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
    case "avatar": return t(notice.action === "set" ? "chat.notice.avatarSet" : "chat.notice.avatarCleared", { by: names([notice.by]) });
    case "call": return t("chat.notice.call", { name: names([notice.by]) });
  }
}
export { describeHistory };

/** A message as its reader reads it in their language: the text, the language it was written in, its mentions there. */
export interface Translation { text: string; from?: string; mentions: TranslatedMention[] }

export interface MessageActions {
  openCall?(call: string): void;
  /** Translates the message by hand for its reader, where a translator is offered (CHAT-016). */
  translate?(message: ChatMessage): Promise<Translation>;
  /** Its translation for a reader who turned automatic translation on; nothing when it reads as written. */
  automatic?(message: ChatMessage): Promise<Translation | undefined>;
  /** The caller's three recent quick-reaction emoji (CHAT-139). */
  quickReactions?: readonly string[];
  onQuickReactionUnavailable?(emoji: string): void;
  react(message: ChatMessage, emoji: string, on: boolean): void;
  reply?(message: ChatMessage): void;
  edit?(message: ChatMessage): void;
  remove?(message: ChatMessage): void;
  cancelTask(message: ChatMessage, task: string): Promise<void>;
  quote?(message: ChatMessage): void;
  forward?(message: ChatMessage): void;
  markUnread?(message: ChatMessage): void;
  toggleStar?(message: ChatMessage): void;
  pin?(message: ChatMessage): void;
  toInbox?(message: ChatMessage): void;
  toTask?(message: ChatMessage): void;
  useAsEvidence?(message: ChatMessage): void;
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

export type DisplayMessage = ChatMessage & { delivery?: "sending" | { retry(): void } };

interface MessageProps {
  message: DisplayMessage; time: string; conversation: ConversationView; me: string; people: Map<string, ChatPerson>; actions: MessageActions;
  compact?: boolean; highlighted?: boolean; meetReady: boolean; takeBack?: TakeBackPolicy; canReedit?: boolean; onReedit?: (message: ChatMessage) => void;
  children?: ReactNode;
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
    <Clock3 size={14} aria-hidden/>
    {t(readTriggeredAt !== undefined ? "chat.ephemeral.countdownRead" : "chat.ephemeral.countdownUnread", { remaining })}
  </span>;
}

export function MessageView(props: MessageProps) {
  const locale = useLocale();
  const { message, me } = props;
  const t = useT();
  const [revealed, setRevealed] = useState<string>();
  if (!message.notice && !message.removed && message.sender.kind === "person"
      && props.conversation.blockedSenders?.includes(message.sender.id) && revealed !== message.id) {
    return <article className="ch-readonly-banner" id={`message-${message.id}`} data-message={message.id}>
      {t("chat.dm.hiddenPost")} <Button size="sm" onClick={() => setRevealed(message.id)}>{t("chat.dm.showPost")}</Button>
    </article>;
  }
  // Matrix can deliver different edit events in the same millisecond.
  // A voice message keeps its player while its transcript arrives: what is playing goes on playing.
  const version = JSON.stringify([me, message.conversation, message.id, message.edited, message.voice ? "" : message.text, message.unavailable, message.removed, locale]);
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

// Like the emoji picker, the menu stays in the message's focus order but paints above the scrolling timeline.
function positionMoreMenu(menu: HTMLDivElement, trigger: HTMLButtonElement, close: () => void) {
  menu.showPopover?.();
  const viewport = window.visualViewport;
  function position() {
    const anchor = trigger.getBoundingClientRect();
    const left = (viewport?.offsetLeft ?? 0) + 8;
    const top = (viewport?.offsetTop ?? 0) + 8;
    const right = left + (viewport?.width ?? window.innerWidth) - 16;
    const bottom = top + (viewport?.height ?? window.innerHeight) - 16;
    const above = anchor.top - 4 - top;
    const below = bottom - anchor.bottom - 4;
    const flip = below < menu.scrollHeight + 2 && above > below;
    menu.style.maxHeight = `${flip ? above : below}px`;
    const style = getComputedStyle(menu);
    const alignEnd = style.getPropertyValue("--ch-more-align").trim() === "end";
    const x = alignEnd === (style.direction === "rtl") ? anchor.left : anchor.right - menu.offsetWidth;
    menu.style.left = `${Math.max(left, Math.min(x, right - menu.offsetWidth))}px`;
    menu.style.top = `${flip ? anchor.top - 4 - menu.offsetHeight : anchor.bottom + 4}px`;
  }
  position();
  const visibility = new IntersectionObserver(([entry]) => { if (!entry.isIntersecting) close(); });
  visibility.observe(trigger);
  window.addEventListener("scroll", position, true);
  window.addEventListener("resize", position);
  viewport?.addEventListener("resize", position);
  viewport?.addEventListener("scroll", position);
  return () => {
    visibility.disconnect();
    window.removeEventListener("scroll", position, true);
    window.removeEventListener("resize", position);
    viewport?.removeEventListener("resize", position);
    viewport?.removeEventListener("scroll", position);
  };
}

function MessageRow({ message, time, conversation, me, people, actions, compact, highlighted, meetReady, takeBack, canReedit, onReedit, children, locale }: MessageProps & { locale: string }) {
  const t = useT();
  const inHome = useHomePane();
  // A3's action and A5's automatic translation show their result the same way: in place of the text, with the
  // control under it that shows the original and the translation again (docs/ui/chat.md, "Translate").
  const [translation, setTranslation] = useState<Translation & { automatic?: true }>();
  const [asking, setAsking] = useState<"loading" | { error: string }>();
  const [original, setOriginal] = useState(false);
  // A voice message's words are behind "View transcript"; a translation beside words not shown would stand alone.
  const app = message.sender.kind === "app";
  const pendingTodoReminder = !message.todoReminder && conversation.kind === "space" && message.sender.kind === "app"
    && (message.sender.personalAgent || message.sender.organizationAgent || message.sender.spaceAgent) && message.id.startsWith(TODO_REMINDER_MESSAGE_PREFIX);
  const mine = !app && message.sender.id === me;
  const taskLink = conversation.kind === "space" && !app && !message.quote && !message.forwarded && !message.voice && !message.files.length
    && isTaskMention(message, message.links) ? message.links?.[0] : undefined;
  const readable = Boolean(!taskLink && message.text && !message.voice && !message.unavailable && !message.removed && !message.notice);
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
  const emojiTrigger = useRef<HTMLButtonElement>(null);
  const [reacting, setReacting] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [readersOpen, setReadersOpen] = useState(false);
  const { delivery } = message;
  const removed = Boolean(message.removed);
  const interactive = !delivery && !removed;
  const group = conversation.kind === "group" || conversation.kind === "space";
  const receipts = conversation.receiptsAvailable !== false && !message.unavailable && !message.notice && !removed;
  let marker: ReactNode;
  if (delivery === "sending") {
    marker = <span className="ch-receipt" data-group={group} aria-hidden>
      <span className="ch-receipt-ring ch-spin"/>
    </span>;
  } else if (delivery) {
    // Material refresh fills two thirds of its viewBox, so the arrow matches the 16px or 20px ring.
    marker = <button type="button" className="ch-receipt ch-retry" data-group={group} aria-label={t("chat.retry")} title={t("chat.retry")} onClick={delivery.retry}>
      <RefreshCw size={group ? 30 : 24} aria-hidden/>
    </button>;
  } else if (receipts && mine && (group || conversation.kind === "direct")) {
    marker = <MessageReceipt message={message} direct={!group} open={() => setReadersOpen(true)}/>;
  }
  const hasBubble = !taskLink && Boolean(message.text || message.quote || message.voice);
  const [sheetOpen, setSheetOpen] = useState(false);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const longPressTimer = useRef<number | undefined>(undefined);
  const longPressOrigin = useRef<{ x: number; y: number } | undefined>(undefined);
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
  useEffect(() => () => { if (longPressTimer.current !== undefined) window.clearTimeout(longPressTimer.current); }, []);
  useLayoutEffect(() => {
    if (!moreOpen || !moreMenuRef.current || !moreTriggerRef.current) return;
    return positionMoreMenu(moreMenuRef.current, moreTriggerRef.current, () => setMoreOpen(false));
  }, [moreOpen]);
  useEffect(() => {
    if (!moreOpen) return;
    const focusFirst = window.requestAnimationFrame(() => {
      // A keyboard user may already have moved from the trigger to a specific action.
      if (moreMenuRef.current?.contains(document.activeElement)) return;
      const items = moreMenuRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)');
      items?.[0]?.focus({ preventScroll: true });
    });
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (moreMenuRef.current?.contains(target) || moreTriggerRef.current?.contains(target)) return;
      setMoreOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMoreOpen(false);
        moreTriggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(focusFirst);
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [moreOpen]);
  useEffect(() => {
    if (!sheetOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setSheetOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [sheetOpen]);
  const refreshClock = () => {
    if (nextDeadline !== undefined && Date.now() > nextDeadline) setNow(Date.now());
  };
  const names = (ids: string[]) => ids.map((id) => people.get(id)?.name ?? t("chat.someone")).join(", ");
  if (!app && message.notice?.kind === "call") return <CallCardView id={`message-${message.id}`} notice={message.notice} me={me} caller={message.notice.by === me ? t("chat.you") : names([message.notice.by])} time={time} ready={meetReady} openCall={actions.openCall}/>;
  if (!app && message.notice) {
    return <div className="ch-notice" role="note" id={`message-${message.id}`} data-notice={message.notice.kind}>{noticeText(message.notice, names, t, (id) => people.get(id)?.name)}</div>;
  }
  const manager = conversation.kind === "space" && conversation.role === "manager";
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
  const quickEmojis = actions.quickReactions?.length ? actions.quickReactions.slice(0, 3) : [...DEFAULT_QUICK_REACTIONS];
  const canEdit = Boolean(!taskLink && mine && actions.edit && !message.voice && !message.unavailable);

  type MoreItem = {
    key: string;
    label: string;
    icon: ReactNode;
    onSelect?: () => void;
    disabled?: boolean;
    reason?: string;
    danger?: boolean;
    testId?: string;
  };
  const replyActions: MoreItem[] = [];
  if (actions.reply) {
    replyActions.push({ key: "replyInThread", label: t("chat.replyInThread"), icon: <MessageCircleReply size={18}/>, onSelect: () => actions.reply!(message) });
  }
  if (actions.quote && !message.unavailable) {
    replyActions.push({ key: "quote", label: t("chat.quote.action"), icon: <Reply size={18}/>, onSelect: () => actions.quote!(message) });
  }

  const group1: MoreItem[] = [];
  if (actions.forward && !message.unavailable) {
    group1.push({ key: "forward", label: t("chat.forward.action"), icon: <Reply size={18} className="ch-forward-icon"/>, onSelect: () => actions.forward!(message) });
  }

  const group2: MoreItem[] = [];
  if (group && receipts && !mine) {
    group2.push({ key: "readers", label: t("chat.receipts.show"), icon: <Users size={18}/>, onSelect: () => setReadersOpen(true) });
  }
  if (actions.markUnread) {
    group2.push({ key: "markUnread", label: t("chat.markAsUnread"), icon: <MarkChatUnread size={18}/>, onSelect: () => actions.markUnread!(message) });
  }
  if (actions.toggleStar) {
    group2.push({
      key: "star",
      label: message.starred ? t("chat.message.unstar") : t("chat.message.star"),
      icon: message.starred ? <StarFilled size={18}/> : <Star size={18}/>,
      onSelect: () => actions.toggleStar!(message),
    });
  }
  if (actions.pin && conversation.kind !== "self" && !message.unavailable) {
    group2.push({ key: "pin", label: t("chat.pin.action"), icon: <Pin size={18}/>, onSelect: () => actions.pin!(message) });
  }
  if (actions.toInbox && !message.unavailable) {
    group2.push({ key: "toInbox", label: t("chat.forwardToInbox"), icon: <MoveToInbox size={18}/>, onSelect: () => actions.toInbox!(message) });
  }
  if (actions.toTask && !taskLink && !message.unavailable) {
    group2.push({ key: "toTask", label: t("chat.addToTasks"), icon: <CircleCheck size={18}/>, onSelect: () => actions.toTask!(message) });
  }
  if (actions.copyLink) {
    group2.push({ key: "copyLink", label: t("chat.copyLink"), icon: <LinkIcon size={18}/>, onSelect: () => actions.copyLink!(message) });
  }
  if (canTranslate) {
    group2.push({ key: "translate", label: t("chat.translateMessage"), icon: <Globe size={18}/>, disabled: asking === "loading", onSelect: () => void translate() });
  }
  if (actions.useAsEvidence && !message.unavailable && !message.removed && !message.ephemeral && message.expiresAt === undefined && message.text.trim()) {
    group2.push({ key: "useAsEvidence", label: t("chat.useAsEvidence"), icon: <Bookmark size={18}/>, testId: "chat-use-as-evidence", onSelect: () => actions.useAsEvidence!(message) });
  }

  const group3: MoreItem[] = [];
  if (!nonMessageCard && actions.remove) {
    if (conversation.kind !== "ephemeral" && effectiveTakeBack?.mode === "recall") {
      if (mine) {
        if (!deleteDisabledReason && !recallExpired) {
          group3.push({ key: "recall", label: t("chat.recall"), icon: <Undo2 size={18}/>, danger: true, onSelect: () => actions.remove!(message) });
        } else if (manager) {
          group3.push({ key: "delete", label: t("chat.deleteMessage"), icon: <Trash2 size={18}/>, danger: true, onSelect: () => actions.remove!(message) });
        } else {
          group3.push({ key: "recallDisabled", label: t("chat.recall"), icon: <Undo2 size={18}/>, disabled: true, reason: deleteDisabledReason ?? recallReason });
        }
      } else if (manager) {
        group3.push({ key: "delete", label: t("chat.deleteMessage"), icon: <Trash2 size={18}/>, danger: true, onSelect: () => actions.remove!(message) });
      }
    } else if (mine) {
      if (!deleteDisabledReason) {
        group3.push({ key: "delete", label: t("chat.deleteMessage"), icon: <Trash2 size={18}/>, danger: true, onSelect: () => actions.remove!(message) });
      } else if (manager) {
        group3.push({ key: "delete", label: t("chat.deleteMessage"), icon: <Trash2 size={18}/>, danger: true, onSelect: () => actions.remove!(message) });
      } else {
        group3.push({ key: "deleteDisabled", label: t("chat.deleteMessage"), icon: <Trash2 size={18}/>, disabled: true, reason: deleteDisabledReason });
      }
    } else if (manager) {
      group3.push({ key: "delete", label: t("chat.deleteMessage"), icon: <Trash2 size={18}/>, danger: true, onSelect: () => actions.remove!(message) });
    }
  }
  const actionGroups = (first: MoreItem[]) => [first, group2, group3].filter((group) => group.length > 0);
  const moreGroups = actionGroups(group1);

  function handleMoreMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const items = Array.from(moreMenuRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)') ?? []);
    if (!items.length) return;
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(currentIndex + 1 + items.length) % items.length].focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(currentIndex - 1 + items.length) % items.length].focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0].focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1].focus();
    } else if (event.key === "Tab") {
      setMoreOpen(false);
    }
  }

  function clearLongPress() {
    if (longPressTimer.current !== undefined) {
      window.clearTimeout(longPressTimer.current);
      longPressTimer.current = undefined;
    }
    longPressOrigin.current = undefined;
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLElement>) {
    if (!interactive || !(event.target as Element).closest("[data-message-content]")) return;
    if (event.pointerType === "mouse" && !(window.matchMedia?.("(max-width: 600px)").matches)) return;
    if ((event.target as HTMLElement | null)?.closest("button, a, input, textarea, [role='menu'], [role='dialog']")) return;
    clearLongPress();
    longPressOrigin.current = { x: event.clientX, y: event.clientY };
    longPressTimer.current = window.setTimeout(() => {
      longPressTimer.current = undefined;
      refreshClock();
      setSheetOpen(true);
    }, 450);
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLElement>) {
    if (!longPressOrigin.current) return;
    const dx = event.clientX - longPressOrigin.current.x;
    const dy = event.clientY - longPressOrigin.current.y;
    if (dx * dx + dy * dy > 100) clearLongPress();
  }
  const senderDisplayName = message.sender.kind === "person" && message.sender.state === "erased"
    ? t("chat.deletedUser")
    : message.sender.name;
  const senderCard = senderCardOf(message.sender);
  const clickableSender = Boolean(senderCard);
  const files = message.files.filter(card => !app || message.agentAnswer || card.shared);
  const outside = !app && !message.meeting && !conversation.encrypted && conversation.kind !== "ephemeral" && message.text?.includes("https://meet.google.com/")
    ? extractFirstOutsideUrl(message.text, location.origin) : undefined;
  const pastedMeet = googleMeeting(outside) ? outside : undefined;
  const pending = message.pendingCards;
  const attachments = !removed && (pending || files.length > 0 || (message.links?.length ?? 0) > 0) && (
    <div className="ch-cards" data-message-content={!hasBubble || undefined} data-pending-cards={pending && !delivery ? message.id : undefined}>
      {pending && <div className="ch-card-slots">
        <LoadingBar placement="overlay" label={t("chat.loading")}/>
        {Array.from({ length: pending.files + pending.links }, (_, index) => (
          <div key={index} aria-hidden="true" className="ch-card-slot" data-kind={index >= pending.files ? "link" : message.clip ? "video" : "file"}/>
        ))}
      </div>}
      {files.map(card => (
        <Card key={`file:${card.id}`} card={card} message={message} conversation={conversation} me={me}/>
      ))}
      {taskLink ? <SpaceTaskCard key={taskLink.ref.id} card={taskLink} message={message} people={people} me={me}/>
        : (message.links ?? []).map((card, index) => (
          <MessageResourceCard key={`link:${card.ref.type}:${card.ref.id}:${index}`} card={card} message={message} conversation={conversation} me={me}/>
        ))}
    </div>
  );
  const bubble = !removed && !taskLink && (
    <div data-message-content={hasBubble || message.unavailable || undefined} className={(() => {
      const agentSender = message.sender.kind === "app" && Boolean(message.sender.personalAgent || message.sender.organizationAgent || message.sender.spaceAgent);
      if (!app && !message.quote && !message.forwarded && isSingleEmoji(translation && !original ? translation.text : message.text)) return "ch-emoji-only";
      if ((!app || agentSender) && !message.voice && !message.unavailable && (message.text || message.quote)) {
        return agentSender ? "ch-bubble ch-bubble-agent" : "ch-bubble";
      }
      return undefined;
    })()}>
      {message.quote && (message.quote.state === "available" && conversation.blockedSenders?.includes(message.quote.sender.id)
        ? <span className="ch-note">{t("chat.dm.hiddenPost")}</span>
        : <Quote quote={message.quote} conversation={conversation.id} me={me}/>)}
      {message.forwarded && <p className="ch-forward-origin">
        {t("chat.forward.origin", { conversation: message.forwarded.conversationName, author: message.forwarded.authorName,
          time: displayDate(message.forwarded.sentAt, locale, { dateStyle: "medium", timeStyle: "short" }) })}
        {message.forwarded.source && <> <a href={conversationHref(message.forwarded.source, inHome)}>{t("chat.forward.original")}</a></>}
      </p>}
      {message.voice && !app ? <VoiceMessage message={message}/>
        : message.unavailable ? <p className="ch-removed">{t("chat.messageUnavailable")}</p>
        : app ? message.text && <div className="ch-text"><p dir="auto">{translation && !original ? translation.text : message.text}</p></div>
        : translation && !original ? <div lang={locale} dir="auto"><MessageText text={translation.text} mentions={translation.mentions} everyone={message.everyone} people={people} me={me}/></div>
        : message.text && <MessageText text={message.text} mentions={message.mentions} everyone={message.everyone} people={people} me={me}/>}
    </div>
  );
  const label = delivery ? t(delivery === "sending" ? "chat.sending" : "chat.notSent")
    : t("chat.messageFrom", { name: senderDisplayName, time });
  return <article className={`ch-message ${mine ? "own" : ""} ${compact ? "compact" : ""} ${highlighted ? "highlighted" : ""} ${removed ? "removed" : ""}`} id={delivery ? undefined : `message-${message.id}`}
    tabIndex={interactive ? 0 : undefined} data-message={delivery ? undefined : message.id} data-starred={message.starred ? "true" : undefined} aria-label={label}
    onFocus={refreshClock}
    onPointerDown={handlePointerDown} onPointerMove={handlePointerMove} onPointerUp={clearLongPress} onPointerCancel={clearLongPress}
    onContextMenu={(event) => {
      if (!interactive || !window.matchMedia?.("(max-width: 600px)").matches) return;
      if (!(event.target as Element).closest("[data-message-content]") || (event.target as Element).closest("a, input, textarea")) return;
      event.preventDefault();
      refreshClock();
      setSheetOpen(true);
    }}>
    <div className="ch-gutter">{compact ? <span className="ch-hover-time">{time}</span> : clickableSender
      ? <PersonName id={message.sender.id} entry={{ name: senderDisplayName }} fallbackCard={senderCard}><Avatar plain person={message.sender}/></PersonName>
      : <Avatar person={message.sender}/>}</div>
    <div className="ch-body">
      {!compact && <div className="ch-head">
        <span className="ch-name">{clickableSender
          ? <PersonName id={message.sender.id} entry={{ name: senderDisplayName }} fallbackCard={senderCard}><AuthorName author={message.sender}/></PersonName>
          : <AuthorName author={message.sender}/>}</span>
        {message.sender.kind === "person" && message.sender.state === "departed" && <span className="ch-chip ch-former-badge">{t("chat.formerMember")}</span>}
        {message.sender.kind === "person" && message.sender.external && <External/>}
        <time dateTime={new Date(message.sentAt).toISOString()}>{time}</time>
        {conversation.kind === "ephemeral" && message.expiresAt !== undefined && !removed && (
          <EphemeralCountdown expiresAt={message.expiresAt} readTriggeredAt={message.readTriggeredAt}/>
        )}
        {message.starred && !removed && <span className="ch-starred-mark" title={t("chat.message.starred")} aria-label={t("chat.message.starred")}><StarFilled size={14} aria-hidden/></span>}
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
        {marker && hasBubble ? <div className="ch-receipt-line">{marker}{bubble}</div> : bubble}
        {translation && readable && <TranslationToggle from={translation.from} original={original} onToggle={() => setOriginal(!original)}/>}
        {asking && !translation && <div className="ch-translation">
          {asking === "loading" ? <p role="status">{t("chat.translating")}</p> : <p role="alert">{asking.error}</p>}
        </div>}
        {app && message.thread && message.task && <ThreadTaskStatus key={message.task.task} conversation={conversation.id} task={message.task} me={me} onCancel={(id) => actions.cancelTask(message, id)}/>}
        {message.edited && <span className="ch-edited">{t("chat.edited")}</span>}
        {/* File attachments and recognized workspace link cards hang underneath the bubble (CHAT-040, CHAT-130, CHAT-134). */}
        {marker && !hasBubble && attachments ? <div className="ch-receipt-line">{marker}{attachments}</div> : attachments}
        {message.agentAnswer && <AnswerFeedback message={message} conversation={conversation}/>}
        {message.todoReminder && <TodoReminderCardView card={message.todoReminder}/>}
        {pendingTodoReminder && <PendingTodoReminder key={message.id} conversation={conversation.id} message={message.id}/>}
        {message.approvalCard && <ApprovalCardView card={message.approvalCard} conversationId={conversation.id} messageId={message.id}/>}
        {message.meetingProposal && <MeetingProposalCard proposal={message.meetingProposal} conversation={conversation} me={me} people={people} meetReady={meetReady}/>}
        {message.poll && <PollCard poll={message.poll} conversation={conversation} me={me} people={people}/>}
        {message.survey && <SurveyCard survey={message.survey} conversation={conversation} me={me}/>}
        {(message.sender.kind !== "app" || message.sender.personalAgent || message.sender.organizationAgent || message.sender.spaceAgent) && message.meeting && <MeetingCardView meeting={message.meeting} ready={meetReady}/>}
        {pastedMeet ? <MeetingCardView meeting={{ link: pastedMeet }} ready/> : message.linkPreview && <OutsideLinkPreviewCard preview={message.linkPreview}/>}
        {!hasBubble && !attachments && marker}
        {readersOpen && group && receipts && <Readers conversation={conversation.id} message={message.id} close={() => setReadersOpen(false)}/>}
        {message.reactions.length > 0 && <div className="ch-reactions">
          {message.reactions.map((reaction) => <button key={reaction.emoji} type="button" className={reaction.mine ? "mine" : ""} aria-pressed={reaction.mine}
            title={names(reaction.people)} aria-label={t("chat.reaction", { emoji: reaction.emoji, count: reaction.count })}
            onClick={() => actions.react(message, reaction.emoji, !reaction.mine)}><EmojiGlyph value={reaction.emoji}/> <span>{reaction.count}</span></button>)}
        </div>}
      </>}
      {children}
    </div>
    {interactive && <div className="ch-actions" role="toolbar" aria-label={t("chat.messageActions")} data-menu-open={moreOpen || reacting ? "true" : undefined}>
      <div className="ch-actions-pill ch-actions-reactions" role="group" aria-label={t("chat.quickReactions")}>
        {quickEmojis.map((emoji) => {
          const pressed = message.reactions.some((reaction) => reaction.emoji === emoji && reaction.mine);
          const label = t("chat.quickReaction", { emoji });
          return <button key={emoji} type="button" data-testid="chat-quick-reaction" aria-label={label} title={label} aria-pressed={pressed}
            onErrorCapture={() => actions.onQuickReactionUnavailable?.(emoji)}
            onClick={() => actions.react(message, emoji, !pressed)}><EmojiGlyph value={emoji}/></button>;
        })}
      </div>
      <div className="ch-actions-pill ch-actions-tools" role="group" aria-label={t("chat.moreMessageActions")}>
        <button ref={emojiTrigger} type="button" aria-expanded={reacting} aria-label={t("chat.addReaction")} title={t("chat.addReaction")} onClick={() => { setMoreOpen(false); setReacting(!reacting); }}><SmilePlus size={18}/></button>
        {replyActions.map((item) => <button key={item.key} type="button" aria-label={item.label} title={item.label} onClick={item.onSelect}>{item.icon}</button>)}
        {canEdit && (editDisabledReason
          ? <button type="button" disabled aria-label={t("chat.edit")} title={editDisabledReason} aria-description={editDisabledReason}><Pencil size={18}/></button>
          : <button type="button" aria-label={t("chat.edit")} title={t("chat.edit")} onClick={() => actions.edit!(message)}><Pencil size={18}/></button>)}
        {moreGroups.length > 0 && <div className="ch-more-wrap">
          <button ref={moreTriggerRef} type="button" className="ch-more-trigger" aria-label={t("chat.moreOptions")} title={t("chat.moreOptions")}
            aria-haspopup="menu" aria-expanded={moreOpen}
            onClick={() => { setReacting(false); refreshClock(); setMoreOpen((open) => !open); }}>
            <EllipsisVertical size={18}/>
          </button>
          {moreOpen && <div ref={moreMenuRef} popover="manual" className="ch-more-menu" role="menu" data-testid="chat-more-menu" aria-label={t("chat.moreOptions")} onKeyDown={handleMoreMenuKeyDown}>
            {moreGroups.map((group, groupIndex) => <div key={groupIndex} className="ch-more-group" role="group">
              {groupIndex > 0 && <hr className="ch-more-divider" role="separator"/>}
              {group.map((item) => <button key={item.key} type="button" role="menuitem" className={item.danger ? "danger" : undefined}
                data-testid={item.testId} data-action={item.key} disabled={item.disabled} title={item.reason} aria-description={item.reason}
                onClick={() => {
                  if (item.disabled) return;
                  setMoreOpen(false);
                  item.onSelect?.();
                }}>
                <span className="ch-more-icon" aria-hidden>{item.icon}</span>
                <span className="ch-more-label">
                  <span>{item.label}</span>
                  {item.disabled && item.reason && <small className="ch-more-reason">{item.reason}</small>}
                </span>
              </button>)}
            </div>)}
          </div>}
        </div>}
      </div>
      {reacting && <EmojiPicker trigger={emojiTrigger} onPick={(emoji) => { setReacting(false); actions.react(message, emoji, true); }} onClose={() => setReacting(false)}/>}
    </div>}
    {interactive && sheetOpen && <div className="ch-sheet-backdrop" onClick={() => setSheetOpen(false)}>
      <div className="ch-message-sheet" role="dialog" aria-modal="true" aria-label={t("chat.messageActions")} data-testid="chat-message-sheet" onClick={(event) => event.stopPropagation()}>
        <div className="ch-sheet-handle" aria-hidden/>
        <div className="ch-sheet-reactions" role="group" aria-label={t("chat.quickReactions")}>
          {quickEmojis.map((emoji) => {
            const pressed = message.reactions.some((reaction) => reaction.emoji === emoji && reaction.mine);
            const label = t("chat.quickReaction", { emoji });
            return <button key={emoji} type="button" aria-label={label} title={label} aria-pressed={pressed}
              onErrorCapture={() => actions.onQuickReactionUnavailable?.(emoji)}
              onClick={() => { setSheetOpen(false); actions.react(message, emoji, !pressed); }}><EmojiGlyph value={emoji}/></button>;
          })}
          <button type="button" aria-label={t("chat.addReaction")} title={t("chat.addReaction")}
            onClick={() => { setSheetOpen(false); setReacting(true); }}><SmilePlus size={20}/></button>
        </div>
        <div className="ch-sheet-items">
          {canEdit && <div className="ch-sheet-group">
            {editDisabledReason
              ? <button type="button" disabled title={editDisabledReason} aria-description={editDisabledReason}><Pencil size={20}/><span className="ch-more-label"><span>{t("chat.edit")}</span><small className="ch-more-reason">{editDisabledReason}</small></span></button>
              : <button type="button" onClick={() => { setSheetOpen(false); actions.edit!(message); }}><Pencil size={20}/><span>{t("chat.edit")}</span></button>}
          </div>}
          {actionGroups([...replyActions, ...group1]).map((group, groupIndex) => <div key={groupIndex} className="ch-sheet-group">
            {(groupIndex > 0 || canEdit) && <hr className="ch-more-divider" role="separator"/>}
            {group.map((item) => <button key={item.key} type="button" className={item.danger ? "danger" : undefined}
              data-action={item.key} disabled={item.disabled} title={item.reason} aria-description={item.reason}
              onClick={() => {
                if (item.disabled) return;
                setSheetOpen(false);
                item.onSelect?.();
              }}>
              <span className="ch-more-icon" aria-hidden>{item.icon}</span>
              <span className="ch-more-label">
                <span>{item.label}</span>
                {item.disabled && item.reason && <small className="ch-more-reason">{item.reason}</small>}
              </span>
            </button>)}
          </div>)}
        </div>
      </div>
    </div>}
  </article>;
}
