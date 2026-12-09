import type { StoredMember, StoredMessage } from "./repository.ts";

/*
 * Unified Chat message visibility and expiry decision (CL1; CHAT-150).
 * Every read path (timeline, get, locate, previews, unread, quotes, files, threads, search,
 * Knowledge, audience) and expiry sweep shares these pure predicates with the server's clock.
 */

/**
 * Effective minimum readable position for a member (CHAT-004, CHAT-155).
 * When `clearedBeforePosition > 0`, messages at `position <= clearedBeforePosition` are hidden
 * for this reader, so the minimum readable position is `Math.max(firstPosition, clearedBeforePosition + 1)`.
 */
export function readableFloor(member: Pick<StoredMember, "firstPosition" | "clearedBeforePosition">): number {
  const cleared = member.clearedBeforePosition ?? 0;
  return cleared > 0 ? Math.max(member.firstPosition, cleared + 1) : member.firstPosition;
}

/** Whether a message's expiry deadline has arrived at time `now` (CHAT-150, CHAT-157, CHAT-159). */
export function isMessageExpired(message: Pick<StoredMessage, "expiresAt">, now: number): boolean {
  return typeof message.expiresAt === "number" && now >= message.expiresAt;
}

/** Whether a member can read a non-removed, non-expired message at time `now` (CHAT-150). */
export function canReadMessage(
  member: Pick<StoredMember, "state" | "firstPosition" | "clearedBeforePosition">,
  message: Pick<StoredMessage, "position" | "removedAt" | "expiresAt">,
  now: number,
): boolean {
  return member.state === "active"
    && message.position >= readableFloor(member)
    && message.removedAt === undefined
    && !isMessageExpired(message, now);
}

/** Whether a non-removed message has reached its expiry deadline and is due for removal at time `now`. */
export function isDueForRemoval(
  message: Pick<StoredMessage, "removedAt" | "expiresAt">,
  now: number,
): boolean {
  return message.removedAt === undefined && typeof message.expiresAt === "number" && now >= message.expiresAt;
}
