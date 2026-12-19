import { CHAT_EMOJI_BYTES, CHAT_EMOJI_NAME, CHAT_EMOJI_PATH, type ChatEmoji, type ChatEmojiList } from "@open-workspace/chat-contracts";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { useEffect, useState } from "react";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { chatApi } from "./api";
import { readFileAsBase64 } from "./ConversationCoverEditor";

export function useOrganizationEmoji(enabled: boolean) {
  const [list, setList] = useState<ChatEmojiList | null>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void chatApi.emojis().then(result => { if (active) setList(result); }, () => { if (active) setList(null); });
    return () => { active = false; };
  }, [enabled, revision]);
  return { list, reload: () => setRevision(value => value + 1) };
}

function Preview({ item }: { item: ChatEmoji }) {
  return <img loading="lazy" decoding="async" width={32} height={32} alt={item.name}
    src={`${CHAT_EMOJI_PATH}/${item.name}?preview=${item.id}`}/>;
}

export function EmojiUpload({ list, reload }: { list: ChatEmojiList; reload: () => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File>();
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit() {
    if (!file || !CHAT_EMOJI_NAME.test(name) || file.size > CHAT_EMOJI_BYTES || !file.size) {
      setError(t("chat.emoji.hint"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      await chatApi.uploadEmoji(name, await readFileAsBase64(file));
      setOpen(false);
      setFile(undefined);
      reload();
    } catch (failure) {
      setError(failure instanceof CapabilityRefusal && failure.code === "conflict" ? t("chat.emoji.taken") : errorText(failure));
    } finally {
      setBusy(false);
    }
  }
  const pending = list.items.filter(item => item.status === "pending");
  return <div className="ch-emoji-upload">
    {list.canUpload && !open && <button type="button" onClick={() => setOpen(true)}>{t("chat.emoji.upload")}</button>}
    {open && <>
      <input type="file" aria-label={t("chat.emoji.file")} accept="image/png,image/gif,image/jpeg,image/webp" disabled={busy}
        onChange={event => {
          const picked = event.target.files?.[0];
          setFile(picked);
          setName(picked?.name.replace(/\.[^.]+$/, "").toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 32) ?? "");
          setError("");
        }}/>
      <input type="text" aria-label={t("chat.emoji.name")} placeholder={t("chat.emoji.name")} maxLength={32}
        value={name} disabled={busy} onChange={event => setName(event.target.value.toLowerCase())}
        onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void submit(); } }}/>
      <small>{t("chat.emoji.hint")} {list.requiresReview && t("chat.emoji.requiresReview")}</small>
      {error && <small role="alert">{error}</small>}
      <div>
        <button type="button" disabled={!file || busy} onClick={() => void submit()}>{t("chat.emoji.upload")}</button>
        <button type="button" disabled={busy} onClick={() => { setOpen(false); setFile(undefined); setError(""); }}>{t("chat.cancel")}</button>
      </div>
    </>}
    {!open && pending.length > 0 && <div><small>{t("chat.emoji.pending")}</small>{pending.map(item => <Preview key={item.id} item={item}/>)}</div>}
  </div>;
}

export function AdminEmoji() {
  const t = useT();
  const [open, setOpen] = useState(false);
  const { list, reload } = useOrganizationEmoji(open);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState("");
  async function review(id: string, action: "approve" | "reject" | "remove") {
    setBusy(true);
    setError("");
    try {
      await chatApi.reviewEmoji(id, action);
      setRemoving("");
      reload();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }
  return <details className="ch-admin-emoji" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t("chat.emoji.manage")}</summary>
    {error && <p role="alert">{error}</p>}
    {open && !list && (list === null ? <p role="status">{t("chat.emoji.unavailablePack")}</p> : <LoadingBar label={t("chat.loading")}/>)}
    {open && list && <>
      {!list.items.length && <p>{t("chat.emoji.empty")}</p>}
      {list.items.map(item => <div key={item.id}>
        <Preview item={item}/><span>{item.name}</span>
        {item.status === "pending" ? <>
          <small>{t("chat.emoji.pending")}</small>
          <button type="button" className="ad-button" disabled={busy} onClick={() => void review(item.id, "approve")}>{t("chat.emoji.approve")}</button>
          <button type="button" className="ad-button" disabled={busy} onClick={() => void review(item.id, "reject")}>{t("chat.emoji.reject")}</button>
        </> : removing === item.id ? <>
          <small>{t("chat.emoji.removeConfirm", { name: item.name })}</small>
          <button type="button" className="ad-button" disabled={busy} onClick={() => void review(item.id, "remove")}>{t("chat.remove")}</button>
          <button type="button" className="ad-button" disabled={busy} onClick={() => setRemoving("")}>{t("chat.cancel")}</button>
        </> : <button type="button" className="ad-button" onClick={() => setRemoving(item.id)}>{t("chat.remove")}</button>}
      </div>)}
    </>}
  </details>;
}
