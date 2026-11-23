import type { ChatMessage, ChatPerson, ConversationView, MeetingCard } from "@open-workspace/chat-contracts";
import { EVERYONE, MESSAGE_LIMIT } from "@open-workspace/chat-contracts/text";
import { appById } from "@open-workspace/client-core/apps";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { errorText, Popover } from "@open-workspace/client-core/shell";
import { createFile } from "@open-workspace/client-core/storage";
import { Bold, Code, HardDrive, Italic, List, ListOrdered, Plus, Send, Smile, Strikethrough, Type, Upload, Video, X } from "@open-workspace/client-core/ui/icons";
import { viewerFor } from "@open-workspace/client-core/uploads";
import { useEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { chatApi, type Draft } from "./api";
import { DrivePicker, FileAccessDialog } from "./Dialogs";
import { EmojiPicker } from "./Emoji";
import type { ChatStorage } from "./local";
import { createInputHistory, editMessage, readDraft, replaceText, type ComposerDraft, type TextSelection } from "./mentions";
import { Avatar, External } from "./Message";

/*
 * The composer, as Google Chat's: a rounded field with formatting, emoji, files from Drive or the device, a meeting, and
 * mentions picked from the conversation's people (CHAT-010, CHAT-011). Enter sends and Shift+Enter starts a new line.
 * What is being written is kept on this device until it is sent, so that coming back from a file finds it (CAT-12).
 * Files go into the sender's Drive first, and before a card is sent the sender is told who cannot open it (CHAT-041).
 */

interface Attached { id: string; name: string; uploading?: boolean }

export function Composer({ drafts, conversation, thread, me, people, catalog, editing, onSend, onEdit, onCancelEdit, label, placeholder }: {
  drafts: ChatStorage["drafts"]; conversation: ConversationView; thread?: string; me: string; people: ChatPerson[]; catalog: WorkspaceFile[];
  editing?: ChatMessage; onSend(draft: Draft): Promise<void>; onEdit(message: ChatMessage, draft: Draft): Promise<void>; onCancelEdit(): void;
  label: string; placeholder: string;
}) {
  const t = useT();
  const [composing, setComposing] = useState(() => readDraft(drafts.get(conversation.id, thread)));
  const [edited, setEdited] = useState<{ id: string; draft: ComposerDraft }>();
  const writing = editing ? edited?.id === editing.id ? edited.draft : editMessage(editing) : composing;
  const { text, picked } = writing;
  function write(next: ComposerDraft) {
    if (editing) setEdited({ id: editing.id, draft: next });
    else setComposing(next);
  }
  const [attached, setAttached] = useState<Attached[]>([]);
  const [meeting, setMeeting] = useState<MeetingCard>();
  const [formatting, setFormatting] = useState(false);
  const [emoji, setEmoji] = useState(false);
  const [picking, setPicking] = useState(false);
  const [checking, setChecking] = useState<{ files: string[]; draft: Draft; writing: ComposerDraft }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [mention, setMention] = useState<{ query: string; start: number; index: number }>();
  const field = useRef<HTMLTextAreaElement>(null);
  const upload = useRef<HTMLInputElement>(null);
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
    if (editing) field.current?.focus();
  }, [editing?.id]);
  useEffect(() => { drafts.set(conversation.id, thread, composing); }, [drafts, composing, conversation.id, thread]);
  // The field grows with what is written, up to a third of the window.
  useEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, Math.round(window.innerHeight / 3))}px`;
  }, [text]);

  const others = people.filter((person) => person.id !== me);
  const candidates = mention ? others.filter((person) => person.name.toLowerCase().includes(mention.query.toLowerCase())).slice(0, 8) : [];
  const allowsAll = conversation.may.mentionEveryone.allowed && (!mention || "all".startsWith(mention.query.toLowerCase()));

  function suggest(value: string, caret: number, end = caret) {
    if (end !== caret) { setMention(undefined); return; }
    const before = value.slice(0, caret);
    const found = /(^|\s)@([^\s@]{0,30})$/.exec(before);
    setMention(found ? { query: found[2], start: caret - found[2].length - 1, index: 0 } : undefined);
  }
  function choose(person: ChatPerson | "all") {
    if (!mention) return;
    const name = person === "all" ? EVERYONE.slice(1) : person.name;
    const caret = mention.start + mention.query.length + 1;
    const next = replaceText(writing, mention.start, caret, `@${name} `);
    next.picked.push({ ...(person === "all" ? {} : { user: person.id }), start: mention.start, length: name.length + 1 });
    write(next);
    setMention(undefined);
    requestAnimationFrame(() => {
      const at = mention.start + name.length + 2;
      field.current?.focus();
      field.current?.setSelectionRange(at, at);
    });
  }

  function wrap(mark: string) {
    const element = field.current!;
    const { selectionStart: start, selectionEnd: end } = element;
    write(replaceText(replaceText(writing, end, end, mark), start, start, mark));
    setMention(undefined);
    requestAnimationFrame(() => { element.focus(); element.setSelectionRange(start + mark.length, end + mark.length); });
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
  async function uploadFiles(files: File[]) {
    if (!files.length) return;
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

  function draftOf(): Draft {
    const everyone = conversation.may.mentionEveryone.allowed && picked.some((entry) => entry.user === undefined);
    const mentions = picked.flatMap(({ user, start, length }) => user === undefined ? [] : [{ user, start, length }]).sort((a, b) => a.start - b.start);
    return {
      text: text.trim() ? text : "", mentions, ...(everyone ? { everyone: true } : {}),
      ...(attached.length ? { files: attached.filter((entry) => !entry.uploading).map((entry) => entry.id) } : {}),
      ...(meeting ? { meeting } : {}), ...(thread ? { thread } : {}),
    };
  }
  const empty = !text.trim() && !attached.length && !meeting;

  async function submit(draft = draftOf(), checked = false, sentText = writing) {
    if (busy || empty || attached.some((entry) => entry.uploading)) return;
    setError("");
    if (editing) {
      setBusy(true);
      try { await onEdit(editing, draft); }
      catch (failure) { setError(errorText(failure)); }
      finally { setBusy(false); }
      return;
    }
    // Before a card goes out, who cannot open it, and whether people from outside are here (CHAT-041, CHAT-063).
    if (!checked && draft.files?.length) {
      setBusy(true);
      try {
        const check = await chatApi.checkFiles(conversation.id, draft.files);
        if (check.external || check.files.some((entry) => entry.cannotOpen.length)) {
          setChecking({ files: draft.files, draft, writing: sentText });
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
    setMention(undefined);
    setAttached([]);
    setMeeting(undefined);
    drafts.clear(conversation.id, thread);
    try {
      await onSend(draft);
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
    if (event.nativeEvent.isComposing) return;
    if (mention && (candidates.length || allowsAll)) {
      const count = candidates.length + (allowsAll ? 1 : 0);
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setMention({ ...mention, index: (mention.index + (event.key === "ArrowDown" ? 1 : count - 1)) % count });
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        choose(mention.index < candidates.length ? candidates[mention.index] : "all");
        return;
      }
      if (event.key === "Escape") { setMention(undefined); return; }
    }
    if (event.key === "Escape" && editing) { onCancelEdit(); return; }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit();
    }
  }

  return <div className={`ch-composer ${editing ? "editing" : ""}`}>
    {editing && <div className="ch-editing">{t("chat.editingMessage")}<button type="button" onClick={onCancelEdit}>{t("chat.cancel")}</button></div>}
    {mention && (candidates.length > 0 || allowsAll) && <ul className="ch-mentions" role="listbox" aria-label={t("chat.mentionSomeone")}>
      {candidates.map((person, index) => <li key={person.id} role="option" aria-selected={index === mention.index}
        onMouseDown={(event) => { event.preventDefault(); choose(person); }}><Avatar person={person} size={24}/><span>{person.name}</span>{candidates.some((other) => other.id !== person.id && other.name === person.name) && <small>{person.email ?? person.id}</small>}{person.external && <External/>}</li>)}
      {allowsAll && <li role="option" aria-selected={mention.index === candidates.length} onMouseDown={(event) => { event.preventDefault(); choose("all"); }}>
        <span className="ch-avatar all" aria-hidden>@</span><span>{t("chat.everyone")}</span></li>}
    </ul>}
    <div className="ch-field">
      {formatting && <div className="ch-format" role="toolbar" aria-label={t("chat.formatting")}>
        <button type="button" aria-label={t("chat.bold")} title={t("chat.bold")} onClick={() => wrap("*")}><Bold size={18}/></button>
        <button type="button" aria-label={t("chat.italic")} title={t("chat.italic")} onClick={() => wrap("_")}><Italic size={18}/></button>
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
      <textarea ref={field} rows={1} aria-label={label} placeholder={placeholder} value={text} maxLength={MESSAGE_LIMIT}
        onInput={(event) => {
          const { value, selectionStart } = event.currentTarget;
          write(trackInput(writing, value, selectionStart, (event.nativeEvent as InputEvent).inputType, beforeInput.current));
          beforeInput.current = undefined;
          suggest(value, selectionStart);
        }} onKeyDown={keyDown} onPaste={pasted}
        onSelect={(event) => suggest(event.currentTarget.value, event.currentTarget.selectionStart, event.currentTarget.selectionEnd)}/>
      <div className="ch-tools">
        <Popover className="ch-plus" label={t("chat.add")} icon={<Plus size={20}/>} align="start">
          <button type="button" onClick={() => upload.current?.click()}><Upload size={20}/>{t("chat.uploadFromDevice")}</button>
          <button type="button" onClick={() => setPicking(true)}><HardDrive size={20}/>{t("chat.addFromDrive")}</button>
          <button type="button" disabled={!meetReady} title={meetReady ? undefined : t("chat.meetingWaits")}
            onClick={() => setMeeting({ title: t("chat.meeting"), link: "#/meet" })}><Video size={20}/>{t("chat.videoMeeting")}</button>
        </Popover>
        <button type="button" className={formatting ? "on" : ""} aria-pressed={formatting} aria-label={t("chat.formatting")} title={t("chat.formatting")} onClick={() => setFormatting(!formatting)}><Type size={20}/></button>
        <span className="ch-emoji-holder">
          <button type="button" aria-label={t("chat.addEmoji")} title={t("chat.addEmoji")} onClick={() => setEmoji(!emoji)}><Smile size={20}/></button>
          {emoji && <EmojiPicker onPick={(value) => { setEmoji(false); insert(value); }} onClose={() => setEmoji(false)}/>}
        </span>
        <button type="button" aria-label={t("chat.uploadFromDevice")} title={t("chat.uploadFromDevice")} onClick={() => upload.current?.click()}><Upload size={20}/></button>
        <button type="button" aria-label={t("chat.addFromDrive")} title={t("chat.addFromDrive")} onClick={() => setPicking(true)}><HardDrive size={20}/></button>
        <span className="ch-grow"/>
        <button type="button" className="ch-send" aria-label={editing ? t("chat.saveEdit") : t("chat.send")} title={editing ? t("chat.saveEdit") : t("chat.send")}
          disabled={empty || busy || attached.some((entry) => entry.uploading)} onClick={() => void submit()}><Send size={20}/></button>
      </div>
      <input ref={upload} type="file" multiple hidden aria-label={t("chat.uploadFromDevice")} onChange={(event) => { void uploadFiles([...event.target.files ?? []]); event.target.value = ""; }}/>
    </div>
    {error && <p className="ch-error" role="alert">{error}</p>}
    {picking && <DrivePicker catalog={catalog} onClose={() => setPicking(false)} onPick={(files) => {
      setPicking(false);
      setAttached((current) => [...current, ...files.filter((file) => !current.some((entry) => entry.id === file.id)).map((file) => ({ id: file.id, name: file.name }))]);
    }}/>}
    {checking && <FileAccessDialog conversation={conversation} files={checking.files} onClose={() => setChecking(undefined)}
      onSend={async () => { const { draft, writing: sentText } = checking; setChecking(undefined); await submit(draft, true, sentText); }}/>}
  </div>;
}
