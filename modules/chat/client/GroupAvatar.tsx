import {
  CHAT_CONVERSATION_AVATAR_MAX_BYTES,
  collageMaxForSize,
  collageRowPattern,
  type ChatPerson,
  type ConversationKind,
  type ConversationView,
} from "@open-workspace/chat-contracts";
import { useDefaultAvatarStyle } from "@open-workspace/client-core/account";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { RotateCcw, Upload, Users } from "@open-workspace/client-core/ui/icons";
import { memberPicture } from "@open-workspace/core/member-portraits";
import { useRef, useState, type ChangeEvent } from "react";
import { chatApi } from "./api";
import "./group-avatar.css";

/*
 * Group conversation & space avatar (Option A, docs/ui/chat.md):
 * - Custom uploaded cover fills a rounded square (25% radius) at every size.
 * - Without a custom cover, renders a balanced 1..9 member collage inside the same rounded square:
 *   24px drawer rows converge to 2×2 (max 4 members) for legibility; >=32px headers, Home rows and
 *   dialogs render up to 3×3 (9 members) in stable join order so every participant sees the same icon.
 */

export interface GroupAvatarSource {
  id: string;
  kind?: ConversationKind;
  name?: string;
  avatarUrl?: string;
  avatarPeople?: ChatPerson[];
  people?: ChatPerson[];
}

const ACCEPTED_MIME = new Set(["image/png", "image/jpeg", "image/webp"]);

function toneIndex(id: string): number {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = ((hash << 5) - hash + id.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % 6;
}

function initialOf(name: string): string {
  const trimmed = name.trim();
  return ([...trimmed][0] ?? "?").toUpperCase();
}

export function ConversationAvatar({ conversation, size }: { conversation: GroupAvatarSource; size: number }) {
  const avatarStyle = useDefaultAvatarStyle();
  const radius = Math.round(size * 0.25);
  const spaceClasses = conversation.kind === "space" ? " ch-avatar space" : "";

  if (conversation.avatarUrl) {
    return (
      <span
        className={`ch-group-avatar custom${spaceClasses}`}
        data-testid="conversation-avatar"
        data-mode="cover"
        data-avatar-size={size}
        style={{ width: size, height: size, borderRadius: radius }}
        aria-hidden
      >
        <img src={conversation.avatarUrl} alt="" width={size} height={size} />
      </span>
    );
  }

  const rawPeople = conversation.avatarPeople?.length ? conversation.avatarPeople : (conversation.people ?? []);
  const eligible = rawPeople.filter((person) => person.state !== "erased");
  if (!eligible.length) {
    const label = conversation.name?.trim();
    return (
      <span
        className={`ch-group-avatar fallback${spaceClasses}`}
        data-testid="conversation-avatar"
        data-mode="fallback"
        data-avatar-size={size}
        style={{ width: size, height: size, borderRadius: radius, fontSize: Math.round(size * 0.45) }}
        aria-hidden
      >
        {label ? initialOf(label) : <Users size={Math.max(12, Math.round(size * 0.55))} />}
      </span>
    );
  }

  const max = collageMaxForSize(size);
  const tiles = eligible.slice(0, max);
  const rows = collageRowPattern(tiles.length);
  const cols = tiles.length <= 1 ? 1 : tiles.length <= 4 ? 2 : 3;
  const pad = size <= 24 ? 1.5 : size <= 32 ? 2 : 2.5;
  const gap = size <= 24 ? 1 : size <= 32 ? 1.5 : 2;
  const cell = (size - pad * 2 - gap * (cols - 1)) / cols;
  const cellRadius = Math.max(1.5, Math.round(cell * 0.22 * 10) / 10);
  const fontSize = Math.max(7, Math.round(cell * 0.54));

  let offset = 0;
  return (
    <span
      className={`ch-group-avatar collage${spaceClasses}`}
      data-testid="conversation-avatar"
      data-mode="collage"
      data-collage-count={tiles.length}
      data-avatar-size={size}
      style={{ width: size, height: size, borderRadius: radius, padding: pad, gap }}
      aria-hidden
    >
      {rows.map((rowCount, rowIndex) => {
        const slice = tiles.slice(offset, offset + rowCount);
        offset += rowCount;
        return (
          <span key={rowIndex} className="ch-collage-row" style={{ gap }}>
            {slice.map((person) => {
              const departed = person.state === "departed";
              const picture = departed ? person.picture : memberPicture(person.id, person.picture, avatarStyle);
              if (picture) {
                return (
                  <img
                    key={person.id}
                    src={picture}
                    referrerPolicy="no-referrer"
                    alt=""
                    className={`ch-collage-cell${departed ? " departed" : ""}`}
                    style={{ width: cell, height: cell, borderRadius: cellRadius }}
                  />
                );
              }
              return (
                <span
                  key={person.id}
                  className={`ch-collage-initial ch-collage-tone-${toneIndex(person.id)}${departed ? " departed" : ""}`}
                  style={{ width: cell, height: cell, borderRadius: cellRadius, fontSize }}
                >
                  {initialOf(person.name)}
                </span>
              );
            })}
          </span>
        );
      })}
    </span>
  );
}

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
