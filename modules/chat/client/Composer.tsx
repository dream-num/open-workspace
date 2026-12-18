import type { AgentFace, AgentOwnerBadge } from "@open-workspace/core/agent-face";
import { googleMeeting } from "./meeting-link";
import { extractFirstOutsideUrl, quoteOf, type MessageQuote, CONVERSATION, CHAT_VOICE_USE, SCREEN_RECORDING_SECONDS, VIDEO_MESSAGE_SECONDS, VOICE_MESSAGE_SECONDS, type ChatMessage, type ChatPerson, type ConversationView, type MeetingCard, type OutsideLinkPreview, type RecalledText } from "@open-workspace/chat-contracts";
import { EVERYONE, MESSAGE_LIMIT, type InlineMark } from "@open-workspace/chat-contracts/text";
import { captureFileName } from "@open-workspace/client-core/annotator/model";
import { appById } from "@open-workspace/client-core/apps";
import { canCapture, captureSource, grabFrame, stopCapture } from "@open-workspace/client-core/capture";
import { inCall, watchInCall } from "@open-workspace/client-core/capture/call-presence";
import { workspaceClipboard } from "@open-workspace/client-core/clipboard";
import { useFormFactor } from "@open-workspace/client-core/form-factor";
import { canRecord, type Recording } from "@open-workspace/client-core/recorder";
import { parseResourceLink } from "@open-workspace/client-core/resource-links";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { ResourceCard } from "@open-workspace/client-core/ResourceCard";
import { extractWorkspaceLinks, isDriveFileCardType } from "@open-workspace/client-core/resource-links";
import { errorText, Popover, PopoverPlacement } from "@open-workspace/client-core/shell";
import type { ResolvedCard, StoredResourceLink } from "@open-workspace/core/resource-links";
import { capability, provideSurface } from "@open-workspace/client-core/surface";
import { createFile } from "@open-workspace/client-core/storage";
import { composing as isComposing } from "@open-workspace/client-core/text";
import { Check, CircleCheck, ListChecks, FileText, ChevronDown, Copy, FolderOpen, Mic, Paperclip, Plus, RefreshCw, ScreenRecord, Scissors, Send, Smile, SpeechToText, Type, Upload, VideoCall, X } from "@open-workspace/client-core/ui/icons";
import { shortcutText } from "@open-workspace/client-core/ui/menu";
import { viewerFor } from "@open-workspace/client-core/uploads";
import { VOICE_LIMITS, type VoiceEnding } from "@open-workspace/core/voice";
import { Fragment, lazy, Suspense, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type DragEvent, type RefObject, type KeyboardEvent } from "react";
import { Quote } from "./Quote";
import { chatApi, type Draft, type VoiceDraft } from "./api";
import { nameOf } from "./conversation-name";
import { CaptureButton, RecordingOptions, RecordingPanel, type CaptureOffer } from "./Capture";
import { useHomePane } from "./home-pane";
import { sameRecordingPlace, screenRecording } from "./capture-recording";
import { FilePicker } from "@open-workspace/client-core/files/FilePicker";
import { takeFileDraft } from "@open-workspace/client-core/files/draft";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { conversationRoute } from "@open-workspace/core/navigation";
import { ConversationFileAccess } from "./Dialogs";
import { EmojiPicker } from "@open-workspace/client-core/ui/EmojiPicker";
import { AttachmentButton } from "./AttachmentPreview";
import { animatedEmoji, EmojiGlyph } from "./AnimatedEmoji";
import { useEmojiCompletion } from "./EmojiCompletion";
import { draftPattern, emojiDraft, emojiSpace } from "./emoji-draft";
import { Formatting, InsertLink } from "./FormattingToolbar";
import { breakLine, formatLines, lineFormat, type LineFormat } from "./rich-lines";
import { formatSelection } from "./formatting";
import { RichEditor, placeRange, readRange, type EditorRange } from "./RichEditor";
import { changeRich, readRich, styled, toggleMark, withMark, writeRich, type RichDraft } from "./rich-draft";
import { pastedRich } from "./rich-clipboard";
import type { ChatStorage, VoiceMode } from "./local";
import { createInputHistory, editMessage, readDraft, replaceText, spokenInto, type ComposerDraft, type TextSelection } from "./mentions";
import { agentPortrait, Avatar, External } from "./Message";
import { canSendAttachments, createUploadRunner, MAX_CONCURRENT_UPLOADS, readyAttachmentIds, type QueuedAttachment, type UploadRunner } from "./upload-queue";
import { OutsideLinkPreviewCard } from "./OutsideLinkPreviewCard";

/*
 * The composer, as Google Chat's: a rounded field with formatting, emoji, files from Drive or the device, and
 * mentions picked from the conversation's people (CHAT-010, CHAT-011). Enter continues formatted drafts. Mod+Enter sends in either mode.
 * What is being written is kept on this device until it is sent, so that coming back from a file finds it (CAT-12).
 * Files go into the sender's Drive first, and before a card is sent the sender is told who cannot open it (CHAT-041).
 *
 * The microphone records an audio message. Dictation adds text to this draft, including thread replies,
 * and only the ordinary send action posts it (VOI-030 to VOI-034).
 */

/** The shared voice input and Chat's recorder, each a chunk of its own, fetched when a composer shows it (VOI-053). */
const VoiceInput = lazy(() => import("@open-workspace/client-core/voice"));
const VoiceRecorder = lazy(() => import("./VoiceRecorder"));

const emojiPattern = draftPattern(animatedEmoji);

interface MentionOption extends ChatPerson { kind: "person" | "connector" | "organizationAgent" | "agent" | "everyone"; detail?: string; disabled?: boolean; face?: AgentFace; owner?: AgentOwnerBadge; personalAgent?: boolean; organizationAgent?: boolean }

function hasDraggedFiles(transfer: DataTransfer | null): boolean {
  if (!transfer) return false;
  if (transfer.files && transfer.files.length > 0) return true;
  return [...transfer.types].includes("Files");
}

export function Composer({ workspace, activeSurface, appPicker, meetingPicker, taskMention, onCreateTask, onCreateActivity, drafts, voiceMode, onVoiceMode, conversation, thread, me, people, editing, quotePick, reedit, onReeditApplied, onSend, onVoice, onEdit, onCancelEdit, onNotice, label, placeholder }: {
  meetingPicker?: RefObject<(() => void) | null>;
  taskMention?: RefObject<((person: ChatPerson, title: string) => void) | null>;
  onCreateTask?(): void;
  onCreateActivity?(kind: "poll" | "survey"): void;
  appPicker?: RefObject<(() => void) | null>; workspace: string; activeSurface: boolean; drafts: ChatStorage["drafts"]; conversation: ConversationView; thread?: string; me: string; people: ChatPerson[];
  voiceMode: VoiceMode; onVoiceMode(mode: VoiceMode): void;
  quotePick?: { message: ChatMessage }; editing?: ChatMessage; reedit?: { key: number; draft: RecalledText }; onReeditApplied?(): void; onSend(draft: Draft): Promise<void>; onVoice(clip: VoiceDraft): Promise<void>; onEdit(message: ChatMessage, draft: Draft): Promise<void>; onCancelEdit(): void;
  /** Says something short to the person without taking the focus, as the conversation's own notices do. */
  onNotice?(text: string): void;
  label: string; placeholder: string;
}) {
  const t = useT();
  const isEphemeral = conversation.kind === "ephemeral";
  const [composing, setComposing] = useState<ComposerDraft>(() => isEphemeral ? { text: "", picked: [] } : readDraft(drafts.get(conversation.id, thread)));
  const [quoteId, setQuoteId] = useState(() => isEphemeral ? undefined : drafts.get(conversation.id, thread)?.quote);
  const [quotePreview, setQuotePreview] = useState<MessageQuote>();
  const [edited, setEdited] = useState<{ id: string; draft: ComposerDraft }>();
  const writing = editing ? edited?.id === editing.id ? edited.draft : editMessage(editing) : composing;
  const { text, picked } = writing;
  function write(next: ComposerDraft) {
    if (editing) setEdited({ id: editing.id, draft: next });
    else setComposing(next);
  }
  const [attached, setAttached] = useState<QueuedAttachment[]>([]);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const runnerRef = useRef<UploadRunner | null>(null);
  if (!runnerRef.current) runnerRef.current = createUploadRunner(MAX_CONCURRENT_UPLOADS);
  const folderRef = useRef<Promise<string> | undefined>(undefined);
  /** Who waits for an upload's file: a recording's link goes on the clipboard once its file exists (CHAT-173). */
  const uploadWaiters = useRef(new Map<string, { resolve(id: string): void; reject(reason: unknown): void }>());
  useEffect(() => {
    folderRef.current = undefined;
    const runner = createUploadRunner(MAX_CONCURRENT_UPLOADS);
    runnerRef.current = runner;
    return () => { runner.dispose(); };
  }, [conversation.id]);
  const [meeting, setMeeting] = useState<MeetingCard>();
  const [dismissedLinks, setDismissedLinks] = useState<Set<string>>(() => new Set());
  const [resolvedLinks, setResolvedLinks] = useState<Map<string, ResolvedCard>>(() => new Map());
  const [linkPreview, setLinkPreview] = useState<OutsideLinkPreview | null | undefined>(undefined);
  const [dismissedPreviewUrl, setDismissedPreviewUrl] = useState<string>();
  const [formatting, setFormatting] = useState(false);
  const emojiTrigger = useRef<HTMLButtonElement>(null);
  const [emoji, setEmoji] = useState(false);
  const [picking, setPicking] = useState(false);
  const [checking, setChecking] = useState<{ files: string[]; draft: Draft; writing: ComposerDraft }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [mention, setMention] = useState<{ query: string; start: number; index: number }>();
  const [modelStatus, setModel] = useState<"checking" | "ready" | "missing" | "off" | "unavailable">("checking");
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
  const overlay = useRef<HTMLDivElement>(null);
  const composingText = useRef(false);
  const editor = useRef<HTMLDivElement>(null);
  const saved = useRef<EditorRange>({ start: 0, end: 0, direction: "none" });
  const [pending, setPending] = useState<string>();
  const [cursor, setCursor] = useState(saved.current);
  const [linkRange, setLinkRange] = useState<EditorRange>();
  const model = useMemo(() => readRich(writing), [writing]);
  const rich = styled(model) || pending !== undefined;
  const multiline = formatting || rich;
  const view = useMemo(() => emojiDraft(model.text, emojiPattern), [model.text]);
  const undo = useRef<ComposerDraft[]>([]);
  const redo = useRef<ComposerDraft[]>([]);
  function focusEditor() { (editor.current ?? field.current)?.focus(); }
  const completion = useEmojiCompletion(insert);
  function selection(): EditorRange {
    if (editor.current) return readRange(editor.current) ?? saved.current;
    const element = field.current!;
    return { start: view.toSource(element.selectionStart), end: view.toSource(element.selectionEnd), direction: element.selectionDirection };
  }
  const upload = useRef<HTMLInputElement>(null);
  const currentDraft = useRef(composing);
  currentDraft.current = composing;
  const canDraft = conversation.may.post.allowed && !editing && !busy;
  const conversationName = nameOf(conversation, me, t);
  useEffect(() => {
    if (!activeSurface || conversation.encrypted || isEphemeral) return;
    const resource = { workspace, type: CONVERSATION, id: conversation.id };
    return provideSurface(() => ({
      moduleId: "chat", surfaceId: thread ? "chat:thread" : "chat:conversation", providerId: "chat.conversation", resources: [resource],
      contentRefs: [{ resource, ...capability("chat.message.list", { conversation: conversation.id, ...(thread && { thread }), forAssistant: true }, "the open Chat conversation or thread") }],
      viewState: { canDraftReply: canDraft, conversationName },
    }), "editor", canDraft ? (reply) => {
      const draft = currentDraft.current;
      const end = draft.text.length;
      const next = replaceText(draft, end, end, (end ? "\n\n" : "") + reply);
      if (next.text.length > MESSAGE_LIMIT) return false;
      setComposing(next);
      focusEditor();
      return true;
    } : undefined);
  }, [activeSurface, workspace, me, conversation.id, conversation.encrypted, isEphemeral, conversationName, thread, canDraft]);

  const meetReady = Boolean(appById("meet") && appById("meet")!.state !== "planned");
  const [trackInput] = useState(() => createInputHistory(source => emojiDraft(source, emojiPattern).value));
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
    undo.current = [];
    redo.current = [];
    setPending(undefined);
    if (editing) focusEditor();
  }, [editing?.id]);

  // Detect the first outside https URL (excluding workspace links) after a 500 ms typing pause (CHAT-131).
  useEffect(() => {
    if (conversation.encrypted || isEphemeral) {
      setLinkPreview(undefined);
      return;
    }
    const origin = typeof window !== "undefined" ? window.location.origin : undefined;
    const detected = extractFirstOutsideUrl(text, origin);
    const outsideUrl = detected && !googleMeeting(detected) && !parseResourceLink(detected, origin) ? detected : undefined;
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
  }, [text, conversation.id, conversation.encrypted, isEphemeral, dismissedPreviewUrl]);
  useEffect(() => {
    if (!quotePick) return;
    setQuoteId(quotePick.message.id);
    setQuotePreview(quoteOf(quotePick.message));
    focusEditor();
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
      const at = field.current.value.length;
      field.current.setSelectionRange(at, at);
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
  useEffect(() => {
    if (isEphemeral) { drafts.clear(conversation.id, thread); return; }
    drafts.set(conversation.id, thread, { ...composing, ...(quoteId && { quote: quoteId }) });
  }, [drafts, composing, conversation.id, thread, quoteId, isEphemeral]);
  // The field grows with what is written, up to a third of the window.
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    const top = element.scrollTop;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, Math.round(window.innerHeight / 3))}px`;
    element.scrollTop = top;
    if (overlay.current) overlay.current.scrollTop = element.scrollTop;
  }, [text]);

  const options: MentionOption[] = [];
  if (mention) {
    const query = mention.query.toLowerCase();
    const matches = people.filter((person) => person.id !== me && person.name.toLowerCase().includes(query)).slice(0, 8);
    for (const person of matches) {
      const duplicate = matches.some((other) => other.id !== person.id && other.name === person.name);
      options.push({ ...person, kind: "person", detail: person.email ?? (duplicate ? person.id : undefined) });
    }
    if (!isEphemeral && conversation.may.mentionEveryone.allowed && "all".startsWith(query)) {
      options.push({ kind: "everyone", id: "all", name: t("chat.everyone") });
    }
    // The space's own agent acts on a member's message that mentions it (AGH-202).
    const own = isEphemeral ? undefined : conversation.agent;
    if (own && own.name.toLowerCase().includes(query)) {
      options.push({ id: own.id, name: own.name, kind: "agent", detail: t("chat.spaceAgent.mention"), ...agentPortrait(own) });
    }
    for (const agent of isEphemeral ? [] : (conversation.mentionableOrganizationAgents ?? [])) {
      if (agent.name.toLowerCase().includes(query)) options.push({ ...agent, kind: "organizationAgent", detail: t("chat.organizationAgent"), organizationAgent: true, owner: { kind: "organization" } });
    }
    for (const app of isEphemeral ? [] : conversation.mentionableConnectors) {
      if (!app.name.toLowerCase().includes(query)) continue;
      const disabled = app.kind === "mcp" && modelStatus !== "ready";
      const detail = !disabled ? app.description : modelStatus === "checking" ? t("chat.loading")
        : modelStatus === "missing" ? t("chat.task.noModel") : modelStatus === "off" ? t("chat.task.modelOff") : t("chat.task.agentUnavailable");
      options.push({ kind: "connector", id: app.id, name: app.name, detail, disabled });
    }
  }
  const firstApp = options.findIndex(option => option.kind === "agent" || option.kind === "organizationAgent" || option.kind === "connector");
  const active = Math.min(mention?.index ?? 0, options.length - 1);
  useEffect(() => {
    if (active >= 0) document.getElementById(`${pickerId}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [active, pickerId]);

  function suggest(value: string, caret: number, end = caret) {
    if (composingText.current || end !== caret) { setMention(undefined); completion.close(); return; }
    completion.suggest(value, caret);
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
    const next = editedRange(mention.start, caret, `@${name} `);
    const ref = option.kind === "everyone" ? undefined : { kind: option.kind, id: option.id, resource: { workspace, type: CONVERSATION, id: conversation.id } };
    next.picked.push({ ref, start: mention.start, length: name.length + 1 });
    const at = mention.start + name.length + 2;
    commit(next, at);
    setMention(undefined);
  }

  const nextSelection = useRef<{ start: number; end: number; direction: HTMLTextAreaElement["selectionDirection"]; nativeValue?: string } | undefined>(undefined);
  useLayoutEffect(() => {
    const range = nextSelection.current;
    if (!range || !field.current) return;
    nextSelection.current = undefined;
    if (editor.current) {
      saved.current = range;
      setCursor(range);
      placeRange(editor.current, range);
      return;
    }
    if (range.nativeValue === view.value) return;
    field.current.focus();
    field.current.setSelectionRange(view.toField(range.start), view.toField(range.end), range.direction);
  }, [view, writing, rich, pending]);
  function commit(next: RichDraft, start: number, end = start, direction: EditorRange["direction"] = "none") {
    saveEdit(writeRich(next), { start, end, direction });
  }

  function saveEdit(encoded: ComposerDraft, range: EditorRange) {
    if (encoded.text.length > MESSAGE_LIMIT) return;
    undo.current.push(writing);
    if (undo.current.length > 100) undo.current.shift();
    redo.current = [];
    nextSelection.current = range;
    write(encoded);
    setMention(undefined);
    completion.close();
  }

  function styleAt(start: number, end: number) {
    if (start < end || start === 0 || model.text[start - 1] === "\n") {
      return model.styles[start] ?? (model.styles[start - 1] === "pre" ? "pre" : "");
    }
    return model.styles[start - 1] ?? "";
  }

  function editedRange(start: number, end: number, value: string, styles?: string[]) {
    const style = pending ?? styleAt(start, end);
    return changeRich(model, start, end, value, styles ?? Array<string>(value.length).fill(style));
  }

  function editRich(start: number, end: number, value: string) {
    if (model.text.length - (end - start) + value.length > MESSAGE_LIMIT) return;
    const next = editedRange(start, end, value);
    if (!next.text) setPending(undefined);
    else if (!value && model.styles[start]) setPending(model.styles[start]);
    const at = start + value.length;
    commit(next, at);
    suggest(next.text, at);
  }

  function wrap(mark: InlineMark) {
    const { start, end, direction } = selection();
    if (start === end) {
      const style = pending ?? styleAt(start, end);
      if (style === "pre") return;
      nextSelection.current = { start, end, direction };
      setPending(withMark(style, mark, style.includes(mark)));
      return;
    }
    if (!rich && mark !== "`") {
      const result = formatSelection(writing, start, end, mark);
      if (result) saveEdit(result.draft, { start, end, direction });
      return;
    }
    setPending(undefined);
    commit(toggleMark(model, start, end, mark), start, end, direction);
  }

  function format(type: LineFormat) {
    const { start, end, direction } = selection();
    const result = formatLines(model, start, end, type);
    setPending(pending === "pre" ? undefined : result.pending);
    commit(result.next, result.start, result.end, direction);
  }

  function newLine(start: number, end: number, soft: boolean) {
    const { next, caret } = breakLine(model, start, end, soft);
    setPending(undefined);
    commit(next, caret);
  }

  function openLink() {
    const range = selection();
    if (lineFormat(model, range.start) !== "pre" && pending !== "pre") setLinkRange(range);
  }

  function insert(value: string, start = selection().start, end = selection().end) {
    if (model.text.length - (end - start) + value.length > MESSAGE_LIMIT) return;
    commit(editedRange(start, end, value), start + value.length);
  }

  function copySelection(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (!view.slots.length) return;
    const { start, end } = selection();
    if (start === end) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", text.slice(start, end));
    if (event.type === "cut") insert("", start, end);
  }

  function typed(element: HTMLTextAreaElement, type: string) {
    const input = view.read(element.value, element.selectionStart, beforeInput.current);
    beforeInput.current = undefined;
    if (input.text.length > MESSAGE_LIMIT) return;
    const next = trackInput(writing, input.text, input.caret, type, input.range);
    redo.current = [];
    // Keep the browser's own caret and scroll unless rendering collapsed a newly typed or pasted token.
    if (!composingText.current) {
      nextSelection.current = { start: input.caret, end: input.caret, direction: "none", nativeValue: element.value };
    }
    write(next);
    suggest(input.text, input.caret);
  }

  useEffect(() => {
    if (!taskMention || editing) return;
    taskMention.current = (person, title) => {
      const at = model.text.length;
      const prefix = at ? "\n" : "";
      const text = prefix + "@" + person.name + " " + title + " ";
      if (at + text.length > MESSAGE_LIMIT) { onNotice?.(t("chat.tooLong")); return; }
      const next = editedRange(at, at, text);
      next.picked.push({
        ref: { kind: "person", id: person.id, resource: { workspace, type: CONVERSATION, id: conversation.id } },
        start: at + prefix.length, length: person.name.length + 1,
      });
      commit(next, at + text.length);
      field.current?.focus();
    };
    return () => { taskMention.current = null; };
  }, [taskMention, editing, writing, conversation.id, workspace]);

  useEffect(() => {
    if (!appPicker || !activeSurface) return;
    appPicker.current = () => {
      const at = model.text.length;
      const prefix = at && !/\s$/.test(model.text) ? " @" : "@";
      insert(prefix, at, at);
      suggest(model.text + prefix, at + prefix.length);
    };
    return () => { appPicker.current = null; };
  }, [activeSurface, appPicker, editing, writing]);

  /** Uploads files from the device into the sender's Drive, in the conversation's folder (CHAT-042, CHAT-151). */
  const shareFiles = conversation.may.shareFiles ?? { allowed: true as const };
  const canAttachFiles = !isEphemeral && !editing && shareFiles.allowed;
  const shareFilesReason = shareFiles.allowed ? undefined : t(`chat.why.${shareFiles.why}`);
  const postPermission = conversation.may.post ?? { allowed: true as const };
  function addDriveFiles(files: WorkspaceFile[]) {
    setAttached(current => [
      ...current,
      ...files.filter(file => !current.some(entry => entry.id === file.id)).map((file): QueuedAttachment => ({
        key: `drive-${file.id}`, drive: file, id: file.id, name: file.name, state: "ready",
        preview: file.preview?.startsWith("data:image/") ? file.preview : undefined,
      })),
    ]);
  }
  useEffect(() => {
    if (!activeSurface || thread) return;
    function accept() {
      const file = takeFileDraft(conversationRoute(conversation.id));
      if (!file) return;
      if (!canAttachFiles || !postPermission.allowed || busy || attached.length >= 20) {
        setError(shareFilesReason ?? t("chat.attachment.unavailable"));
        return;
      }
      addDriveFiles([file]);
      requestAnimationFrame(focusEditor);
    }
    accept();
    window.addEventListener("hashchange", accept);
    return () => window.removeEventListener("hashchange", accept);
  }, [conversation.id, activeSurface, thread, canAttachFiles, postPermission.allowed, shareFilesReason, busy, attached.length, t]);
  function addMeeting() {
    setMeeting({ title: t("chat.meeting") });
    requestAnimationFrame(focusEditor);
  }
  useEffect(() => {
    if (!meetingPicker || !activeSurface || !meetReady || !postPermission.allowed || editing || isEphemeral) return;
    meetingPicker.current = addMeeting;
    return () => { meetingPicker.current = null; };
  }, [meetingPicker, activeSurface, meetReady, postPermission.allowed, editing, isEphemeral, t]);
  const postReason = postPermission.allowed ? undefined : t(`chat.why.${postPermission.why}`);

  function resolveUploadFolder() {
    return folderRef.current ??= chatApi.uploadFolder(conversation.id)
      .then((result) => result.folder)
      .catch((failure) => {
        folderRef.current = undefined;
        throw failure;
      });
  }

  function scheduleUpload(key: string, file: File, name: string) {
    const runner = runnerRef.current;
    if (!runner) return;
    runner.enqueue(key, async () => {
      try {
        const folder = await resolveUploadFolder();
        if (runner.isCancelled(key)) return;
        const viewer = viewerFor({ name, mediaType: file.type });
        let preview: string | undefined;
        if (viewer === "image" || viewer === "video") {
          const thumbs = await import("@open-workspace/client-core/thumbnails");
          preview = viewer === "image" ? await thumbs.imageThumbnail(file) : await thumbs.videoThumbnail(file);
        }
        if (runner.isCancelled(key)) return;
        const made = await createFile("upload", folder, { name, blob: file, preview });
        if (runner.isCancelled(key)) return;
        uploadWaiters.current.get(key)?.resolve(made.id);
        uploadWaiters.current.delete(key);
        setAttached((current) => current.map((entry) => entry.key === key
          ? { ...entry, id: made.id, name: made.name, state: "ready", preview: preview ?? entry.preview, error: undefined }
          : entry));
      } catch (failure) {
        uploadWaiters.current.get(key)?.reject(failure);
        uploadWaiters.current.delete(key);
        if (runner.isCancelled(key)) return;
        setAttached((current) => current.map((entry) => entry.key === key
          ? { ...entry, state: "failed", error: errorText(failure) }
          : entry));
      }
    });
  }

  function enqueueFiles(files: File[], captured?: QueuedAttachment["captured"], replaces?: string): string[] {
    if (!files.length || isEphemeral || editing) return [];
    if (!shareFiles.allowed) {
      setError(shareFilesReason ?? shareFiles.reason);
      return [];
    }
    setError("");
    const stamp = new Date().toISOString().slice(0, 19).replace("T", " ");
    const entries: QueuedAttachment[] = files.map((file, index) => {
      const fallback = files.length > 1
        ? `${t("chat.pastedImage")} ${stamp} (${index + 1}).png`
        : `${t("chat.pastedImage")} ${stamp}.png`;
      return {
        key: `upload-${crypto.randomUUID()}`,
        name: file.name || fallback,
        state: "uploading",
        file,
        ...(captured ? { captured } : {}),
      };
    });
    if (replaces) {
      const runner = runnerRef.current;
      if (!runner || runner.isCancelled(replaces)) return [];
      runner.cancel(replaces);
      setAttached(current => current.flatMap(entry => entry.key === replaces ? entries : [entry]));
    } else {
      setAttached(current => [...current, ...entries]);
    }
    for (const entry of entries) {
      if (entry.file) scheduleUpload(entry.key, entry.file, entry.name);
    }
    return entries.map((entry) => entry.key);
  }

  function retryAttachment(key: string) {
    const found = attached.find((entry) => entry.key === key);
    if (!found || found.state !== "failed" || !found.file) return;
    setError("");
    setAttached((current) => current.map((entry) => entry.key === key
      ? { ...entry, state: "uploading", error: undefined }
      : entry));
    scheduleUpload(found.key, found.file, found.name);
  }

  function removeAttachment(key: string) {
    uploadWaiters.current.get(key)?.reject(new Error("removed"));
    uploadWaiters.current.delete(key);
    runnerRef.current?.cancel(key);
    setAttached((current) => current.filter((entry) => entry.key !== key));
  }

  /*
   * Captures (CHAT-172, CHAT-173): a screenshot or a screen recording made here ends in this composer's queue, never
   * sent by itself, and on the clipboard: a picture as itself, a recording as its file's link, which is what a
   * browser's clipboard takes.
   */
  const form = useFormFactor();
  const recordingState = useSyncExternalStore(screenRecording.subscribe, screenRecording.state);
  const calling = useSyncExternalStore(watchInCall, inCall);
  const inHome = useHomePane();
  const place = useMemo(() => ({ conversation: conversation.id, ...(thread ? { thread } : {}) }), [conversation.id, thread]);
  const recordingHere = recordingState.phase !== "idle" && sameRecordingPlace(recordingState, place) ? recordingState : undefined;
  // While this composer is shown, a recording made here is seen in its panel; elsewhere it stands in the dock (CAP-003).
  useEffect(() => screenRecording.show(place), [place]);
  const [shot, setShot] = useState<{ Annotator: typeof import("@open-workspace/client-core/annotator").default; image: HTMLCanvasElement | ImageBitmap; replaces?: QueuedAttachment }>();
  const [recordingOptions, setRecordingOptions] = useState(false);
  const capturable = canAttachFiles && postPermission.allowed && form !== "mobile" && canCapture();
  const recordingReason = calling ? t("chat.capture.inCall") : recordingState.phase !== "idle" && !recordingHere ? t("chat.capture.elsewhere") : undefined;
  // A page newer than its server, during an upgrade, is told nothing about captures: then none is offered.
  const allowed = conversation.capture as ConversationView["capture"] | undefined;
  const offer: CaptureOffer = {
    screenshot: capturable && Boolean(allowed?.screenshots),
    recording: capturable && Boolean(allowed?.screenRecording) && canRecord(),
    ...(recordingReason ? { recordingReason } : {}),
  };
  const fileLink = (id: string) => new URL(`/#/file/${encodeURIComponent(id)}`, window.location.origin).href;
  // Video messages (CHAT-166): the sender's camera from the button beside the microphone, where the organization offers them.
  const [VideoMessage, setVideoMessage] = useState<typeof import("./VideoMessage").VideoMessage>();
  // Resolve optional tools before rendering so a failed chunk stays local to the draft.
  async function openVideoMessage() {
    setError("");
    try {
      const tool = await import("./VideoMessage");
      setVideoMessage(() => tool.VideoMessage);
    } catch {
      setError(t("chat.capture.loadFailed"));
    }
  }
  const [videoChecking, setVideoChecking] = useState<Draft>();
  // Not on a phone, where the microphone stands in Send's place and the row has no room, as for the captures.
  const videoMessages = form !== "mobile" && canAttachFiles && postPermission.allowed && Boolean(allowed?.videoMessage) && canRecord() && Boolean(navigator.mediaDevices?.getUserMedia);
  /** Uploads the recording to the sender's Drive as any upload is, then sends it as a video message from the composer. */
  async function sendVideoMessage(recording: Recording) {
    const name = captureFileName(t("chat.video.fileName"), new Date(), recording.extension);
    const file = new File([recording.blob], name, { type: recording.mediaType });
    const folder = await resolveUploadFolder();
    const thumbs = await import("@open-workspace/client-core/thumbnails");
    const preview = await thumbs.videoThumbnail(file).catch(() => undefined);
    const made = await createFile("upload", folder, { name, blob: file, ...(preview ? { preview } : {}) });
    const draft: Draft = { text: "", files: [made.id], clip: { kind: "video", seconds: recording.seconds, width: recording.width, height: recording.height }, ...(quoteId ? { quote: quoteId } : {}) };
    // Who cannot open it, and whether people from outside are here, is asked as for any file (CHAT-041); the composer's
    // own text and attachments stay as they were.
    const check = await chatApi.checkFiles(conversation.id, [made.id]);
    setVideoMessage(undefined);
    if (check.external || check.files.some((entry) => entry.cannotOpen.length)) { setVideoChecking(draft); return; }
    await sendVideoDraft(draft);
  }
  async function sendVideoDraft(draft: Draft) {
    try {
      await onSend(draft);
      setQuoteId((current) => current === draft.quote ? undefined : current);
    } catch (failure) {
      setError(errorText(failure));
    }
  }

  async function annotate(image: HTMLCanvasElement | ImageBitmap, replaces?: QueuedAttachment) {
    try {
      const { default: Annotator } = await import("@open-workspace/client-core/annotator");
      setShot({ Annotator, image, replaces });
    } catch {
      setError(t("chat.capture.loadFailed"));
    }
  }

  async function takeScreenshot() {
    if (!offer.screenshot) return;
    setError("");
    const picked = await captureSource().pick({ purpose: "still", excludeSelf: false });
    if ("problem" in picked) {
      if (picked.problem !== "dismissed") setError(t(`chat.capture.problem.${picked.problem}`));
      return;
    }
    try {
      void annotate(await grabFrame(picked.stream));
    } catch {
      setError(t("chat.capture.problem.failed"));
    } finally {
      // One frame was all that was asked for: the browser's "sharing" bar goes away with the stream.
      stopCapture(picked.stream);
    }
  }

  function annotated(png: Promise<Blob>) {
    const taken = shot;
    setShot(undefined);
    if (!taken) return;
    if (taken.replaces) {
      const { key, name } = taken.replaces;
      // Keep the old attachment until export succeeds and never send the original during export.
      setBusy(true);
      void png.then((blob) => {
        const file = new File([blob], `${name.replace(/\.[^.]+$/, "")}.png`, { type: "image/png" });
        enqueueFiles([file], taken.replaces?.captured, key);
      }).catch(() => setError(t("chat.capture.problem.failed"))).finally(() => setBusy(false));
      return;
    }
    // Still inside the click that confirmed, which is when a browser lets a page write to the clipboard.
    const copied = workspaceClipboard().copyImage(png);
    void png.then(async (blob) => {
      enqueueFiles([new File([blob], captureFileName(t("chat.capture.screenshotName"), new Date(), "png"), { type: "image/png" })], "screenshot");
      onNotice?.(t((await copied) ? "chat.capture.addedAndCopied" : "chat.capture.addedNotCopied"));
    }).catch(() => setError(t("chat.capture.problem.failed")));
    focusEditor();
  }

  async function editPicture(entry: QueuedAttachment, picture: HTMLImageElement) {
    try {
      void annotate(await createImageBitmap(picture), entry);
    } catch {
      setError(t("chat.capture.problem.failed"));
    }
  }

  async function startScreenRecording(options: { narrate: boolean; sound: boolean }) {
    setRecordingOptions(false);
    setError("");
    const outcome = await screenRecording.start({ ...place, inHome, ...options, maxSeconds: allowed?.screenRecordingSeconds ?? SCREEN_RECORDING_SECONDS });
    if (!outcome.started) {
      if (outcome.problem && outcome.problem !== "recording") setError(t(`chat.capture.problem.${outcome.problem}`));
      return;
    }
    if (options.narrate && !outcome.narrated) onNotice?.(t("chat.capture.noMicrophone"));
  }

  function addRecording() {
    const recording = screenRecording.take();
    if (!recording) return;
    const file = new File([recording.blob], captureFileName(t("chat.capture.recordingName"), new Date(), recording.extension), { type: recording.mediaType });
    const [key] = enqueueFiles([file], "recording");
    if (!key) return;
    // The link exists once the file is uploaded; the clipboard is given it as a promise inside this click.
    const link = new Promise<string>((resolve, reject) => uploadWaiters.current.set(key, { resolve: (id) => resolve(fileLink(id)), reject }));
    link.catch(() => {});
    void workspaceClipboard().copyFile(file, link).then((copied) => onNotice?.(t(copied ? "chat.capture.addedLinkCopied" : "chat.capture.addedNotCopied")));
    focusEditor();
  }

  function copyRecordingLink(entry: QueuedAttachment) {
    if (!entry.id || !entry.file) return;
    void workspaceClipboard().copyFile(entry.file, fileLink(entry.id)).then((copied) => onNotice?.(t(copied ? "chat.capture.linkCopied" : "chat.capture.notCopied")));
  }

  function pasted(event: ClipboardEvent<HTMLElement>) {
    const content = pastedRich(event.clipboardData.getData("text/html"));
    const plain = event.clipboardData.getData("text/plain").replaceAll("\r\n", "\n");
    const imported = content && (styled(content) || !plain || /https?:\/\//i.test(content.text)) ? content : undefined;
    if (imported || (rich && plain)) {
      event.preventDefault();
      const { start, end } = selection();
      const value = imported?.text ?? plain;
      if (model.text.length - (end - start) + value.length <= MESSAGE_LIMIT) {
        commit(editedRange(start, end, value, imported?.styles), start + value.length);
      }
      return;
    }
    if (isEphemeral || editing) return;
    const fromFiles = [...event.clipboardData.files].filter((file) => file.type.startsWith("image/"));
    const fromItems = fromFiles.length ? [] : [...event.clipboardData.items]
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter((file): file is File => Boolean(file));
    const images = fromFiles.length ? fromFiles : fromItems;
    if (!images.length) return;
    event.preventDefault();
    enqueueFiles(images);
  }

  function onDragEnter(event: DragEvent<HTMLDivElement>) {
    if (isEphemeral || editing || !hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  }

  function onDragOver(event: DragEvent<HTMLDivElement>) {
    if (isEphemeral || editing || !hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = shareFiles.allowed ? "copy" : "none";
    if (!dragging) setDragging(true);
  }

  function onDragLeave(event: DragEvent<HTMLDivElement>) {
    if (isEphemeral || editing) return;
    if (dragDepth.current > 0) dragDepth.current -= 1;
    if (dragDepth.current === 0 || !event.currentTarget.contains(event.relatedTarget as Node | null)) {
      dragDepth.current = 0;
      setDragging(false);
    }
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    dragDepth.current = 0;
    setDragging(false);
    if (isEphemeral || editing || !hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    const dropped = [...event.dataTransfer.files];
    if (dropped.length) enqueueFiles(dropped);
  }

  const linkKeyOf = (link: Pick<StoredResourceLink, "ref" | "target">) => JSON.stringify([link.ref.type, link.ref.id, link.target ?? null]);
  const extractedLinks = useMemo(() => isEphemeral ? [] : extractWorkspaceLinks(text, { limit: 5 }), [isEphemeral, text]);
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
    const readyFiles = isEphemeral ? [] : readyAttachmentIds(attached);
    const detected = isEphemeral ? [] : extractWorkspaceLinks(text, { limit: 5 });
    const keptLinks: StoredResourceLink[] | undefined = detected.length > 0
      ? detected
        .filter((link) => !dismissedLinks.has(linkKeyOf(link)))
        .map((link) => ({ url: link.url, ref: link.ref, ...(link.target ? { target: link.target } : {}) }))
      : undefined;
    return {
      text: text.trim() ? text : "", mentions, ...(everyone ? { everyone: true } : {}),
      ...(readyFiles.length ? { files: readyFiles } : {}),
      ...(keptLinks !== undefined ? { links: keptLinks } : {}),
      ...(meeting && !isEphemeral ? { meeting } : {}),
      ...(!isEphemeral && linkPreview !== undefined ? { linkPreview } : {}),
      ...(thread && !isEphemeral ? { thread } : {}), ...(!editing && !isEphemeral && quoteId && { quote: quoteId }),
    };
  }
  const uploadsSettled = canSendAttachments(attached);
  const empty = !text.trim() && !attached.length && !meeting;

  const voice = !isEphemeral && !editing && postPermission.allowed;
  const canRecordVoice = voice && !conversation.encrypted && conversation.may.voiceMessage?.allowed !== false;
  const [canDictate, setCanDictate] = useState(false);
  const dictating = !canRecordVoice || (canDictate && voiceMode === "dictate");
  // Names likely to be said, for engines that take hints: the conversation's people (VOI-009).
  const hints = people.map((person) => person.name.slice(0, VOICE_LIMITS.hintLength)).filter(Boolean).slice(0, VOICE_LIMITS.hints);
  function heard(next: string, _ending: VoiceEnding, cursor: number) {
    if (!postPermission.allowed) return;
    const transcript = view.read(next, cursor);
    let said = spokenInto(model, transcript.text.slice(0, MESSAGE_LIMIT));
    if (rich) {
      const from = Math.min(selection().start, transcript.caret);
      const to = model.text.length - (transcript.text.length - transcript.caret);
      said = writeRich(editedRange(from, to, transcript.text.slice(from, transcript.caret)));
      if (said.text.length > MESSAGE_LIMIT) return;
    }
    saveEdit(said, { start: transcript.caret, end: transcript.caret, direction: "none" });
  }

  async function submit(draft = draftOf(), checked = false, sentText = writing) {
    if (busy) return;
    if (!uploadsSettled) {
      setError(t("chat.upload.waitBeforeSend"));
      return;
    }
    if (!draft.text && !draft.files?.length && !draft.meeting) return;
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
    if (editor.current) nextSelection.current = { start: 0, end: 0, direction: "none" };
    setPending(undefined);
    undo.current = [];
    redo.current = [];
    setComposing({ text: "", picked: [] });
    completion.close();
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

  function keyDown(event: KeyboardEvent<HTMLElement>) {
    // While the microphone listens, Enter and Escape end the listening and are the voice input's: it has taken the key already.
    if (composingText.current || isComposing(event) || event.defaultPrevented) return;
    if (completion.keyDown(event)) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z" && (rich || redo.current.length)) {
      const from = event.shiftKey ? redo : undo;
      const to = event.shiftKey ? undo : redo;
      const entry = from.current.pop();
      if (entry) {
        event.preventDefault();
        to.current.push(writing);
        const end = readRich(entry).text.length;
        nextSelection.current = { start: end, end, direction: "none" };
        setPending(undefined);
        write(entry);
      }
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && (event.code === "Digit8" || event.key.toLowerCase() === "x")) {
      event.preventDefault();
      if (!event.repeat && currentLine !== "pre") {
        setFormatting(true);
        if (event.code === "Digit8") format("bullet");
        else wrap("~");
      }
      return;
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
      const key = event.key.toLowerCase();
      if (key === "b" || key === "i" || key === "u" || key === "k") {
        event.preventDefault();
        if (!event.repeat) {
          setFormatting(true);
          if (key === "k") openLink();
          else wrap(key === "b" ? "*" : key === "i" ? "_" : "U");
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
    if (event.key === "Enter") {
      if (!event.shiftKey && (!multiline || event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        void submit();
      } else if (rich) {
        event.preventDefault();
        const { start, end } = selection();
        newLine(start, end, event.shiftKey);
      }
    }
  }

  const currentStyle = pending ?? (rich ? styleAt(cursor.start, cursor.end) : "");
  const currentLine = pending === "pre" ? "pre" : rich ? lineFormat(model, cursor.start) : undefined;
  const action = editing ? t("chat.saveEdit") : t("chat.send");
  const controls = completion.selected ? completion.id : active >= 0 ? pickerId : undefined;
  const selected = completion.selected ?? (active >= 0 ? `${pickerId}-${active}` : undefined);
  return <div
    className={`ch-composer ${editing ? "editing" : ""} ${dragging ? "drag-over" : ""}`}
    data-drag-over={dragging ? "true" : undefined}
    onDragEnter={onDragEnter}
    onDragOver={onDragOver}
    onDragLeave={onDragLeave}
    onDrop={onDrop}
  >
    {!editing && quoteId && <div className="ch-draft-quote">
      {quotePreview && <Quote quote={quotePreview} me={me}/>}
      <button type="button" aria-label={t("chat.quote.cancel")} onClick={() => { setQuoteId(undefined); setQuotePreview(undefined); focusEditor(); }}><X size={16}/></button>
    </div>}
    {editing && <div className="ch-editing">{t("chat.editingMessage")}<button type="button" onClick={onCancelEdit}>{t("chat.cancel")}</button></div>}
    {completion.menu}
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
      {formatting && <Formatting id={toolbarId} style={currentStyle} line={currentLine} wrap={wrap} format={format} link={openLink}/>}
      {linkRange && <InsertLink initial={model.text.slice(linkRange.start, linkRange.end)}
        onClose={() => { setLinkRange(undefined); focusEditor(); }}
        onInsert={value => {
          const { start, end } = linkRange;
          const prefix = !value.startsWith("[") && start && !/\s/.test(model.text[start - 1]) ? " " : "";
          const suffix = !value.startsWith("[") && end < model.text.length && !/\s/.test(model.text[end]) ? " " : "";
          const link = prefix + value + suffix;
          commit(changeRich(model, start, end, link, Array<string>(link.length).fill("")), start + link.length);
          setLinkRange(undefined);
        }}/>}
      {dragging && <div className="ch-drop-banner" role="status"><Upload size={16} aria-hidden="true"/><span>{t("chat.dropFilesHint")}</span></div>}
      {(attached.length > 0 || meeting) && <div className="ch-attached" role="list" aria-label={t("chat.attachmentsQueue")}>
        {attached.map((entry) => {
          return <div key={entry.key} role="listitem" className={`ch-queue-item ${entry.state}`} data-upload-state={entry.state} data-file-name={entry.name}>
            <AttachmentButton entry={entry} onEdit={picture => void editPicture(entry, picture)}/>
            {entry.state === "failed" && entry.file && (
              <button type="button" className="ch-queue-retry" aria-label={t("chat.upload.retryAttachment", { name: entry.name })} title={t("chat.retry")} onClick={() => retryAttachment(entry.key)}>
                <RefreshCw size={14} aria-hidden="true"/><span>{t("chat.retry")}</span>
              </button>
            )}
            {entry.captured === "recording" && entry.state === "ready" && entry.id && (
              <button type="button" className="ch-queue-edit" aria-label={t("chat.capture.copyLink", { name: entry.name })} title={t("chat.capture.copyLink", { name: entry.name })} onClick={() => copyRecordingLink(entry)}>
                <Copy size={14} aria-hidden="true"/>
              </button>
            )}
            <button type="button" className="ch-queue-remove" aria-label={t("chat.removeAttachment", { name: entry.name })} title={t("chat.removeAttachment", { name: entry.name })} onClick={() => removeAttachment(entry.key)}>
              <X size={14} aria-hidden="true"/>
            </button>
          </div>;
        })}
        {meeting && <span className="ch-chip file" role="listitem"><VideoCall size={14}/>{t("chat.meeting")}<button type="button" aria-label={t("chat.removeMeeting")} onClick={() => setMeeting(undefined)}><X size={14}/></button></span>}
      </div>}
      <div className="ch-draft">
        {rich && <RichEditor editor={editor} draft={model} slots={view.slots} label={label} disabled={!postPermission.allowed}
          composing={composingText} controls={controls} selected={selected} onKeyDown={keyDown} onPaste={pasted}
          onEdit={editRich} onBreak={newLine} onSelect={range => {
            const moved = saved.current.start !== range.start || saved.current.end !== range.end;
            if (moved && styled(model)) setPending(undefined);
            saved.current = range;
            setCursor(range);
            field.current?.setSelectionRange(view.toField(range.start), view.toField(range.end));
            suggest(model.text, range.start, range.end);
          }} onBlur={() => { setMention(undefined); completion.close(); }}/>}
        <textarea hidden={rich} ref={field} rows={1} aria-label={label} placeholder={postReason ?? placeholder} value={view.value}
          maxLength={MESSAGE_LIMIT - (text.length - view.value.length)} disabled={!postPermission.allowed}
          aria-autocomplete="list" aria-controls={controls} aria-activedescendant={selected}
          onBlur={() => { setMention(undefined); completion.close(); }}
          onCompositionStart={() => { composingText.current = true; setMention(undefined); completion.close(); }}
          onCompositionEnd={event => {
            composingText.current = false;
            suggest(text, view.toSource(event.currentTarget.selectionStart));
          }}
          onInput={event => typed(event.currentTarget, (event.nativeEvent as InputEvent).inputType)}
          onCopy={copySelection} onCut={copySelection} onPaste={pasted} onKeyDown={keyDown}
          onScroll={event => { if (overlay.current) overlay.current.scrollTop = event.currentTarget.scrollTop; }}
          onSelect={() => { const { start, end } = selection(); suggest(text, start, end); }}/>
        {!rich && view.slots.length > 0 && <div className="ch-draft-art" ref={overlay} aria-hidden="true">
          {view.slots.map(({ at, token }, index) => <Fragment key={index}>
            {view.value.slice(index ? view.slots[index - 1].at + 1 : 0, at)}
            <span className="ch-draft-slot">{emojiSpace}<EmojiGlyph value={token}/></span>
          </Fragment>)}
          {view.value.slice(view.slots[view.slots.length - 1].at + 1)}{"\u200b"}
        </div>}
      </div>
      {activeLinks.length > 0 && (
        <div className="ch-composer-links" data-testid="composer-link-previews">
          {activeLinks.map((link) => {
            const key = linkKeyOf(link);
            const card = resolvedLinks.get(key);
            return (
              <div key={key} className="ch-composer-link-item">
                <ResourceCard
                  card={card ?? { ref: link.ref, state: "restricted", url: link.url }}
                  openInNewTab={isDriveFileCardType(link.ref.type)}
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
      {recordingOptions && !recordingHere && <RecordingOptions canNarrate={Boolean(navigator.mediaDevices?.getUserMedia)}
        onStart={(options) => void startScreenRecording(options)} onCancel={() => setRecordingOptions(false)}/>}
      {recordingHere && <RecordingPanel state={recordingHere} onPause={screenRecording.pause} onResume={screenRecording.resume} onStop={screenRecording.stop}
        onDiscard={screenRecording.discard} onAdd={addRecording} onAgain={() => { screenRecording.discard(); setRecordingOptions(true); }}/>}
      <div className="ch-tools" data-empty={empty}>
        {!isEphemeral && <PopoverPlacement side="top">
          <Popover className="ch-plus" label={t("chat.add")} icon={<Plus size={24}/>} align="start">
            <button type="button" disabled={!canAttachFiles} title={shareFilesReason} onClick={() => upload.current?.click()}><Paperclip size={20}/>{t("chat.uploadFromDevice")}</button>
            <button type="button" disabled={!canAttachFiles} title={shareFilesReason} onClick={() => setPicking(true)}><FolderOpen size={20}/>{t("chat.addFromDrive")}</button>
            {!editing && (onCreateTask || onCreateActivity) && <>
              <hr/>
              {onCreateTask && <button type="button" onClick={onCreateTask}><CircleCheck size={20}/>{t("chat.tasks.new")}</button>}
              {onCreateActivity && <>
                <button type="button" onClick={() => onCreateActivity("poll")}><ListChecks size={20}/>{t("chat.poll.create")}</button>
                <button type="button" onClick={() => onCreateActivity("survey")}><FileText size={20}/>{t("chat.survey.create")}</button>
              </>}
            </>}
            {/* A composer too narrow for the capture button keeps its two entries here (CHAT-172). */}
            {!editing && offer.screenshot && <button type="button" className="ch-narrow-only" onClick={() => void takeScreenshot()}><Scissors className="ch-screenshot-icon" size={20}/>{t("chat.capture.screenshot")}</button>}
            {!editing && offer.recording && <button type="button" className="ch-narrow-only" disabled={Boolean(offer.recordingReason)} title={offer.recordingReason} onClick={() => setRecordingOptions(true)}><ScreenRecord size={20}/>{t("chat.capture.recording")}</button>}
          </Popover>
        </PopoverPlacement>}
        <button type="button" className={formatting ? "on" : undefined} aria-pressed={formatting} aria-expanded={formatting} aria-controls={formatting ? toolbarId : undefined} aria-label={t("chat.formatting")} title={t("chat.formatting")} onMouseDown={event => event.preventDefault()} onClick={() => { setFormatting(!formatting); focusEditor(); }}><Type size={24}/></button>
        <span className="ch-emoji-holder">
          <button ref={emojiTrigger} type="button" aria-expanded={emoji} aria-label={t("chat.addEmoji")} title={t("chat.addEmoji")} onClick={() => setEmoji(!emoji)}><Smile size={24}/></button>
          {emoji && <EmojiPicker trigger={emojiTrigger} onPick={(value) => { setEmoji(false); insert(value); }} onClose={() => setEmoji(false)}/>}
        </span>
        {!isEphemeral && !editing && <CaptureButton offer={offer}
          {...(recordingHere?.phase === "recording" ? { running: { seconds: recordingHere.seconds } } : {})}
          onScreenshot={() => void takeScreenshot()} onRecording={() => setRecordingOptions(true)} onStop={screenRecording.stop}/>}
        {!isEphemeral && !editing && videoMessages && <button type="button" className="ch-video-message" aria-label={t("chat.video.record")} title={t("chat.video.record")}
          onClick={() => void openVideoMessage()}>
          <svg width="24" height="24" viewBox="0 0 36 36" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="3">
            <rect x="3" y="9" width="19.5" height="18" rx="4"/>
            <path d="M27 16q0-1 .7-1.7l3.6-3.6a1 1 0 0 1 1.7.7v13.2a1 1 0 0 1-1.7.7l-3.6-3.6Q27 21 27 20Z"/>
          </svg>
        </button>}
        {voice && <div className="ch-voice-tools">
          {canRecordVoice && <Suspense fallback={null}>
            <VoiceRecorder selected={!dictating} maxSeconds={conversation.voiceMessageSeconds ?? VOICE_MESSAGE_SECONDS} onSend={async clip => {
              await onVoice({ ...clip, ...(quoteId && { quote: quoteId }) });
              setQuoteId(current => current === quoteId ? undefined : current);
            }}/>
          </Suspense>}
          <Suspense fallback={null}>
            <VoiceInput use={CHAT_VOICE_USE} editor={field} onText={heard}
              dictation={{ label: t("chat.voice.dictate"), editor, selected: dictating, onAvailable: setCanDictate }}
              {...(hints.length ? { hints } : {})} {...(conversation.encrypted ? { encrypted: true } : {})}/>
          </Suspense>
          {canRecordVoice && canDictate && <Popover className="ch-voice-more" label={t("chat.voice.choose")} icon={<ChevronDown size={16}/>}>
            <button type="button" aria-pressed={!dictating} onClick={() => onVoiceMode("record")}>
              <Mic size={20}/><span>{t("chat.voice.messageMode")}<small>{t("chat.voice.messageHelp")}</small></span>
              {!dictating && <Check size={18}/>}
            </button>
            <button type="button" aria-pressed={dictating} onClick={() => onVoiceMode("dictate")}>
              <SpeechToText size={20}/><span>{t("chat.voice.dictate")}<small>{t("chat.voice.dictateHelp")}</small></span>
              {dictating && <Check size={18}/>}
            </button>
          </Popover>}
        </div>}
        <span className="ch-grow"/>
        <button type="button" className="ch-send" aria-label={action} aria-keyshortcuts={multiline ? "Control+Enter Meta+Enter" : "Enter"}
          title={postReason ?? (multiline ? `${action} (${shortcutText("Mod+Enter")})` : action)}
          disabled={!postPermission.allowed || empty || busy || !uploadsSettled} onClick={() => void submit()}>{editing ? <Check size={24}/> : <Send size={24} filled={!empty}/>}</button>
      </div>
      <input ref={upload} type="file" multiple hidden aria-label={t("chat.uploadFromDevice")} onChange={(event) => { enqueueFiles([...event.target.files ?? []]); event.target.value = ""; }}/>
    </div>
    {linkPreview && <OutsideLinkPreviewCard preview={linkPreview} onRemove={() => { setDismissedPreviewUrl(linkPreview.url); setLinkPreview(null); }}/>}
    {error && <p className="ch-error" role="alert">{error}</p>}
    {VideoMessage && <VideoMessage maxSeconds={allowed?.videoMessageSeconds ?? VIDEO_MESSAGE_SECONDS} onSend={sendVideoMessage} onClose={() => setVideoMessage(undefined)}/>}
    {shot && <shot.Annotator image={shot.image} {...(shot.replaces ? {} : { confirmLabel: t("chat.capture.addToMessage") })} onDone={annotated} onCancel={() => { setShot(undefined); focusEditor(); }}/>}
    {/* The workspace's one picker (OD3): a message carries at most 20 files, those still uploading among them; uploads go to Chat/<conversation>. */}
    {picking && <FilePicker title={t("chat.addFromDrive")} action={t("chat.insert")} multiple protectedFiles limit={Math.max(0, 20 - attached.filter((entry) => !entry.id).length)}
      already={attached.flatMap((entry) => entry.id ? [entry.id] : [])} {...(shareFiles.allowed ? { uploadFolder: resolveUploadFolder } : {})}
      onClose={() => setPicking(false)} onPick={({ files }) => {
      setPicking(false);
      addDriveFiles(files);
    }}/>}
    {videoChecking && <ConversationFileAccess conversation={conversation} files={videoChecking.files ?? []} onClose={() => setVideoChecking(undefined)}
      onSend={async () => { const draft = videoChecking; setVideoChecking(undefined); await sendVideoDraft(draft); }}/>}
    {checking && <ConversationFileAccess conversation={conversation} files={checking.files} onClose={() => setChecking(undefined)}
      onSend={async () => { const { draft, writing: sentText } = checking; setChecking(undefined); await submit(draft, true, sentText); }}/>}
  </div>;
}
