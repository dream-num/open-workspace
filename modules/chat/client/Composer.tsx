import type { AgentFace, AgentOwnerBadge } from "@open-workspace/core/agent-face";
import { extractFirstOutsideUrl, quoteOf, type MessageQuote, CONVERSATION, CHAT_VOICE_USE, VOICE_MESSAGE_SECONDS, type ChatMessage, type ChatPerson, type ConversationView, type MeetingCard, type OutsideLinkPreview, type RecalledText } from "@open-workspace/chat-contracts";
import { EVERYONE, MESSAGE_LIMIT, type InlineMark } from "@open-workspace/chat-contracts/text";
import { appById } from "@open-workspace/client-core/apps";
import { parseResourceLink } from "@open-workspace/client-core/resource-links";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { ResourceCard } from "@open-workspace/client-core/ResourceCard";
import { extractWorkspaceLinks, isDriveFileCardType } from "@open-workspace/client-core/resource-links";
import { errorText, Popover } from "@open-workspace/client-core/shell";
import type { ResolvedCard, StoredResourceLink } from "@open-workspace/core/resource-links";
import { capability, provideSurface } from "@open-workspace/client-core/surface";
import { createFile } from "@open-workspace/client-core/storage";
import { composing as isComposing } from "@open-workspace/client-core/text";
import { Bold, Code, HardDrive, Italic, List, ListOrdered, Plus, Send, Smile, Strikethrough, Type, Upload, Video, X } from "@open-workspace/client-core/ui/icons";
import { shortcutText } from "@open-workspace/client-core/ui/menu";
import { viewerFor } from "@open-workspace/client-core/uploads";
import { VOICE_LIMITS, type VoiceEnding } from "@open-workspace/core/voice";
import { Fragment, lazy, Suspense, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { Quote } from "./Quote";
import { chatApi, type Draft, type VoiceDraft } from "./api";
import { DrivePicker, FileAccessDialog } from "./Dialogs";
import { EmojiPicker } from "./Emoji";
import { formatSelection } from "./formatting";
import { MessageText } from "./Text";
import type { ChatStorage, MicrophoneSends } from "./local";
import { createInputHistory, editMessage, readDraft, replaceText, spokenInto, type ComposerDraft, type TextSelection } from "./mentions";
import { Avatar, External } from "./Message";
import { OutsideLinkPreviewCard } from "./OutsideLinkPreviewCard";

/*
 * The composer, as Google Chat's: a rounded field with formatting, emoji, files from Drive or the device, a meeting, and
 * mentions picked from the conversation's people (CHAT-010, CHAT-011). Enter sends and Shift+Enter starts a new line.
 * What is being written is kept on this device until it is sent, so that coming back from a file finds it (CAT-12).
 * Files go into the sender's Drive first, and before a card is sent the sender is told who cannot open it (CHAT-041).
 *
 * The microphone is the workspace's shared voice input with Chat's use (V3; docs/design/voice-input.md, section 8):
 * what is said comes back as the composer's whole text and is sent through the composer's own path, so a spoken
 * message is a typed one in every respect (VOI-030). On a phone it stands where Send is while the composer is empty
 * (VOI-031). Its menu holds Chat's own choice: the microphone sends text, or records a voice message (VOI-034).
 */

/** The shared voice input and Chat's recorder, each a chunk of its own, fetched when a composer shows it (VOI-053). */
const VoiceInput = lazy(() => import("@open-workspace/client-core/voice"));
const VoiceRecorder = lazy(() => import("./VoiceRecorder"));

interface Attached { id: string; name: string; uploading?: boolean }
interface MentionOption extends ChatPerson { kind: "person" | "connector" | "organizationAgent" | "agent" | "everyone"; detail?: string; disabled?: boolean; face?: AgentFace; owner?: AgentOwnerBadge; personalAgent?: boolean; organizationAgent?: boolean }

export function Composer({ workspace, activeSurface, drafts, microphone, conversation, thread, me, people, catalog, editing, quotePick, reedit, onReeditApplied, onSend, onVoice, onEdit, onCancelEdit, label, placeholder }: {
  workspace: string; activeSurface: boolean; drafts: ChatStorage["drafts"]; microphone: ChatStorage["microphone"]; conversation: ConversationView; thread?: string; me: string; people: ChatPerson[]; catalog: WorkspaceFile[];
  quotePick?: { message: ChatMessage }; editing?: ChatMessage; reedit?: { key: number; draft: RecalledText }; onReeditApplied?(): void; onSend(draft: Draft): Promise<void>; onVoice(clip: VoiceDraft): Promise<void>; onEdit(message: ChatMessage, draft: Draft): Promise<void>; onCancelEdit(): void;
  label: string; placeholder: string;
}) {
  const t = useT();
  const [composing, setComposing] = useState(() => readDraft(drafts.get(conversation.id, thread)));
  const [quoteId, setQuoteId] = useState(() => drafts.get(conversation.id, thread)?.quote);
  const [quotePreview, setQuotePreview] = useState<MessageQuote>();
  const [edited, setEdited] = useState<{ id: string; draft: ComposerDraft }>();
  const writing = editing ? edited?.id === editing.id ? edited.draft : editMessage(editing) : composing;
  const { text, picked } = writing;
  function write(next: ComposerDraft) {
    if (editing) setEdited({ id: editing.id, draft: next });
    else setComposing(next);
  }
  const [attached, setAttached] = useState<Attached[]>([]);
  const [meeting, setMeeting] = useState<MeetingCard>();
  const [dismissedLinks, setDismissedLinks] = useState<Set<string>>(() => new Set());
  const [resolvedLinks, setResolvedLinks] = useState<Map<string, ResolvedCard>>(() => new Map());
  const [linkPreview, setLinkPreview] = useState<OutsideLinkPreview | null | undefined>(undefined);
  const [dismissedPreviewUrl, setDismissedPreviewUrl] = useState<string>();
  const [formatting, setFormatting] = useState(false);
  const [emoji, setEmoji] = useState(false);
  const [picking, setPicking] = useState(false);
  const [checking, setChecking] = useState<{ files: string[]; draft: Draft; writing: ComposerDraft }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [mention, setMention] = useState<{ query: string; start: number; index: number }>();
  const [model, setModel] = useState<"checking" | "ready" | "missing" | "off" | "unavailable">("checking");
  const checksModel = Boolean(mention && conversation.mentionableConnectors.some((app) => app.kind === "mcp"));
  useEffect(() => {
    if (!checksModel) { setModel("checking"); return; }
    let live = true;
    void chatApi.modelAvailability().then((availability) => {
      if (!live) return;
      if (!availability || availability.state === "not_configured") setModel("missing");
      else if (availability.state === "not_enabled") setModel("off");
      else setModel(availability.state === "ready" ? "ready" : "unavailable");
    }, () => { if (live) setModel("unavailable"); });
    return () => { live = false; };
  }, [checksModel]);
  const pickerId = useId();
  const toolbarId = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const upload = useRef<HTMLInputElement>(null);
  const currentDraft = useRef(composing);
  currentDraft.current = composing;
  const canDraft = conversation.may.post.allowed && !editing && !busy;
  useEffect(() => {
    if (!activeSurface || conversation.encrypted) return;
    const resource = { workspace, type: CONVERSATION, id: conversation.id };
    return provideSurface(() => ({
      moduleId: "chat", surfaceId: thread ? "chat:thread" : "chat:conversation", providerId: "chat.conversation", resources: [resource],
      contentRefs: [{ resource, ...capability("chat.message.list", { conversation: conversation.id, ...(thread && { thread }), forAssistant: true }, "the open Chat conversation or thread") }],
      viewState: { canDraftReply: canDraft },
    }), "editor", canDraft ? (reply) => {
      const draft = currentDraft.current;
      const end = draft.text.length;
      const next = replaceText(draft, end, end, (end ? "\n\n" : "") + reply);
      if (next.text.length > MESSAGE_LIMIT) return false;
      setComposing(next);
      field.current?.focus();
      return true;
    } : undefined);
  }, [activeSurface, workspace, me, conversation.id, conversation.encrypted, thread, canDraft]);
  const meetReady = Boolean(appById("meet") && appById("meet")!.state !== "planned");

  const [trackInput] = useState(createInputHistory);
  const beforeInput = useRef<TextSelection | undefined>(undefined);
  useEffect(() => {
    const element = field.current!;
    function remember(event: Event) {
      beforeInput.current = { start: element.selectionStart, end: element.selectionEnd, type: (event as InputEvent).inputType };
    }
    element.addEventListener("beforeinput", remember);
    return () => element.removeEventListener("beforeinput", remember);
  }, []);
  useEffect(() => {
    setEdited(undefined);
    setMention(undefined);
    setLinkPreview(editing?.linkPreview);
    setDismissedPreviewUrl(undefined);
    if (editing) field.current?.focus();
  }, [editing?.id]);

  // Detect the first outside https URL (excluding workspace links) after a 500 ms typing pause (CHAT-131).
  useEffect(() => {
    if (conversation.encrypted) {
      setLinkPreview(undefined);
      return;
    }
    const origin = typeof window !== "undefined" ? window.location.origin : undefined;
    const detected = extractFirstOutsideUrl(text, origin);
    const outsideUrl = detected && !parseResourceLink(detected, origin) ? detected : undefined;
    if (!outsideUrl) {
      setLinkPreview(editing?.linkPreview ? null : undefined);
      setDismissedPreviewUrl(undefined);
      return;
    }
    if (outsideUrl === dismissedPreviewUrl) {
      setLinkPreview(null);
      return;
    }
    if (linkPreview && linkPreview.url === outsideUrl) return;
    let active = true;
    const timer = window.setTimeout(() => {
      void chatApi.previewLink(outsideUrl, conversation.id).then(
        (result) => { if (active) setLinkPreview(result.preview ?? undefined); },
        () => { if (active) setLinkPreview(undefined); },
      );
    }, 500);
    return () => { active = false; window.clearTimeout(timer); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, conversation.id, conversation.encrypted, dismissedPreviewUrl]);
  useEffect(() => {
    if (!quotePick) return;
    setQuoteId(quotePick.message.id);
    setQuotePreview(quoteOf(quotePick.message));
    field.current?.focus();
  }, [quotePick]);
  useEffect(() => {
    if (!reedit) return;
    // Strip any old message anchor so sending the re-edited draft creates fresh structured mentions.
    const unanchored = {
      ...reedit.draft,
      mentions: reedit.draft.mentions.map(({ ref: { anchor: _anchor, ...ref }, ...rest }) => ({ ...rest, ref })),
    };
    const restored = editMessage(unanchored);
    const end = restored.text.length;
    setEdited(undefined);
    setMention(undefined);
    setComposing(restored);
    nextSelection.current = { start: end, end, direction: "none" };
    requestAnimationFrame(() => {
      if (!field.current) return;
      field.current.focus();
      field.current.setSelectionRange(end, end);
    });
    onReeditApplied?.();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reedit?.key]);
  useEffect(() => {
    if (!quoteId) return;
    let here = true;
    void chatApi.message(conversation.id, quoteId).then(source => {
      if (here) setQuotePreview(quoteOf(source));
    }, () => { if (here) setQuotePreview({ state: "unavailable" }); });
    return () => { here = false; };
  }, [conversation.id, quoteId]);
  useEffect(() => { drafts.set(conversation.id, thread, { ...composing, ...(quoteId && { quote: quoteId }) }); }, [drafts, composing, conversation.id, thread, quoteId]);
  // The field grows with what is written, up to a third of the window.
  useEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, Math.round(window.innerHeight / 3))}px`;
  }, [text]);

  const options: MentionOption[] = [];
  if (mention) {
    const query = mention.query.toLowerCase();
    const matches = people.filter((person) => person.id !== me && person.name.toLowerCase().includes(query)).slice(0, 8);
    for (const person of matches) {
      const duplicate = matches.some((other) => other.id !== person.id && other.name === person.name);
      options.push({ ...person, kind: "person", detail: person.email ?? (duplicate ? person.id : undefined) });
    }
    if (conversation.may.mentionEveryone.allowed && "all".startsWith(query)) {
      options.push({ kind: "everyone", id: "all", name: t("chat.everyone") });
    }
    // The space's own agent acts on a member's message that mentions it (AGH-202).
    const own = conversation.agent;
    if (own && own.name.toLowerCase().includes(query)) {
      const ownOwner: AgentOwnerBadge = own.owner ?? (own.kind === "organization"
        ? { kind: "organization" }
        : own.of ? { kind: "person", id: own.of.id, name: own.of.name, ...(own.of.picture ? { picture: own.of.picture } : {}) } : { kind: "person" });
      options.push({ id: own.id, name: own.name, kind: "agent", detail: t("chat.spaceAgent.mention"), owner: ownOwner, ...(own.kind === "personal" ? { personalAgent: true } : { organizationAgent: true }), ...(own.face ? { face: own.face } : {}) });
    }
    for (const agent of conversation.mentionableOrganizationAgents ?? []) {
      if (agent.name.toLowerCase().includes(query)) options.push({ ...agent, kind: "organizationAgent", detail: t("chat.organizationAgent"), organizationAgent: true, owner: { kind: "organization" } });
    }
    for (const app of conversation.mentionableConnectors) {
      if (!app.name.toLowerCase().includes(query)) continue;
      const disabled = app.kind === "mcp" && model !== "ready";
      const detail = !disabled ? app.description : model === "checking" ? t("chat.loading")
        : model === "missing" ? t("chat.task.noModel") : model === "off" ? t("chat.task.modelOff") : t("chat.task.agentUnavailable");
      options.push({ kind: "connector", id: app.id, name: app.name, detail, disabled });
    }
  }
  const firstApp = options.findIndex(option => option.kind === "agent" || option.kind === "organizationAgent" || option.kind === "connector");
  const active = Math.min(mention?.index ?? 0, options.length - 1);
  useEffect(() => {
    if (active >= 0) document.getElementById(`${pickerId}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [active, pickerId]);

  function suggest(value: string, caret: number, end = caret) {
    if (end !== caret) { setMention(undefined); return; }
    const before = value.slice(0, caret);
    const found = /(^|\s)@([^\s@]{0,30})$/.exec(before);
    if (!found) { setMention(undefined); return; }
    const query = found[2];
    const start = caret - query.length - 1;
    // A selection event after an arrow key can report the same caret and query.
    setMention((current) => current?.start === start && current.query === query ? current : { query, start, index: 0 });
  }
  function choose(option: MentionOption) {
    if (!mention || option.disabled) return;
    const name = option.kind === "everyone" ? EVERYONE.slice(1) : option.name;
    const caret = mention.start + mention.query.length + 1;
    const next = replaceText(writing, mention.start, caret, `@${name} `);
    const ref = option.kind === "everyone" ? undefined : { kind: option.kind, id: option.id, resource: { workspace, type: CONVERSATION, id: conversation.id } };
    next.picked.push({ ref, start: mention.start, length: name.length + 1 });
    const at = mention.start + name.length + 2;
    nextSelection.current = { start: at, end: at, direction: "none" };
    write(next);
    setMention(undefined);
  }

  const nextSelection = useRef<{ start: number; end: number; direction: HTMLTextAreaElement["selectionDirection"] } | undefined>(undefined);
  useLayoutEffect(() => {
    const range = nextSelection.current;
    if (!range || !field.current) return;
    nextSelection.current = undefined;
    field.current.focus();
    field.current.setSelectionRange(range.start, range.end, range.direction);
  }, [text]);
  function wrap(mark: InlineMark) {
    const element = field.current!;
    const result = formatSelection(writing, element.selectionStart, element.selectionEnd, mark);
    if (!result) return;
    nextSelection.current = { start: result.start, end: result.end, direction: element.selectionDirection };
    write(result.draft);
    setMention(undefined);
  }
  function listify(ordered: boolean) {
    const element = field.current!;
    const start = text.lastIndexOf("\n", element.selectionStart - 1) + 1;
    const end = element.selectionEnd;
    const lines = text.slice(start, end).split("\n");
    let next = writing;
    let offset = start;
    for (const [index, line] of lines.entries()) {
      const prefix = ordered ? `${index + 1}. ` : "- ";
      next = replaceText(next, offset, offset, prefix);
      offset += prefix.length + line.length + 1;
    }
    write(next);
    setMention(undefined);
    requestAnimationFrame(() => element.focus());
  }
  function insert(value: string) {
    const element = field.current!;
    const { selectionStart: start, selectionEnd: end } = element;
    write(replaceText(writing, start, end, value));
    setMention(undefined);
    requestAnimationFrame(() => { element.focus(); element.setSelectionRange(start + value.length, start + value.length); });
  }

  /** Uploads files from the device into the sender's Drive, in the conversation's folder (CHAT-042). */
  const shareFiles = conversation.may.shareFiles ?? { allowed: true as const };
  const shareFilesReason = shareFiles.allowed ? undefined : t(`chat.why.${shareFiles.why}`);
  const postPermission = conversation.may.post ?? { allowed: true as const };
  const postReason = postPermission.allowed ? undefined : t(`chat.why.${postPermission.why}`);
  async function uploadFiles(files: File[]) {
    if (!files.length) return;
    if (!shareFiles.allowed) {
      setError(shareFilesReason ?? shareFiles.reason);
      return;
    }
    setError("");
    const placeholders = files.map((file) => ({ id: `uploading-${crypto.randomUUID()}`, name: file.name || t("chat.pastedImage"), uploading: true }));
    setAttached((current) => [...current, ...placeholders]);
    try {
      const { folder } = await chatApi.uploadFolder(conversation.id);
      for (const [index, file] of files.entries()) {
        const name = file.name || `${t("chat.pastedImage")} ${new Date().toISOString().slice(0, 19).replace("T", " ")}.png`;
        const viewer = viewerFor({ name, mediaType: file.type });
        const pictures = viewer === "image" ? await import("@open-workspace/client-core/thumbnails") : undefined;
        const made = await createFile("upload", folder, { name, blob: file, preview: viewer === "image" ? await pictures?.imageThumbnail(file) : undefined });
        setAttached((current) => current.map((entry) => entry.id === placeholders[index].id ? { id: made.id, name: made.name } : entry));
      }
    } catch (failure) {
      setAttached((current) => current.filter((entry) => !entry.uploading));
      setError(errorText(failure));
    }
  }
  function pasted(event: ClipboardEvent<HTMLTextAreaElement>) {
    const images = [...event.clipboardData.files].filter((file) => file.type.startsWith("image/"));
    if (!images.length) return;
    event.preventDefault();
    void uploadFiles(images);
  }

  const linkKeyOf = (link: Pick<StoredResourceLink, "ref" | "target">) => JSON.stringify([link.ref.type, link.ref.id, link.target ?? null]);
  const extractedLinks = useMemo(() => extractWorkspaceLinks(text, { limit: 5 }), [text]);
  const activeLinks = useMemo(
    () => extractedLinks.filter((link) => !dismissedLinks.has(linkKeyOf(link))),
    [extractedLinks, dismissedLinks],
  );
  const activeUrlsKey = activeLinks.map((link) => link.url).join("\n");
  useEffect(() => {
    if (!activeUrlsKey) return;
    let live = true;
    const urls = activeUrlsKey.split("\n");
    const timer = window.setTimeout(() => {
      void chatApi.resolveLinks(urls, conversation.id).then((res) => {
        if (!live) return;
        setResolvedLinks((prev) => {
          const next = new Map(prev);
          for (const card of res.cards) next.set(linkKeyOf(card), card);
          return next;
        });
      }, () => {});
    }, 180);
    return () => { live = false; window.clearTimeout(timer); };
  }, [activeUrlsKey, conversation.id]);

  function draftOf(from: ComposerDraft = writing): Draft {
    const { text, picked } = from;
    const everyone = conversation.may.mentionEveryone.allowed && picked.some((entry) => entry.ref === undefined);
    const mentions = picked.flatMap(({ ref, start, length }) => ref ? [{ ref, start, length }] : []).sort((a, b) => a.start - b.start);
    const detected = extractWorkspaceLinks(text, { limit: 5 });
    const keptLinks: StoredResourceLink[] | undefined = detected.length > 0
      ? detected
        .filter((link) => !dismissedLinks.has(linkKeyOf(link)))
        .map((link) => ({ url: link.url, ref: link.ref, ...(link.target ? { target: link.target } : {}) }))
      : undefined;
    return {
      text: text.trim() ? text : "", mentions, ...(everyone ? { everyone: true } : {}),
      ...(attached.length ? { files: attached.filter((entry) => !entry.uploading).map((entry) => entry.id) } : {}),
      ...(keptLinks !== undefined ? { links: keptLinks } : {}),
      ...(meeting ? { meeting } : {}),
      ...(linkPreview !== undefined ? { linkPreview } : {}),
      ...(thread ? { thread } : {}), ...(!editing && quoteId && { quote: quoteId }),
    };
  }
  const empty = !text.trim() && !attached.length && !meeting;

  // What the microphone sends, by the person's choice on this device; a voice message only where one may be sent.
  const [sends, setSends] = useState<MicrophoneSends>(microphone.get);
  // How often the composer itself sent what was said and kept to review: the voice input is made anew then, so that
  // its last word, "ready to review", does not outlive the text it was about.
  const [typedSends, setTypedSends] = useState(0);
  const reviewing = useRef(false);
  const voiceMessages = !postPermission.allowed ? (postReason ?? postPermission.reason)
    : conversation.encrypted ? t("chat.voice.encrypted")
    : conversation.may.voiceMessage && !conversation.may.voiceMessage.allowed ? t(`chat.why.${conversation.may.voiceMessage.why}`) : undefined;
  const records = sends === "message" && !voiceMessages;
  // Names likely to be said, for engines that take hints: the conversation's people (VOI-009).
  const hints = people.map((person) => person.name.slice(0, VOICE_LIMITS.hintLength)).filter(Boolean).slice(0, VOICE_LIMITS.hints);
  /** What the voice input hands back: the composer's whole text, to send now or to keep for review. */
  function heard(next: string, ending: VoiceEnding) {
    if (!postPermission.allowed) return;
    const said = spokenInto(writing, next.slice(0, MESSAGE_LIMIT));
    if (ending === "send") { void submit(draftOf(said), false, said, true); return; }
    reviewing.current = true;
    write(said);
  }

  async function submit(draft = draftOf(), checked = false, sentText = writing, spoken = false) {
    if (busy || (!draft.text && !draft.files?.length && !draft.meeting) || attached.some((entry) => entry.uploading)) return;
    setError("");
    if (editing) {
      setBusy(true);
      try { await onEdit(editing, draft); }
      catch (failure) { setError(errorText(failure)); }
      finally { setBusy(false); }
      return;
    }
    // Before a card goes out, who cannot open it, and whether people from outside are here (CHAT-041, CHAT-063, CHAT-130).
    const filesToCheck = [
      ...new Set([
        ...(draft.files ?? []),
        ...(draft.links ?? []).filter((link) => isDriveFileCardType(link.ref.type)).map((link) => link.ref.id),
      ]),
    ];
    if (!checked && filesToCheck.length) {
      setBusy(true);
      try {
        const check = await chatApi.checkFiles(conversation.id, filesToCheck);
        if (check.external || check.files.some((entry) => entry.cannotOpen.length)) {
          setChecking({ files: filesToCheck, draft, writing: sentText });
          return;
        }
      } catch (failure) {
        setError(errorText(failure));
        return;
      } finally {
        setBusy(false);
      }
    }
    setComposing({ text: "", picked: [] });
    if (!spoken && reviewing.current) { reviewing.current = false; setTypedSends((count) => count + 1); }
    setMention(undefined);
    setAttached([]);
    setDismissedLinks(new Set());
    setMeeting(undefined);
    setLinkPreview(undefined);
    setDismissedPreviewUrl(undefined);
    drafts.clear(conversation.id, thread);
    try {
      await onSend(draft);
      setQuoteId(current => current === draft.quote ? undefined : current);
    } catch (failure) {
      if (failure instanceof CapabilityRefusal) {
        // Refused for a reason the sender can act on: the text comes back to the field.
        setComposing((current) => {
          if (!current.text) return sentText;
          const prefix = sentText.text + "\n";
          return { text: prefix + current.text, picked: [...sentText.picked, ...current.picked.map((entry) => ({ ...entry, start: entry.start + prefix.length }))] };
        });
        setError(failure.message);
      }
    }
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // While the microphone listens, Enter and Escape end the listening and are the voice input's: it has taken the key already.
    if (isComposing(event) || event.defaultPrevented) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
      const key = event.key.toLowerCase();
      if (key === "b" || key === "i") {
        event.preventDefault();
        if (!event.repeat) {
          setFormatting(true);
          wrap(key === "b" ? "*" : "_");
        }
        return;
      }
    }
    if (mention && options.length) {
      const count = options.length;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setMention({ ...mention, index: (active + (event.key === "ArrowDown" ? 1 : count - 1)) % count });
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        if (options[active].disabled && event.key === "Tab") { setMention(undefined); return; }
        event.preventDefault();
        choose(options[active]);
        return;
      }
      if (event.key === "Escape") { setMention(undefined); return; }
    }
    if (event.key === "Escape" && editing) { onCancelEdit(); return; }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void submit();
    }
  }

  const choice = <label className="ch-mic-choice">{t("chat.voice.sends")}
    <select value={records ? "message" : "text"} onChange={(event) => { const next = event.target.value as MicrophoneSends; microphone.set(next); setSends(next); }}>
      <option value="text">{t("chat.voice.sendsText")}</option>
      <option value="message" disabled={Boolean(voiceMessages)}>{t("chat.voice.sendsMessage")}</option>
    </select>
    {voiceMessages && <small>{voiceMessages}</small>}
  </label>;

  const preview = formatting && text.trim() ? draftOf() : undefined;
  return <div className={`ch-composer ${editing ? "editing" : ""}`}>
    {!editing && quoteId && <div className="ch-draft-quote">
      {quotePreview && <Quote quote={quotePreview} conversation={conversation.id} me={me}/>}
      <button type="button" aria-label={t("chat.quote.cancel")} onClick={() => { setQuoteId(undefined); setQuotePreview(undefined); field.current?.focus(); }}><X size={16}/></button>
    </div>}
    {editing && <div className="ch-editing">{t("chat.editingMessage")}<button type="button" onClick={onCancelEdit}>{t("chat.cancel")}</button></div>}
    {mention && options.length > 0 && <div className="ch-mentions" role="listbox" id={pickerId} aria-label={t("chat.mentionSomeone")}>
      {options.map((option, index) => {
        const heading = index === firstApp ? "chat.mentionApps" : index === 0 ? "chat.people" : undefined;
        return <Fragment key={`${option.kind}:${option.id}`}>
          {heading && <div className="ch-mention-heading" role="presentation">{t(heading)}</div>}
          <div id={`${pickerId}-${index}`} role="option" aria-selected={index === active && !option.disabled} aria-disabled={option.disabled || undefined} title={option.disabled ? option.detail : undefined}
            onMouseDown={(event) => event.preventDefault()} onClick={() => choose(option)}>
            {option.kind === "everyone" ? <span className="ch-avatar" aria-hidden>@</span> : <span aria-hidden><Avatar person={option}/></span>}
            <span className="ch-mention-who"><span>{option.name}</span>{option.detail && <small>{option.detail}</small>}</span>
            {option.external && <External/>}
          </div>
        </Fragment>;
      })}
    </div>}
    <div className="ch-field">
      {formatting && <div id={toolbarId} className="ch-format" role="toolbar" aria-label={t("chat.formatting")}>
        <button type="button" aria-label={t("chat.bold")} aria-keyshortcuts="Control+B Meta+B" title={`${t("chat.bold")} (${shortcutText("Mod+B")})`} onClick={() => wrap("*")}><Bold size={18}/></button>
        <button type="button" aria-label={t("chat.italic")} aria-keyshortcuts="Control+I Meta+I" title={`${t("chat.italic")} (${shortcutText("Mod+I")})`} onClick={() => wrap("_")}><Italic size={18}/></button>
        <button type="button" aria-label={t("chat.strikethrough")} title={t("chat.strikethrough")} onClick={() => wrap("~")}><Strikethrough size={18}/></button>
        <button type="button" aria-label={t("chat.code")} title={t("chat.code")} onClick={() => wrap("`")}><Code size={18}/></button>
        <button type="button" aria-label={t("chat.bulletedList")} title={t("chat.bulletedList")} onClick={() => listify(false)}><List size={18}/></button>
        <button type="button" aria-label={t("chat.numberedList")} title={t("chat.numberedList")} onClick={() => listify(true)}><ListOrdered size={18}/></button>
      </div>}
      {(attached.length > 0 || meeting) && <div className="ch-attached">
        {attached.map((entry) => <span key={entry.id} className="ch-chip file">{entry.uploading ? t("chat.uploading", { name: entry.name }) : entry.name}
          {!entry.uploading && <button type="button" aria-label={t("chat.removeAttachment", { name: entry.name })} onClick={() => setAttached(attached.filter((other) => other.id !== entry.id))}><X size={14}/></button>}</span>)}
        {meeting && <span className="ch-chip file"><Video size={14}/>{t("chat.meeting")}<button type="button" aria-label={t("chat.removeMeeting")} onClick={() => setMeeting(undefined)}><X size={14}/></button></span>}
      </div>}
      <textarea ref={field} rows={1} aria-label={label} placeholder={postReason ?? placeholder} value={text} maxLength={MESSAGE_LIMIT} disabled={!postPermission.allowed}
        aria-autocomplete="list" aria-controls={active >= 0 ? pickerId : undefined} aria-activedescendant={active >= 0 ? `${pickerId}-${active}` : undefined}
        onBlur={() => setMention(undefined)}
        onInput={(event) => {
          const { value, selectionStart } = event.currentTarget;
          write(trackInput(writing, value, selectionStart, (event.nativeEvent as InputEvent).inputType, beforeInput.current));
          beforeInput.current = undefined;
          suggest(value, selectionStart);
        }} onKeyDown={keyDown} onPaste={pasted}
        onSelect={(event) => suggest(event.currentTarget.value, event.currentTarget.selectionStart, event.currentTarget.selectionEnd)}/>
      {preview && <section className="ch-format-preview" aria-label={t("chat.formatPreview")}>
        <small>{t("chat.formatPreview")}</small>
        <MessageText text={preview.text} mentions={preview.mentions ?? []} everyone={preview.everyone ?? false} people={new Map(people.map((person) => [person.id, person]))} me={me}/>
      </section>}
      {activeLinks.length > 0 && (
        <div className="ch-composer-links" data-testid="composer-link-previews">
          {activeLinks.map((link) => {
            const key = linkKeyOf(link);
            const card = resolvedLinks.get(key);
            return (
              <div key={key} className="ch-composer-link-item">
                <ResourceCard
                  card={card ?? { ref: link.ref, state: "restricted", url: link.url }}
                  loading={!card}
                />
                <button
                  type="button"
                  className="ch-composer-link-dismiss"
                  aria-label={t("chat.removeLinkPreview")}
                  title={t("chat.removeLinkPreview")}
                  onClick={() => setDismissedLinks((prev) => new Set([...prev, key]))}
                >
                  <X size={16} aria-hidden="true"/>
                </button>
              </div>
            );
          })}
        </div>
      )}
      <div className="ch-tools" data-empty={empty}>
        <Popover className="ch-plus" label={t("chat.add")} icon={<Plus size={20}/>} align="start">
          <button type="button" disabled={!shareFiles.allowed} title={shareFilesReason} onClick={() => upload.current?.click()}><Upload size={20}/>{t("chat.uploadFromDevice")}</button>
          <button type="button" disabled={!shareFiles.allowed} title={shareFilesReason} onClick={() => setPicking(true)}><HardDrive size={20}/>{t("chat.addFromDrive")}</button>
          <button type="button" disabled={!meetReady} title={meetReady ? undefined : t("chat.meetingWaits")}
            onClick={() => setMeeting({ title: t("chat.meeting"), link: "#/meet" })}><Video size={20}/>{t("chat.videoMeeting")}</button>
        </Popover>
        <button type="button" className={`ch-format-toggle${formatting ? " on" : ""}`} aria-pressed={formatting} aria-expanded={formatting} aria-controls={formatting ? toolbarId : undefined} aria-label={t("chat.formatting")} title={t("chat.formatting")} onClick={() => setFormatting(!formatting)}><Type size={20}/><span>{t("chat.format")}</span></button>
        <span className="ch-emoji-holder">
          <button type="button" aria-label={t("chat.addEmoji")} title={t("chat.addEmoji")} onClick={() => setEmoji(!emoji)}><Smile size={20}/></button>
          {emoji && <EmojiPicker onPick={(value) => { setEmoji(false); insert(value); }} onClose={() => setEmoji(false)}/>}
        </span>
        <button type="button" aria-label={t("chat.uploadFromDevice")} title={shareFilesReason ?? t("chat.uploadFromDevice")} disabled={!shareFiles.allowed} onClick={() => upload.current?.click()}><Upload size={20}/></button>
        <button type="button" aria-label={t("chat.addFromDrive")} title={shareFilesReason ?? t("chat.addFromDrive")} disabled={!shareFiles.allowed} onClick={() => setPicking(true)}><HardDrive size={20}/></button>
        {!editing && postPermission.allowed && <Suspense fallback={null}>
          {records
            ? <VoiceRecorder maxSeconds={conversation.voiceMessageSeconds ?? VOICE_MESSAGE_SECONDS} onSend={async clip => { await onVoice({ ...clip, ...(quoteId && { quote: quoteId }) }); setQuoteId(current => current === quoteId ? undefined : current); }}>{choice}</VoiceRecorder>
            : <VoiceInput key={typedSends} use={CHAT_VOICE_USE} editor={field} onText={heard} {...(hints.length ? { hints } : {})} {...(conversation.encrypted ? { encrypted: true } : {})}>{choice}</VoiceInput>}
        </Suspense>}
        <span className="ch-grow"/>
        <button type="button" className="ch-send" aria-label={editing ? t("chat.saveEdit") : t("chat.send")} title={postReason ?? (editing ? t("chat.saveEdit") : t("chat.send"))}
          disabled={!postPermission.allowed || empty || busy || attached.some((entry) => entry.uploading)} onClick={() => void submit()}><Send size={20}/></button>
      </div>
      <input ref={upload} type="file" multiple hidden aria-label={t("chat.uploadFromDevice")} onChange={(event) => { void uploadFiles([...event.target.files ?? []]); event.target.value = ""; }}/>
    </div>
    {linkPreview && <OutsideLinkPreviewCard preview={linkPreview} onRemove={() => { setDismissedPreviewUrl(linkPreview.url); setLinkPreview(null); }}/>}
    {error && <p className="ch-error" role="alert">{error}</p>}
    {picking && <DrivePicker catalog={catalog} onClose={() => setPicking(false)} onPick={(files) => {
      setPicking(false);
      setAttached((current) => [...current, ...files.filter((file) => !current.some((entry) => entry.id === file.id)).map((file) => ({ id: file.id, name: file.name }))]);
    }}/>}
    {checking && <FileAccessDialog conversation={conversation} files={checking.files} onClose={() => setChecking(undefined)}
      onSend={async () => { const { draft, writing: sentText } = checking; setChecking(undefined); await submit(draft, true, sentText); }}/>}
  </div>;
}
