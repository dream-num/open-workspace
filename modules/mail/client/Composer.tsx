import { useEffect, useImperativeHandle, useRef, useState, type ClipboardEvent, type KeyboardEvent, type Ref } from "react";
import { flushSync } from "react-dom";
import type { Availability } from "@open-workspace/core/capability";
import type { AddressBookEntry } from "@open-workspace/core/address-book";
import type { FileAccessCheck } from "@open-workspace/core/file-sending";
import { describe } from "@open-workspace/client-core/apps";
import { FileAccessDialog, needsAccessDialog } from "@open-workspace/client-core/files/FileAccessDialog";
import { FilePicker } from "@open-workspace/client-core/files/FilePicker";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { can, type WorkspaceFile } from "@open-workspace/client-core/model";
import { PeopleList, type PickerEntry } from "@open-workspace/client-core/people/PeoplePicker";
import { searchAddressBook } from "@open-workspace/client-core/people/directory";
import { errorText, ShareDialog } from "@open-workspace/client-core/shell";
import { fileAsNow, listFiles, readUpload } from "@open-workspace/client-core/storage";
import {
  AlignCenter, AlignLeft, AlignRight, Baseline, Bold, CircleAlert, HardDrive, Image,
  IndentDecrease, IndentIncrease, Italic, Link, List, ListOrdered, Maximize, Minimize, Minus, Paperclip,
  Redo2, RemoveFormatting, Smile, Strikethrough, Trash2, Underline, Undo2, Users, X,
} from "@open-workspace/client-core/ui/icons";
import { Button } from "@open-workspace/client-core/ui/Button";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { TextField } from "@open-workspace/client-core/ui/TextField";
import {
  type GroupMailIdentity, isSelfHostedProvider, isTestAddress, MAIL_ADDRESS, MAIL_ATTACHMENTS_LIMIT, renderMailMergeTemplate,
  type HeldSend, type Mailbox, type MailBulkRecipient, type MailBulkSendOutcome, type MailCardCheck,
} from "@open-workspace/mail-contracts";
import { base64Of, mailApi } from "./api";
import { cardAccessOf, cardIcon } from "./cards";
import { addDraftAttachments, attachmentBytes, attachmentSize, draftHtml, draftText, type Draft, type DraftCard, type DraftFile } from "./drafts";
import { MailAttachmentName } from "./Reading";
import {
  COMPOSER_EMOJIS, escapeHtml, hasRichFormatting, HIGHLIGHT_COLORS, htmlToPlainText, inlineImageHtml,
  plainTextToHtml, restoreTextSelection, safeHref, sanitizeComposerHtml, TEXT_COLORS,
} from "./rich-text";
import { WritingHelp } from "./WritingHelp";

/*
 * The composer, after Gmail's (docs/ui/mail.md): 600×620 floating panel at the bottom right (expandable to full
 * screen), a 40px title bar with Minimize, Full screen and Save & close, separate Cc and Bcc triggers, a toggleable
 * rich-text formatting toolbar above the bottom bar, and Send on #0b57d0 with Formatting, Attach, Link, Emoji, Drive,
 * Image, Help me write and Discard. Plain drafts stay in a lightweight textarea until rich formatting is invoked so
 * plain-text workflows remain fast and lossless, and seamlessly promote to sanitized HTML editing on first format.
 *
 * E4 & OD3: Insert files using Drive opens the workspace's shared FilePicker (uploading into Mail/<mailbox>), puts
 * chosen files in as cards (MAIL-050, MAIL-051), checks recipient access while typing, and asks through
 * FileAccessDialog at Send when a recipient cannot open a card.
 *
 * E2: where the mailbox's provider keeps drafts, what is written goes into the mailbox's Drafts as one types, a moment
 * after the last change, as Gmail's does, and the bar says "Saving…" and "Draft saved". A file goes up once and is then
 * named by its blobId. Sent, the draft leaves the Drafts; discarded, it is thrown away there.
 */

/** How long after the last change a draft is saved: Gmail saves while one writes, a moment after typing stops. */
const SAVE_AFTER_MS = 1500;
/** Inline data-URL images stay comfortably under the 2 MB HTML limit; larger photos attach as files. */
const INLINE_IMAGE_MAX_BYTES = 1_000_000;
const RASTER_IMAGE_TYPE = /^image\/(png|jpe?g|gif|webp|bmp)$/i;

interface FormatState {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  ordered: boolean;
  unordered: boolean;
  align: "left" | "center" | "right";
  size: "2" | "3" | "5" | "6";
}

const DEFAULT_FORMAT: FormatState = {
  bold: false, italic: false, underline: false, strike: false,
  ordered: false, unordered: false, align: "left", size: "3",
};

export interface ComposerHandle {
  saveAndClose(): Promise<boolean>;
}

const canAttachCopy = (file: WorkspaceFile) => file.kind === "upload" && !file.protected && can(file, "canDownload");

export function driveCard(file: WorkspaceFile): DraftCard {
  return { file: file.id, name: file.name, kind: file.kind, mediaType: file.mediaType, canAttach: canAttachCopy(file) };
}

async function attachmentOf(name: string, blob: Blob, mediaType?: string) {
  return { name, type: blob.type || mediaType || "application/octet-stream", size: blob.size, content: await base64Of(blob) };
}

function DriveChip({ card, copying, onAttach, onRemove }: {
  card: DraftCard; copying: boolean; onAttach(): void; onRemove(): void;
}) {
  const t = useT();
  // A provider draft carries only the name and URL. Restore the icon and delivery options on reopen.
  const [restored, setRestored] = useState<DraftCard>();
  useEffect(() => {
    if (card.kind && card.canAttach !== undefined) return;
    let current = true;
    void fileAsNow(card.file).then(file => {
      if (current && file) setRestored(driveCard(file));
    }, () => {});
    return () => { current = false; };
  }, [card]);
  const { kind, mediaType, canAttach } = restored ?? card;
  const Icon = cardIcon(kind, card.name, mediaType);
  return <div className="ml-compose-card">
    <Icon size={20} aria-hidden="true" style={kind ? { color: describe(kind).color } : undefined}/>
    <span className="ml-file-name" title={card.name}>{card.name}</span>
    {canAttach
      ? <SelectControl className="ml-file-mode" aria-label={t("mail.compose.sendFileAs", { name: card.name })} value="link"
          onChange={event => { if (event.target.value === "copy") onAttach(); }}>
          <option value="link">{t(copying ? "mail.compose.attaching" : "mail.compose.driveLink")}</option>
          <option value="copy">{t("mail.compose.attachCopy")}</option>
        </SelectControl>
      : <span className="ml-file-mode">{t("mail.compose.driveLink")}</span>}
    <button type="button" className="ml-round small" aria-label={t("mail.compose.removeCard", { name: card.name })} title={t("mail.compose.removeCard", { name: card.name })}
      onClick={onRemove}><X size={16}/></button>
  </div>;
}

export function Composer({
  draft, mailbox, visible, writing, outboundLimit, legalSignature, localOnlyTest, ref,
  onChange, onClose, onSent, initialProblem, editingBody, onBulkSent, recipients,
}: {
  draft: Draft; mailbox: Mailbox; visible: boolean; writing?: Availability; outboundLimit?: number; legalSignature?: string;
  localOnlyTest?: boolean;
  ref: Ref<ComposerHandle>; onChange: (draft: Draft) => void; onClose: (keep: boolean, finished: Draft) => void; onSent: (receipt: HeldSend, submitted: Draft) => void;
  initialProblem?: string; editingBody?: boolean;
  onBulkSent?: (outcome: MailBulkSendOutcome, draftId?: string) => void;
  recipients: (text: string) => string[];
}) {
  // E2: whether this mailbox's provider keeps drafts, and how the last save went.
  const keeps = mailbox.abilities?.some((entry) => entry.ability === "drafts" && entry.available) ?? false;
  const [saved, setSaved] = useState<"saving" | "saved" | { problem: string }>();
  const latest = useRef(draft);
  const saving = useRef<Promise<Draft | undefined>>(Promise.resolve(undefined));
  // Once it is being sent or thrown away, nothing saves it again.
  const done = useRef(false);
  const finishing = useRef<{ keep: boolean; result: Promise<boolean> } | undefined>(undefined);
  const [closing, setClosing] = useState(false);
  const written = (shown: Draft) => Boolean(
    shown.to.trim() || shown.cc.trim() || shown.bcc.trim() || shown.subject.trim()
    || shown.text.trim() || shown.html?.trim() || shown.attachments.length || shown.cards?.length || shown.messages?.length || shown.id,
  );
  /** Writes the draft as it is now to the mailbox's Drafts, after any save under way; answers it with its new id and files. */
  const save = (reportFailure = false) => {
    saving.current = saving.current.catch(() => undefined).then(async () => {
      const now = latest.current;
      if (!keeps || done.current || (now.synced && !now.messages?.length) || !written(now)) return now;
      setSaved("saving");
      try {
        const pending = now.attachments.filter((file) => file.content !== undefined && !file.blobId);
        const html = draftHtml(now, window.location.origin);
        const answer = await mailApi.saveDraft({
          mailbox: now.from, groupFrom: now.groupFrom, ...(now.id ? { draft: now.id } : {}), to: recipients(now.to), cc: recipients(now.cc), bcc: recipients(now.bcc), subject: now.subject,
          text: draftText(now, window.location.origin), ...(html ? { html } : {}),
          attachments: pending.map(({ name, type, content }) => ({ name, type, content: content! })), keep: now.attachments.flatMap((file) => file.blobId ? [file.blobId] : []),
          ...(now.messages?.length ? { messages: now.messages.map(entry => entry.id) } : {}),
          ...(!now.id && (now.mode === "reply" || now.mode === "replyAll") && now.message ? { reply: now.message } : {}),
        });
        // Replacing an IMAP or Gmail message gives every part a new provider ID, including retained files.
        const uploaded = [...now.attachments.filter(file => file.blobId), ...pending];
        const current = latest.current;
        const attachments = current.attachments.map((file) => {
          const savedFile = answer.draft.attachments[uploaded.indexOf(file)];
          return savedFile ? { ...file, blobId: savedFile.blobId } : file;
        });
        // A forwarded original becomes a file of the provider draft on the first successful save.
        const messages = [];
        for (const entry of current.messages ?? []) {
          const index = now.messages?.indexOf(entry) ?? -1;
          const file = index < 0 ? undefined : answer.draft.attachments[uploaded.length + index];
          if (file) attachments.push(file);
          else messages.push(entry);
        }
        const next: Draft = { ...current, id: answer.draft.id, synced: current === now && !messages.length, attachments, messages: messages.length ? messages : undefined };
        latest.current = next;
        if (!done.current) onChange(next);
        setSaved(next.synced ? "saved" : undefined);
        return next;
      } catch (failure) {
        setSaved({ problem: errorText(failure) });
        if (reportFailure) setProblem(errorText(failure));
        return undefined;
      }
    });
    return saving.current;
  };
  const changed = `${draft.to}|${draft.cc}|${draft.bcc}|${draft.subject}|${draft.text}|${draft.html ?? ""}|${draft.attachments.map((file) => `${file.name}:${file.size}`).join(",")}`;
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    if (!keeps) return;
    const timer = window.setTimeout(() => { if (!finishing.current) void save(); }, SAVE_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [changed, draft.cards, draft.messages, keeps]);
  const t = useT();
  const locale = useLocale();
  const [sending, setSending] = useState(false);
  const [copying, setCopying] = useState<string>();
  const [problem, setProblem] = useState(initialProblem ?? "");
  const [retry, setRetry] = useState(false);
  const [small, setSmall] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [showCc, setShowCc] = useState(Boolean(draft.cc));
  const [showBcc, setShowBcc] = useState(Boolean(draft.bcc));
  const ccInput = useRef<HTMLInputElement>(null);
  const bccInput = useRef<HTMLInputElement>(null);

  // Rich-text editing state: stays plain textarea until formatting is used or an HTML draft is reopened.
  const [richMode, setRichMode] = useState(() => hasRichFormatting(draft.html));
  const [showFormat, setShowFormat] = useState(true);
  const [formats, setFormats] = useState<FormatState>(DEFAULT_FORMAT);
  const [popover, setPopover] = useState<"color" | "link" | "emoji" | null>(null);
  const [linkText, setLinkText] = useState("");
  const [linkUrl, setLinkUrl] = useState("");
  const [linkError, setLinkError] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const linkUrlRef = useRef<HTMLInputElement>(null);
  const lastSyncedHtml = useRef<string | undefined>(undefined);
  const savedRange = useRef<Range | null>(null);
  const savedOffsets = useRef<{ start: number; end: number } | null>(null);

  const [acField, setAcField] = useState<"to" | "cc" | "bcc" | null>(null);
  const [acResults, setAcResults] = useState<AddressBookEntry[]>([]);
  const [acActive, setAcActive] = useState(0);
  const acToken = acField ? (draft[acField].split(/[,;]/).at(-1) ?? "").trim() : "";
  useEffect(() => {
    setAcResults([]);
    if (!acField || !acToken) return;
    let live = true;
    const timer = window.setTimeout(() => {
      void searchAddressBook({ query: acToken, sources: ["directory", "contact", "other", "external", "group", "label"], limit: 10 })
        .then(({ results }) => {
          if (live) {
            const deliverable = results.filter(entry => entry.email || (entry.kind === "label" && entry.memberEmails?.length));
            setAcResults(["person", "group", "label"].flatMap(kind => deliverable.filter(entry => entry.kind === kind)
              .map(entry => entry.kind === "group" && entry.id.startsWith("dept-group:")
                ? { ...entry, name: entry.name.replace(/ and below$/, "") } : entry)));
            setAcActive(0);
          }
        }, () => { if (live) setAcResults([]); });
    }, 120);
    return () => { live = false; window.clearTimeout(timer); };
  }, [acField, acToken]);
  function pickAddressEntry(field: "to" | "cc" | "bcc", entry: PickerEntry) {
    const added = entry.kind === "label" ? (entry.memberEmails ?? []) : entry.email ? [entry.email] : [];
    if (!added.length) return;
    const parts = draft[field].split(/[,;]/).slice(0, -1).map(s => s.trim()).filter(Boolean);
    const next = [...parts, ...added].join(", ");
    set({ [field]: next });
    setAcResults([]);
  }
  function onAddressKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (!acField || !acResults.length || event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setAcActive((acActive + (event.key === "ArrowDown" ? 1 : acResults.length - 1)) % acResults.length);
    } else if (event.key === "Enter" && acResults[acActive]) {
      event.preventDefault();
      pickAddressEntry(acField, acResults[acActive] as PickerEntry);
    } else if (event.key === "Escape") {
      setAcResults([]);
    }
  }
  const picker = useRef<HTMLInputElement>(null);
  const [choosing, setChoosing] = useState(false);
  const [asking, setAsking] = useState<FileAccessCheck>();
  const [checks, setChecks] = useState<Record<string, MailCardCheck | string>>({});
  const [sharing, setSharing] = useState<{ file: WorkspaceFile; files: WorkspaceFile[] }>();
  const [identities, setIdentities] = useState<GroupMailIdentity[]>([]);
  useEffect(() => {
    let current = true;
    setIdentities([]);
    if (mailbox.kind === "personal" && isSelfHostedProvider(mailbox.provider)) {
      void mailApi.identities().then(result => { if (current) setIdentities(result.identities); }, () => {});
    }
    return () => { current = false; };
  }, [mailbox.address, mailbox.kind, mailbox.provider]);
  const [mergeMode, setMergeMode] = useState(false);
  const [mergeRows, setMergeRows] = useState<{ address: string; name: string; company: string }[]>([{ address: "", name: "", company: "" }]);
  const [mergePreview, setMergePreview] = useState(0);
  const [csvText, setCsvText] = useState("");
  const effectiveLimit = outboundLimit && outboundLimit > 0 ? outboundLimit : MAIL_ATTACHMENTS_LIMIT;
  const cards = draft.cards ?? [];
  const everyone = mergeMode ? mergeRows.map(row => row.address.trim()).filter(Boolean) : [...recipients(draft.to), ...recipients(draft.cc), ...recipients(draft.bcc)];
  const externalInTest = localOnlyTest ? everyone.filter((address) => MAIL_ADDRESS.test(address) && !isTestAddress(address)) : [];
  const asked = `${cards.map((card) => card.file).join(",")}|${everyone.join(",")}`;
  // Who may open each card, asked again a moment after the recipients or the cards change (MAIL-050).
  useEffect(() => {
    if (!visible || !cards.length || !everyone.length) { setChecks({}); return; }
    let current = true;
    const timer = window.setTimeout(() => {
      void Promise.all(cards.map(async (card) => [card.file, await mailApi.cardCheck(draft.from, card.file, everyone).catch((failure: unknown) => errorText(failure))] as const))
        .then((found) => { if (current) setChecks(Object.fromEntries(found)); });
    }, 400);
    return () => { current = false; window.clearTimeout(timer); };
  }, [asked, draft.from, visible]);

  // Populate rich contentEditable on initial reopen or when restored from minimized/hidden state.
  useEffect(() => {
    if (small || !visible) {
      lastSyncedHtml.current = undefined;
      return;
    }
    if (!richMode || !editorRef.current) return;
    if (lastSyncedHtml.current === undefined) {
      const expected = latest.current.html ? sanitizeComposerHtml(latest.current.html) : plainTextToHtml(latest.current.text);
      editorRef.current.innerHTML = expected;
      lastSyncedHtml.current = editorRef.current.innerHTML;
    }
  }, [richMode, small, visible]);

  // Close composer popovers on outside click or Escape.
  useEffect(() => {
    if (!popover) return;
    const onPointerDown = (event: MouseEvent) => {
      if (popoverRef.current?.contains(event.target as Node)) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest?.("[data-compose-popover-trigger]")) return;
      setPopover(null);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") { event.stopPropagation(); setPopover(null); }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [popover]);

  useEffect(() => {
    if (popover === "link") linkUrlRef.current?.focus();
  }, [popover]);

  useEffect(() => {
    if (!expanded || small) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !popover && !choosing && !asking && !sharing) setExpanded(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [expanded, small, popover, choosing, asking, sharing]);

  async function share(file: string) {
    const files = await listFiles();
    const found = files.find((entry) => entry.id === file);
    if (found) setSharing({ file: found, files });
  }
  const set = (change: Partial<Draft>) => {
    if (finishing.current || sending) return;
    latest.current = { ...latest.current, ...change, synced: false };
    onChange(latest.current);
  };

  function captureSelection() {
    if (richMode && editorRef.current) {
      const selection = window.getSelection();
      if (selection && selection.rangeCount > 0 && editorRef.current.contains(selection.anchorNode)) {
        savedRange.current = selection.getRangeAt(0).cloneRange();
      }
    } else if (!richMode && textareaRef.current) {
      savedOffsets.current = {
        start: textareaRef.current.selectionStart ?? latest.current.text.length,
        end: textareaRef.current.selectionEnd ?? latest.current.text.length,
      };
    }
  }

  function refreshFormats() {
    if (!richMode || !editorRef.current) {
      setFormats(DEFAULT_FORMAT);
      return;
    }
    try {
      const query = (command: string) => Boolean(document.queryCommandState(command));
      const rawSize = String(document.queryCommandValue("fontSize") || "3");
      const size = (rawSize === "1" || rawSize === "2") ? "2" : rawSize === "4" || rawSize === "5" ? "5" : rawSize === "6" || rawSize === "7" ? "6" : "3";
      const align = query("justifyCenter") ? "center" : query("justifyRight") ? "right" : "left";
      setFormats({
        bold: query("bold"),
        italic: query("italic"),
        underline: query("underline"),
        strike: query("strikeThrough"),
        ordered: query("insertOrderedList"),
        unordered: query("insertUnorderedList"),
        align,
        size,
      });
    } catch {
      /* Ignore browsers where queryCommandState throws outside an active selection. */
    }
  }

  function syncFromEditor() {
    const editor = editorRef.current;
    if (!editor) return;
    const raw = editor.innerHTML;
    lastSyncedHtml.current = raw;
    const clean = sanitizeComposerHtml(raw);
    const text = htmlToPlainText(clean);
    const html = hasRichFormatting(clean) ? clean : undefined;
    set({ text, html });
    refreshFormats();
  }

  function promoteToRich(): HTMLDivElement | null {
    if (richMode && editorRef.current) return editorRef.current;
    const el = textareaRef.current;
    const start = savedOffsets.current?.start ?? el?.selectionStart ?? latest.current.text.length;
    const end = savedOffsets.current?.end ?? el?.selectionEnd ?? start;
    const initialHtml = plainTextToHtml(latest.current.text);
    flushSync(() => setRichMode(true));
    const editor = editorRef.current;
    if (!editor) return null;
    editor.innerHTML = initialHtml;
    lastSyncedHtml.current = editor.innerHTML;
    editor.focus();
    restoreTextSelection(editor, start, end);
    const selection = window.getSelection();
    if (selection && selection.rangeCount > 0 && editor.contains(selection.anchorNode)) {
      savedRange.current = selection.getRangeAt(0).cloneRange();
    }
    return editor;
  }

  function focusEditor(editor: HTMLDivElement) {
    editor.focus();
    const selection = window.getSelection();
    if (!selection) return;
    if (savedRange.current && editor.contains(savedRange.current.startContainer)) {
      selection.removeAllRanges();
      selection.addRange(savedRange.current);
    } else if (selection.rangeCount === 0 || !editor.contains(selection.anchorNode)) {
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }
  }

  function runFormat(command: string, value?: string) {
    if (finishing.current || sending) return;
    const editor = promoteToRich();
    if (!editor) return;
    focusEditor(editor);
    if (command === "quote") {
      const selection = window.getSelection();
      let node: Node | null = selection?.anchorNode ?? null;
      let insideQuote = false;
      while (node && node !== editor) {
        if (node.nodeType === 1 && (node as Element).tagName === "BLOCKQUOTE") { insideQuote = true; break; }
        node = node.parentNode;
      }
      document.execCommand("formatBlock", false, insideQuote ? "div" : "blockquote");
    } else if (command === "hiliteColor") {
      if (!document.execCommand("hiliteColor", false, value)) {
        document.execCommand("backColor", false, value);
      }
    } else if (command === "removeFormat") {
      document.execCommand("removeFormat", false);
      const selection = window.getSelection();
      let node: Node | null = selection?.anchorNode ?? null;
      while (node && node !== editor) {
        if (node.nodeType === 1 && /^(BLOCKQUOTE|H[1-6]|PRE)$/.test((node as Element).tagName)) {
          document.execCommand("formatBlock", false, "div");
          break;
        }
        node = node.parentNode;
      }
    } else {
      document.execCommand(command, false, value);
    }
    captureSelection();
    syncFromEditor();
  }

  function onTextareaKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || mergeMode) return;
    const key = event.key.toLowerCase();
    if (key === "b" || key === "i" || key === "u") {
      event.preventDefault();
      captureSelection();
      runFormat(key === "b" ? "bold" : key === "i" ? "italic" : "underline");
    }
  }

  function onRichKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key === "k") {
      event.preventDefault();
      openLinkPopover();
    }
  }

  function onRichPaste(event: ClipboardEvent<HTMLDivElement>) {
    const html = event.clipboardData.getData("text/html");
    const plain = event.clipboardData.getData("text/plain");
    if (html && hasRichFormatting(html)) {
      event.preventDefault();
      const clean = sanitizeComposerHtml(html);
      document.execCommand("insertHTML", false, clean);
      syncFromEditor();
    } else if (plain) {
      event.preventDefault();
      document.execCommand("insertText", false, plain);
      syncFromEditor();
    }
  }

  function openLinkPopover() {
    captureSelection();
    let selected = "";
    if (richMode) {
      selected = window.getSelection()?.toString() ?? "";
    } else if (textareaRef.current) {
      const { selectionStart, selectionEnd, value } = textareaRef.current;
      selected = value.slice(selectionStart, selectionEnd);
    }
    setLinkText(selected.trim());
    setLinkUrl("");
    setLinkError("");
    setPopover((current) => current === "link" ? null : "link");
  }

  function applyLink() {
    const href = safeHref(linkUrl);
    if (!href) {
      setLinkError(t("mail.compose.linkInvalid"));
      return;
    }
    const label = linkText.trim() || href;
    const editor = promoteToRich();
    if (!editor) return;
    focusEditor(editor);
    document.execCommand("insertHTML", false, `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`);
    captureSelection();
    syncFromEditor();
    setPopover(null);
  }

  function insertEmoji(glyph: string) {
    setPopover(null);
    if (richMode && editorRef.current) {
      focusEditor(editorRef.current);
      document.execCommand("insertText", false, glyph);
      captureSelection();
      syncFromEditor();
      return;
    }
    const currentText = latest.current.text;
    const start = savedOffsets.current?.start ?? textareaRef.current?.selectionStart ?? currentText.length;
    const end = savedOffsets.current?.end ?? textareaRef.current?.selectionEnd ?? start;
    const nextText = currentText.slice(0, start) + glyph + currentText.slice(end);
    set({ text: nextText });
    const caret = start + glyph.length;
    savedOffsets.current = { start: caret, end: caret };
    requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(caret, caret);
      }
    });
  }

  const tooLarge = () => setProblem(t("mail.compose.tooLarge", { megabytes: Math.round(effectiveLimit / 1024 / 1024) }));

  function addAttachments(files: DraftFile[], copy?: DraftCard) {
    const change = addDraftAttachments(latest.current, files, effectiveLimit, copy);
    if (!change) return tooLarge();
    set(change);
  }

  async function insertPhotos(files: FileList | null) {
    if (!files?.length) return;
    const inlineFiles: File[] = [];
    const attachedFiles: File[] = [];
    let total = attachmentBytes(latest.current.attachments);
    for (const file of Array.from(files)) {
      if (!RASTER_IMAGE_TYPE.test(file.type)) {
        setProblem(t("mail.compose.photoInvalid"));
        continue;
      }
      total += file.size;
      if (total > effectiveLimit) {
        tooLarge();
        break;
      }
      if (!mergeMode && file.size <= INLINE_IMAGE_MAX_BYTES) inlineFiles.push(file);
      else attachedFiles.push(file);
    }
    if (inlineFiles.length) {
      const editor = promoteToRich();
      if (editor) {
        focusEditor(editor);
        for (const file of inlineFiles) {
          const encoded = await base64Of(file);
          const src = `data:${file.type};base64,${encoded}`;
          document.execCommand("insertHTML", false, inlineImageHtml(src, file.name));
        }
        captureSelection();
        syncFromEditor();
      }
    }
    if (attachedFiles.length) {
      const added = await Promise.all(attachedFiles.map(file => attachmentOf(file.name, file)));
      addAttachments(added);
    }
  }

  function pickPhotos() {
    captureSelection();
    // Transient picker keeps a single <input type="file"> inside .ml-composer for file attachment tests.
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/png,image/jpeg,image/gif,image/webp,image/bmp";
    input.multiple = true;
    input.onchange = () => { void insertPhotos(input.files); };
    input.click();
  }

  function finish(keep: boolean): Promise<boolean> {
    if (finishing.current) return finishing.current.keep === keep ? finishing.current.result : Promise.resolve(false);
    if (sending || copying || done.current) return Promise.resolve(false);
    setClosing(true);
    if (!keep) done.current = true;
    const result = (async () => {
      try {
        if (keep) {
          const stored = await save();
          if (!stored) return false;
          done.current = true;
        } else {
          // An in-flight creation may be the first operation to return this provider's draft ID.
          await saving.current;
          if (latest.current.id) await mailApi.discardDraft(latest.current.from, latest.current.id);
        }
        onClose(keep, latest.current);
        return true;
      } catch (failure) {
        done.current = false;
        onChange(latest.current);
        setProblem(errorText(failure));
        return false;
      } finally {
        finishing.current = undefined;
        setClosing(false);
      }
    })();
    finishing.current = { keep, result };
    return result;
  }
  useImperativeHandle(ref, () => ({ saveAndClose: () => finish(true) }));
  const title = draft.subject.trim() || t(`mail.compose.title.${draft.mode}`);

  async function attachCopy(card: DraftCard) {
    if (copying || sending || finishing.current || done.current) return;
    setCopying(card.file);
    setProblem("");
    const failed = () => setProblem(t("mail.compose.copyFailed", { name: card.name }));
    try {
      // Recheck the current file before reading bytes. The download itself enforces Drive access.
      const file = await fileAsNow(card.file);
      if (!file || !canAttachCopy(file)) return failed();
      if (file.size !== undefined && attachmentBytes(latest.current.attachments) + file.size > effectiveLimit) return tooLarge();
      const blob = await readUpload(file.id);
      if (!blob) return failed();
      if (attachmentBytes(latest.current.attachments) + blob.size > effectiveLimit) return tooLarge();
      const attachment = await attachmentOf(file.name, blob, file.mediaType);
      addAttachments([attachment], card);
    } catch {
      failed();
    } finally {
      setCopying(undefined);
    }
  }

  async function attach(files: FileList | null) {
    if (!files?.length) return;
    const added = [];
    let total = attachmentBytes(latest.current.attachments);
    for (const file of Array.from(files)) {
      total += file.size;
      if (total > effectiveLimit) { tooLarge(); break; }
      added.push(await attachmentOf(file.name, file));
    }
    if (added.length) addAttachments(added);
  }

  function importMergeCsv() {
    const parsed = csvText.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
      const [address = "", name = "", company = ""] = line.split(",").map(cell => cell.trim());
      return { address, name, company };
    }).filter(row => row.address.includes("@"));
    if (parsed.length) {
      setMergeRows(parsed);
      setMergePreview(0);
      setCsvText("");
    }
  }

  async function send(confirmed = false) {
    if (finishing.current || copying || sending || done.current) return;
    const invalid = everyone.find(address => !MAIL_ADDRESS.test(address));
    if (invalid) {
      setProblem(t("mail.compose.invalidRecipient", { address: invalid }));
      return;
    }
    // Before a card goes, who cannot open it, in the workspace's one dialog (MAIL-050; OD3), as Gmail asks at Send.
    if (!confirmed && cards.length && everyone.length) {
      setSending(true);
      try {
        const found = await Promise.all(cards.map((card) => mailApi.cardCheck(draft.from, card.file, everyone)));
        const check = cardAccessOf(found);
        if (needsAccessDialog(check)) { setAsking(check); return; }
      } catch (failure) {
        setProblem(errorText(failure));
        return;
      } finally {
        setSending(false);
      }
    }
    setSending(true);
    setProblem("");
    setPopover(null);
    // Wait for the provider's current attachment IDs before sending from either compose mode.
    const saveFirst = (keeps && !mergeMode) || draft.mode === "draft";
    const kept = saveFirst ? await save(true) : await saving.current;
    if (saveFirst && !kept) { setSending(false); return; }
    const ready = latest.current;
    const files = {
      attachments: ready.attachments.flatMap(({ name, type, content }) => content !== undefined ? [{ name, type, content }] : []),
      ...(ready.messages?.length ? { messages: ready.messages.map((entry) => entry.id) } : {}),
      ...(ready.id ? { draft: ready.id, keep: ready.attachments.flatMap((file) => file.content === undefined && file.blobId ? [file.blobId] : []) } : {}),
    };
    if (mergeMode) {
      const batch: MailBulkRecipient[] = mergeRows
        .map(row => ({
          address: row.address.trim(),
          fields: { ...(row.name.trim() ? { name: row.name.trim() } : {}), ...(row.company.trim() ? { company: row.company.trim() } : {}) },
        }))
        .filter(row => row.address.length > 0);
      if (!batch.length) { setProblem(t("mail.merge.needRecipient")); setSending(false); return; }
      done.current = true;
      try {
        const outcome = await mailApi.bulkSend({
          mailbox: draft.from,
          send: draft.send,
          subject: draft.subject,
          text: draft.text,
          ...(draft.cards?.length ? { textSuffix: draftText({ text: "", cards: draft.cards }, window.location.origin) } : {}),
          recipients: batch,
          ...files,
        });
        onBulkSent?.(outcome, ready.id);
      } catch (failure) {
        done.current = false;
        setProblem(errorText(failure));
      } finally {
        setSending(false);
      }
      return;
    }
    done.current = true;
    const html = draftHtml(ready, window.location.origin);
    const message = {
      mailbox: ready.from, groupFrom: ready.groupFrom, send: ready.send, to: recipients(ready.to), cc: recipients(ready.cc), bcc: recipients(ready.bcc), subject: ready.subject,
      text: draftText(ready, window.location.origin), ...(html ? { html } : {}), ...files,
    };
    try {
      const outcome = ready.mode === "draft" && kept?.id && (!html || Boolean(kept.html) || Boolean(ready.inReplyTo))
        ? await mailApi.sendDraft(ready.from, kept.id, ready.send, ready.groupFrom)
        : ready.mode === "new" || ready.mode === "draft" ? await mailApi.send(message)
        : ready.mode === "forward" ? await mailApi.forward({ ...message, message: ready.message! })
        : await mailApi.reply({ ...message, message: ready.message!, all: ready.mode === "replyAll" });
      onSent(outcome, ready);
    } catch (failure) {
      done.current = false;
      const code = (failure as { code?: string }).code;
      // Not answered in time: the same send id is kept, so trying again looks for the message before sending it.
      setRetry(code === "unavailable");
      setProblem(errorText(failure));
    } finally {
      setSending(false);
    }
  }

  // Browser history can temporarily visit a different mailbox while this draft still has a provider write.
  if (!visible) return null;
  const formatBarVisible = !small && !mergeMode && showFormat;
  return <>
    {expanded && !small && <div className="ml-composer-scrim" aria-hidden="true" onClick={() => setExpanded(false)}/>}
    <section className={`ml-composer ${small ? "small" : ""} ${expanded && !small ? "expanded" : ""} ${formatBarVisible ? "with-format" : ""}`}
      role="dialog" aria-label={title} aria-busy={closing || sending || !!copying} inert={closing || sending || !!copying}>
      <header className="ml-composer-bar">
        <h2 onClick={small ? () => setSmall(false) : undefined}>{title}</h2>
        <IconButton size="sm" icon={Minus} label={t(small ? "mail.compose.restore" : "mail.compose.minimize")} onClick={() => { setSmall(!small); if (!small) setExpanded(false); }}/>
        <IconButton size="sm" icon={expanded && !small ? Minimize : Maximize} aria-pressed={expanded && !small} label={t(expanded && !small ? "mail.compose.collapse" : "mail.compose.expand")} onClick={() => { setExpanded((was) => !was); setSmall(false); }}/>
        <IconButton size="sm" icon={X} label={t("mail.compose.saveClose")} onClick={() => void finish(true)}/>
      </header>
      {!small && <div className="ml-compose-fields">
        <div className="ml-field from"><span>{t("mail.compose.from")}</span>{!mergeMode && (identities.length || draft.groupFrom) ?
          <SelectControl className="ml-from-select" aria-label={t("mail.compose.from")} value={draft.groupFrom ?? ""}
            onChange={event => set({ groupFrom: event.target.value || undefined })}>
            <option value="">{mailbox.address}</option>
            {draft.groupFrom && !identities.some(identity => identity.id === draft.groupFrom) &&
              <option value={draft.groupFrom} disabled>{t("mail.routing.unset")}</option>}
            {identities.map(identity => <option key={identity.id} value={identity.id}>
              {identity.name} &lt;{identity.address}&gt;{!identity.outbound && " · " + t("mail.routing.internalBadge")}
            </option>)}
          </SelectControl> : <output aria-label={t("mail.compose.from")}>{mailbox.name ? `${mailbox.name} <${mailbox.address}>` : mailbox.address}</output>}
          {!draft.groupFrom && (draft.mode === "new" || (draft.mode === "draft" && !draft.inReplyTo)) && <button type="button" className="ml-text-button" aria-pressed={mergeMode} onClick={() => setMergeMode(value => !value)}>
            <Users size={16} aria-hidden="true"/>{t(mergeMode ? "mail.merge.standardMode" : "mail.merge.toggle")}
          </button>}
        </div>
        {!mergeMode && <div className="pp-field" style={{ display: "block", minWidth: 0 }}>
          <label className="ml-field"><span>{t("mail.compose.to")}</span>
            <input aria-label={t("mail.compose.to")} value={draft.to} autoComplete="off"
              onFocus={() => setAcField("to")} onBlur={() => setAcField(null)}
              onChange={(event) => { set({ to: event.target.value }); setAcField("to"); }}
              onKeyDown={onAddressKeyDown}
              autoFocus={!editingBody && draft.mode !== "reply" && draft.mode !== "replyAll"}/>
            {(!showCc || !showBcc) && <span className="ml-copy-triggers">
              {!showCc && <Button size="sm" variant="text" className="ml-copy-button" onClick={() => { flushSync(() => setShowCc(true)); ccInput.current?.focus(); }}>{t("mail.compose.cc")}</Button>}
              {!showBcc && <Button size="sm" variant="text" className="ml-copy-button" onClick={() => { flushSync(() => setShowBcc(true)); bccInput.current?.focus(); }}>{t("mail.compose.bcc")}</Button>}
            </span>}
          </label>
          {acField === "to" && acResults.length > 0 && <div className="pp-popup">
            <PeopleList id="ml-to-ac" label={t("mail.compose.to")} results={acResults as PickerEntry[]} active={acActive} showSourceBadge
              onPick={(entry) => pickAddressEntry("to", entry)} onActive={setAcActive}/>
          </div>}
        </div>}
        {!mergeMode && showCc && <div className="pp-field" style={{ display: "block", minWidth: 0 }}>
          <label className="ml-field"><span>{t("mail.compose.cc")}</span><input ref={ccInput} value={draft.cc} autoComplete="off" onKeyDown={onAddressKeyDown} onFocus={() => setAcField("cc")} onBlur={() => setAcField(null)} onChange={(event) => { set({ cc: event.target.value }); setAcField("cc"); }}/></label>
          {acField === "cc" && acResults.length > 0 && <div className="pp-popup">
            <PeopleList id="ml-cc-ac" label={t("mail.compose.cc")} results={acResults as PickerEntry[]} active={acActive} showSourceBadge
              onPick={(entry) => pickAddressEntry("cc", entry)} onActive={setAcActive}/>
          </div>}
        </div>}
        {!mergeMode && showBcc && <div className="pp-field" style={{ display: "block", minWidth: 0 }}>
          <label className="ml-field"><span>{t("mail.compose.bcc")}</span><input ref={bccInput} value={draft.bcc} autoComplete="off" onKeyDown={onAddressKeyDown} onFocus={() => setAcField("bcc")} onBlur={() => setAcField(null)} onChange={(event) => { set({ bcc: event.target.value }); setAcField("bcc"); }}/></label>
          {acField === "bcc" && acResults.length > 0 && <div className="pp-popup">
            <PeopleList id="ml-bcc-ac" label={t("mail.compose.bcc")} results={acResults as PickerEntry[]} active={acActive} showSourceBadge
              onPick={(entry) => pickAddressEntry("bcc", entry)} onActive={setAcActive}/>
          </div>}
        </div>}
        {mergeMode && <section className="ml-merge-box" aria-label={t("mail.merge.title")}>
          <p className="ml-muted">{t("mail.merge.help")}</p>
          <div className="ml-merge-rows">
            {mergeRows.map((row, index) => <div key={index} className="ml-merge-row">
              <input aria-label={t("mail.merge.emailColumn")} placeholder={t("mail.merge.emailPlaceholder")} value={row.address}
                onChange={event => setMergeRows(rows => rows.map((entry, at) => at === index ? { ...entry, address: event.target.value } : entry))}/>
              <input aria-label={t("mail.merge.nameColumn")} placeholder={t("mail.merge.namePlaceholder")} value={row.name}
                onChange={event => setMergeRows(rows => rows.map((entry, at) => at === index ? { ...entry, name: event.target.value } : entry))}/>
              <input aria-label={t("mail.merge.companyColumn")} placeholder={t("mail.merge.companyPlaceholder")} value={row.company}
                onChange={event => setMergeRows(rows => rows.map((entry, at) => at === index ? { ...entry, company: event.target.value } : entry))}/>
              {mergeRows.length > 1 && <button type="button" className="ml-round small" aria-label={t("mail.merge.removeRow")}
                onClick={() => { setMergeRows(rows => rows.filter((_entry, at) => at !== index)); setMergePreview(0); }}><X size={14}/></button>}
            </div>)}
          </div>
          <div className="ml-merge-controls">
            <button type="button" className="ml-text-button" onClick={() => setMergeRows(rows => [...rows, { address: "", name: "", company: "" }])}>{t("mail.merge.addRecipient")}</button>
            <details className="ml-merge-csv"><summary>{t("mail.merge.importCsv")}</summary>
              <textarea rows={2} value={csvText} placeholder={t("mail.merge.csvPlaceholder")} onChange={event => setCsvText(event.target.value)}/>
              <button type="button" className="ml-outlined" onClick={importMergeCsv}>{t("mail.merge.applyCsv")}</button>
            </details>
          </div>
          {mergeRows[mergePreview]?.address && <div className="ml-merge-preview" aria-label={t("mail.merge.preview")}>
            <header>
              <strong>{t("mail.merge.preview")}</strong>
              {mergeRows.length > 1 && <SelectControl aria-label={t("mail.merge.previewRecipient")} value={mergePreview} onChange={event => setMergePreview(Number(event.target.value))}>
                {mergeRows.map((row, index) => <option key={index} value={index}>{row.address || `#${index + 1}`}</option>)}
              </SelectControl>}
            </header>
            <p><strong>{t("mail.compose.subject")}:</strong> {renderMailMergeTemplate(draft.subject, { name: mergeRows[mergePreview].name, company: mergeRows[mergePreview].company })}</p>
            <pre>{draftText({ ...draft, text: renderMailMergeTemplate(draft.text, { name: mergeRows[mergePreview].name, company: mergeRows[mergePreview].company }) }, window.location.origin)}</pre>
          </div>}
        </section>}
        <label className="ml-field"><span className="ml-visually-hidden">{t("mail.compose.subject")}</span>
          <input value={draft.subject} placeholder={t("mail.compose.subject")} onChange={(event) => set({ subject: event.target.value })}/></label>
        {externalInTest.length > 0 && <p className="ml-compose-warning" role="note">
          <CircleAlert size={16} aria-hidden="true"/>
          <span>{t("mail.compose.localTestWarning", { addresses: externalInTest.join(", ") })}</span>
        </p>}
        {richMode && !mergeMode
          ? <div ref={editorRef} className="ml-compose-rich" contentEditable suppressContentEditableWarning
              role="textbox" aria-multiline="true" aria-label={t("mail.compose.body")}
              onInput={syncFromEditor}
              onKeyDown={onRichKeyDown}
              onKeyUp={() => { captureSelection(); refreshFormats(); }}
              onMouseUp={() => { captureSelection(); refreshFormats(); }}
              onBlur={captureSelection}
              onPaste={onRichPaste}/>
          : <textarea ref={textareaRef} className="ml-compose-text" aria-label={t("mail.compose.body")} value={draft.text}
              onChange={(event) => set({ text: event.target.value })}
              onKeyDown={onTextareaKeyDown}
              onSelect={captureSelection}
              onBlur={captureSelection}
              autoFocus={editingBody || draft.mode === "reply" || draft.mode === "replyAll"}/>}
        {draft.mode !== "new" && draft.mode !== "draft" && <p className="ml-muted ml-compose-note">{t(draft.mode === "forward" ? "mail.compose.forwardNote" : "mail.compose.quoteNote")}</p>}
        {legalSignature && <div className="ml-legal-preview" aria-label={t("mail.legal.noticeTitle")}>
          <strong>{t("mail.legal.noticeTitle")}</strong>
          <p>{legalSignature}</p>
        </div>}
        {draft.attachments.length > 0 && <ul className="ml-attachments composing" aria-label={t("mail.web.attachments")}>
          {draft.attachments.map((file, index) => <li key={`${file.name}-${index}`}>
            <MailAttachmentName file={file}/><span className="ml-muted">{attachmentSize(file.size, locale)}</span>
            <span className="ml-file-mode">{t("mail.compose.attachment")}</span>
            <button type="button" className="ml-round small" aria-label={t("mail.compose.removeFile", { name: file.name })} title={t("mail.compose.removeFile", { name: file.name })}
              onClick={() => set({ attachments: draft.attachments.filter((_file, at) => at !== index) })}><X size={16}/></button>
          </li>)}
        </ul>}
        {draft.messages?.length ? <ul className="ml-attachments composing" aria-label={t("mail.compose.attachedMessages")}>
          {draft.messages.map((entry) => <li key={entry.id}>
            <MailAttachmentName file={{ name: t("mail.compose.attachedMessage", { subject: entry.subject || t("mail.web.noSubject") }), type: "message/rfc822" }}/>
            <span className="ml-file-mode">{t("mail.compose.attachment")}</span>
            <button type="button" className="ml-round small" aria-label={t("mail.compose.removeFile", { name: entry.subject })} title={t("mail.compose.removeFile", { name: entry.subject })}
              onClick={() => set({ messages: draft.messages!.filter((other) => other.id !== entry.id) })}><X size={16}/></button>
          </li>)}
        </ul> : null}
        {cards.length > 0 && <ul className="ml-compose-cards" aria-label={t("mail.compose.cardFiles")}>
          {cards.map((card) => {
            const check = checks[card.file];
            const blocked = typeof check === "object" ? check.recipients.filter((recipient) => recipient.access === "no_access") : [];
            const unknown = typeof check === "object" ? check.recipients.filter((recipient) => recipient.access === "unknown") : [];
            const outside = typeof check === "object" ? check.recipients.filter((recipient) => recipient.access === "outside") : [];
            return <li key={card.file}>
              <DriveChip card={card} copying={copying === card.file} onAttach={() => void attachCopy(card)}
                onRemove={() => set({ cards: cards.filter(other => other.file !== card.file) })}/>
              {typeof check === "string" && <p className="ml-why">{check}</p>}
              {blocked.length > 0 && <p className="ml-card-warning" role="status"><CircleAlert size={16} aria-hidden="true"/>{t("mail.compose.cannotOpenFile", { addresses: blocked.map((recipient) => recipient.address).join(", ") })}</p>}
              {unknown.length > 0 && <p className="ml-card-warning" role="status"><CircleAlert size={16} aria-hidden="true"/>{t("mail.compose.unknownAccess", { addresses: unknown.map((recipient) => recipient.address).join(", ") })}</p>}
              {outside.length > 0 && <p className="ml-card-warning" role="status"><CircleAlert size={16} aria-hidden="true"/>{t("mail.compose.outside", { addresses: outside.map((recipient) => recipient.address).join(", ") })}</p>}
              {typeof check === "object" && check.share && (blocked.some((recipient) => recipient.shareable !== false) || unknown.length > 0 || outside.length > 0) && <button type="button" className="ml-text-button" onClick={() => void share(card.file)}>{t("mail.compose.shareInDrive")}</button>}
            </li>;
          })}
        </ul>}
      </div>}
      {!small && problem && <p className="ml-problem" role="alert">{problem}</p>}
      {!small && popover === "color" && <div ref={popoverRef} className="ml-compose-popover ml-color-popover" role="dialog" aria-label={t("mail.compose.textColor")}>
        <div className="ml-color-group">
          <div className="ml-color-head"><span>{t("mail.compose.highlightColor")}</span><Button size="sm" variant="text" className="ml-color-reset" onMouseDown={(e) => e.preventDefault()} onClick={() => { runFormat("hiliteColor", "transparent"); setPopover(null); }}>{t("mail.compose.colorDefault")}</Button></div>
          <div className="ml-color-grid">{HIGHLIGHT_COLORS.map((swatch) => <Button key={swatch} size="sm" variant="text" className="ml-swatch" style={{ backgroundColor: swatch }} aria-label={`${t("mail.compose.highlightColor")} ${swatch}`} onMouseDown={(e) => e.preventDefault()} onClick={() => { runFormat("hiliteColor", swatch); setPopover(null); }}/>)}</div>
        </div>
        <div className="ml-color-group">
          <div className="ml-color-head"><span>{t("mail.compose.textColor")}</span><Button size="sm" variant="text" className="ml-color-reset" onMouseDown={(e) => e.preventDefault()} onClick={() => { runFormat("foreColor", "#1f1f1f"); setPopover(null); }}>{t("mail.compose.colorDefault")}</Button></div>
          <div className="ml-color-grid">{TEXT_COLORS.map((swatch) => <Button key={swatch} size="sm" variant="text" className="ml-swatch" style={{ backgroundColor: swatch }} aria-label={`${t("mail.compose.textColor")} ${swatch}`} onMouseDown={(e) => e.preventDefault()} onClick={() => { runFormat("foreColor", swatch); setPopover(null); }}/>)}</div>
        </div>
      </div>}
      {!small && popover === "link" && <div ref={popoverRef} className="ml-compose-popover ml-link-popover" role="dialog" aria-label={t("mail.compose.insertLink")}>
        <form onSubmit={(event) => { event.preventDefault(); applyLink(); }}>
          <label className="ml-link-field"><span>{t("mail.compose.linkText")}</span><TextField type="text" value={linkText} onChange={(event) => setLinkText(event.target.value)}/></label>
          <label className="ml-link-field"><span>{t("mail.compose.linkUrl")}</span><TextField inputRef={linkUrlRef} type="text" value={linkUrl} placeholder={t("mail.compose.linkPlaceholder")} onChange={(event) => { setLinkUrl(event.target.value); setLinkError(""); }}/></label>
          {linkError && <p className="ml-link-error" role="status">{linkError}</p>}
          <div className="ml-link-actions">
            <Button size="sm" variant="text" className="ml-text-button" onClick={() => setPopover(null)}>{t("mail.web.cancel")}</Button>
            <Button size="sm" variant="filled" type="submit" className="ml-filled">{t("mail.compose.linkApply")}</Button>
          </div>
        </form>
      </div>}
      {!small && popover === "emoji" && <div ref={popoverRef} className="ml-compose-popover ml-emoji-popover" role="dialog" aria-label={t("mail.compose.insertEmoji")}>
        <div className="ml-emoji-grid">{COMPOSER_EMOJIS.map((glyph) => <Button key={glyph} size="sm" variant="text" className="ml-emoji-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => insertEmoji(glyph)}>{glyph}</Button>)}</div>
      </div>}
      {formatBarVisible && <div className="ml-format-bar" role="toolbar" aria-label={t("mail.compose.formatting")}>
        <IconButton size="sm" icon={Undo2} className="ml-format-btn" label={t("mail.compose.undo")} onMouseDown={(e) => e.preventDefault()} onClick={() => runFormat("undo")}/>
        <IconButton size="sm" icon={Redo2} className="ml-format-btn" label={t("mail.compose.redo")} onMouseDown={(e) => e.preventDefault()} onClick={() => runFormat("redo")}/>
        <span className="ml-format-sep" aria-hidden="true"/>
        <SelectControl className="ml-format-select" aria-label={t("mail.compose.fontSize")} title={t("mail.compose.fontSize")} value={formats.size}
          onMouseDown={captureSelection}
          onChange={(event) => runFormat("fontSize", event.target.value)}>
          <option value="2">{t("mail.compose.size.small")}</option>
          <option value="3">{t("mail.compose.size.normal")}</option>
          <option value="5">{t("mail.compose.size.large")}</option>
          <option value="6">{t("mail.compose.size.huge")}</option>
        </SelectControl>
        <span className="ml-format-sep" aria-hidden="true"/>
        <IconButton size="sm" icon={Bold} className="ml-format-btn" active={formats.bold} aria-pressed={formats.bold} label={t("mail.compose.bold")} onMouseDown={(e) => e.preventDefault()} onClick={() => runFormat("bold")}/>
        <IconButton size="sm" icon={Italic} className="ml-format-btn" active={formats.italic} aria-pressed={formats.italic} label={t("mail.compose.italic")} onMouseDown={(e) => e.preventDefault()} onClick={() => runFormat("italic")}/>
        <IconButton size="sm" icon={Underline} className="ml-format-btn" active={formats.underline} aria-pressed={formats.underline} label={t("mail.compose.underline")} onMouseDown={(e) => e.preventDefault()} onClick={() => runFormat("underline")}/>
        <IconButton size="sm" icon={Strikethrough} className="ml-format-btn" active={formats.strike} aria-pressed={formats.strike} label={t("mail.compose.strikethrough")} onMouseDown={(e) => e.preventDefault()} onClick={() => runFormat("strikeThrough")}/>
        <IconButton size="sm" icon={Baseline} className="ml-format-btn" active={popover === "color"} data-compose-popover-trigger="color" aria-expanded={popover === "color"} label={t("mail.compose.textColor")} onMouseDown={(e) => { e.preventDefault(); captureSelection(); }} onClick={() => setPopover((current) => current === "color" ? null : "color")}/>
        <span className="ml-format-sep" aria-hidden="true"/>
        <IconButton size="sm" icon={AlignLeft} className="ml-format-btn" active={formats.align === "left"} aria-pressed={formats.align === "left"} label={t("mail.compose.alignLeft")} onMouseDown={(e) => e.preventDefault()} onClick={() => runFormat("justifyLeft")}/>
        <IconButton size="sm" icon={AlignCenter} className="ml-format-btn" active={formats.align === "center"} aria-pressed={formats.align === "center"} label={t("mail.compose.alignCenter")} onMouseDown={(e) => e.preventDefault()} onClick={() => runFormat("justifyCenter")}/>
        <IconButton size="sm" icon={AlignRight} className="ml-format-btn" active={formats.align === "right"} aria-pressed={formats.align === "right"} label={t("mail.compose.alignRight")} onMouseDown={(e) => e.preventDefault()} onClick={() => runFormat("justifyRight")}/>
        <span className="ml-format-sep" aria-hidden="true"/>
        <IconButton size="sm" icon={ListOrdered} className="ml-format-btn" active={formats.ordered} aria-pressed={formats.ordered} label={t("mail.compose.numberedList")} onMouseDown={(e) => e.preventDefault()} onClick={() => runFormat("insertOrderedList")}/>
        <IconButton size="sm" icon={List} className="ml-format-btn" active={formats.unordered} aria-pressed={formats.unordered} label={t("mail.compose.bulletedList")} onMouseDown={(e) => e.preventDefault()} onClick={() => runFormat("insertUnorderedList")}/>
        <IconButton size="sm" icon={IndentDecrease} className="ml-format-btn" label={t("mail.compose.decreaseIndent")} onMouseDown={(e) => e.preventDefault()} onClick={() => runFormat("outdent")}/>
        <IconButton size="sm" icon={IndentIncrease} className="ml-format-btn" label={t("mail.compose.increaseIndent")} onMouseDown={(e) => e.preventDefault()} onClick={() => runFormat("indent")}/>
        <Button size="sm" variant="text" className="ml-format-btn" aria-label={t("mail.compose.quote")} title={t("mail.compose.quote")} onMouseDown={(e) => e.preventDefault()} onClick={() => runFormat("quote")}><span className="ml-quote-icon" aria-hidden="true">”</span></Button>
        <IconButton size="sm" icon={RemoveFormatting} className="ml-format-btn" label={t("mail.compose.removeFormatting")} onMouseDown={(e) => e.preventDefault()} onClick={() => runFormat("removeFormat")}/>
      </div>}
      {!small && <footer className="ml-composer-actions">
        <Button variant="filled" className="ml-send" disabled={sending} onClick={() => void send()}>{t(sending ? "mail.compose.sending" : retry ? "mail.compose.tryAgain" : mergeMode ? "mail.merge.sendAll" : "mail.compose.send")}</Button>
        {!mergeMode && <Button size="sm" variant="text" className={`ml-round small ml-compose-tool ${showFormat ? "active" : ""}`} active={showFormat} aria-pressed={showFormat} aria-label={t("mail.compose.formatting")} title={t("mail.compose.formatting")} onClick={() => setShowFormat((shown) => !shown)}>
          <span className="ml-aa-icon" aria-hidden="true">{t("mail.compose.formattingGlyph")}</span>
        </Button>}
        <input ref={picker} type="file" multiple hidden onChange={(event) => { void attach(event.target.files); event.target.value = ""; }}/>
        <IconButton size="sm" icon={Paperclip} className="ml-round small ml-compose-tool" label={t("mail.compose.attach")} onClick={() => picker.current?.click()}/>
        {!mergeMode && <IconButton size="sm" icon={Link} className={`ml-round small ml-compose-tool ${popover === "link" ? "active" : ""}`} active={popover === "link"} data-compose-popover-trigger="link" aria-expanded={popover === "link"} label={t("mail.compose.insertLink")} onMouseDown={(e) => { e.preventDefault(); captureSelection(); }} onClick={openLinkPopover}/>}
        <IconButton size="sm" icon={Smile} className={`ml-round small ml-compose-tool ${popover === "emoji" ? "active" : ""}`} active={popover === "emoji"} data-compose-popover-trigger="emoji" aria-expanded={popover === "emoji"} label={t("mail.compose.insertEmoji")} onMouseDown={(e) => { e.preventDefault(); captureSelection(); }} onClick={() => setPopover((current) => current === "emoji" ? null : "emoji")}/>
        <IconButton size="sm" icon={HardDrive} className="ml-round small ml-compose-tool" label={t("mail.compose.insertFiles")} onClick={() => setChoosing(true)}/>
        <IconButton size="sm" icon={Image} className="ml-round small ml-compose-tool" label={t("mail.compose.insertPhoto")} onClick={pickPhotos}/>
        <WritingHelp key={JSON.stringify([draft.send, draft.from, draft.text, changed, writing?.state])}
          availability={writing} mailbox={draft.from} body={draft.text} subject={draft.subject} recipients={everyone}
          replace={text => {
            if (latest.current.send === draft.send && latest.current.text === draft.text) {
              lastSyncedHtml.current = undefined;
              setRichMode(false);
              set({ text, html: undefined });
            }
          }}
          insert={text => {
            if (richMode && editorRef.current) {
              const prefix = plainTextToHtml(text) + (latest.current.text ? "<div><br></div>" : "");
              editorRef.current.innerHTML = prefix + editorRef.current.innerHTML;
              syncFromEditor();
            } else {
              set({ text: draft.text ? text + (draft.text.startsWith("\n") ? "" : "\n\n") + draft.text : text });
            }
          }}/>
        <span className="ml-toolbar-gap"/>
        {saved && <span className="ml-muted ml-saved" role="status">{saved === "saving" ? t("mail.compose.saving") : saved === "saved" ? t("mail.compose.saved") : t("mail.compose.notSaved", { reason: saved.problem })}</span>}
        <IconButton size="sm" icon={Trash2} className="ml-round small ml-compose-tool" label={t("mail.compose.discard")} onClick={() => void finish(false)}/>
      </footer>}
    </section>
    {/* The workspace's one picker (OD3): uploads go to Mail/<mailbox> in the sender's Drive, then in as cards. */}
    {choosing && <FilePicker title={t("mail.compose.insertFiles")} action={t("mail.compose.insert")} multiple protectedFiles already={cards.map((card) => card.file)}
      uploadFolder={() => mailApi.uploadFolder(draft.from).then((made) => made.folder)} onClose={() => setChoosing(false)} onPick={({ files: picked }) => {
      setChoosing(false);
      const added = picked.filter((file) => !cards.some((card) => card.file === file.id)).map(driveCard);
      if (added.length) set({ cards: [...cards, ...added] });
    }}/>}
    {asking && <FileAccessDialog check={asking} onCancel={() => setAsking(undefined)} onDone={() => { setAsking(undefined); void send(true); }}/>}
    {sharing && <ShareDialog file={sharing.file} files={sharing.files} onClose={() => { setSharing(undefined); setChecks({}); set({ cards: [...cards] }); }}/>}
  </>;
}
