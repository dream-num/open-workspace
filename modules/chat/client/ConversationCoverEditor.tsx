import { CHAT_CONVERSATION_AVATAR_MAX_BYTES, type ConversationView } from "@open-workspace/chat-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { RotateCcw, Upload } from "@open-workspace/client-core/ui/icons";
import { useRef, useState, type ChangeEvent } from "react";
import { chatApi } from "./api";
import { ConversationAvatar } from "./GroupAvatar";

const ACCEPTED_MIME = new Set(["image/png", "image/jpeg", "image/webp"]);

export function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error("Could not read the selected image."));
    reader.readAsDataURL(file);
  });
}

/** Shared cover preview, upload, and restore-default controls for group conversations and spaces. */
export function ConversationCoverEditor({
  conversation,
  onUpdated,
}: {
  conversation: ConversationView;
  onUpdated(next: ConversationView): void;
}) {
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const changeAvatar = conversation.may.changeAvatar;
  const allowed = Boolean(changeAvatar?.allowed);
  const refusal = changeAvatar && !changeAvatar.allowed ? t(`chat.why.${changeAvatar.why}`) : undefined;

  async function onPickFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setError("");
    if (file.type && !ACCEPTED_MIME.has(file.type.toLowerCase())) {
      setError(t("chat.cover.invalidType"));
      return;
    }
    if (file.size > CHAT_CONVERSATION_AVATAR_MAX_BYTES) {
      setError(t("chat.cover.tooLarge"));
      return;
    }
    setBusy(true);
    try {
      const base64 = await readFileAsBase64(file);
      const updated = await chatApi.setAvatar(conversation.id, base64);
      onUpdated(updated);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function onClear() {
    setError("");
    setBusy(true);
    try {
      const updated = await chatApi.clearAvatar(conversation.id);
      onUpdated(updated);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="ch-cover-editor" data-testid="conversation-cover-editor">
      <div className="ch-cover-preview">
        <ConversationAvatar conversation={conversation} size={56} />
        <div className="ch-cover-meta">
          <strong>{t("chat.cover.title")}</strong>
          <small>{conversation.avatarUrl ? t("chat.cover.customHint") : t("chat.cover.collageHint")}</small>
        </div>
      </div>
      <div className="ch-cover-actions">
        <input
          ref={inputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="ch-visually-hidden"
          aria-label={t("chat.cover.upload")}
          data-testid="conversation-cover-input"
          disabled={!allowed || busy}
          onChange={(event) => void onPickFile(event)}
        />
        <button
          type="button"
          className="ch-cover-btn ch-cover-primary"
          disabled={!allowed || busy}
          title={refusal}
          onClick={() => inputRef.current?.click()}
        >
          <Upload size={16} />
          <span>{t(conversation.avatarUrl ? "chat.cover.replace" : "chat.cover.upload")}</span>
        </button>
        {conversation.avatarUrl && (
          <button
            type="button"
            className="ch-cover-btn ch-cover-secondary"
            disabled={!allowed || busy}
            title={refusal}
            onClick={() => void onClear()}
          >
            <RotateCcw size={16} />
            <span>{t("chat.cover.restore")}</span>
          </button>
        )}
      </div>
      {!allowed && refusal && <p className="ch-note">{refusal}</p>}
      {error && <p className="ch-error" role="alert">{error}</p>}
    </div>
  );
}
