import {
  collageMaxForSize,
  collageRowPattern,
  type ChatPerson,
  type ConversationKind,
} from "@open-workspace/chat-contracts";
import { useDefaultAvatarStyle } from "@open-workspace/client-core/account";
import { Users } from "@open-workspace/client-core/ui/icons";
import { memberPicture } from "@open-workspace/core/member-portraits";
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
        <img src={conversation.avatarUrl} loading="lazy" decoding="async" alt="" width={size} height={size} />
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
                    loading="lazy"
                    decoding="async"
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
