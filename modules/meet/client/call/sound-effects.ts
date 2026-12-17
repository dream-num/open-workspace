import type { CallSnapshot } from "@open-workspace/core/call";
import type { WorkspaceSoundId } from "@open-workspace/client-core/sound";

/*
 * Pure state-transition rules for Meet and Chat call UI sounds.
 * Keeps sound triggers deterministic, suppresses noisy join/leave chimes in large meetings (>10 people),
 * and ensures initial snapshots never fire spurious chimes on room load.
 */

/** Suppress peer join/leave chimes above this room size so large meetings stay calm. */
export const PEER_CHIME_MAX_PARTICIPANTS = 10;

export type CallSnapshotLike = Pick<CallSnapshot, "participants" | "invitations">;

/**
 * Computes which in-call event sounds should fire when a call snapshot transitions from `previous` to `next`.
 * Always returns an empty list on the initial snapshot (`previous === undefined`).
 */
export function diffCallSoundEvents(
  previous: CallSnapshotLike | undefined,
  next: CallSnapshotLike,
  selfParticipantId: string,
  isHost: boolean,
): WorkspaceSoundId[] {
  if (!previous) return [];

  const sounds: WorkspaceSoundId[] = [];
  const prevById = new Map(previous.participants.map((p) => [p.id, p]));
  const nextAdmitted = next.participants.filter((p) => p.admission === "admitted");
  const prevAdmitted = previous.participants.filter((p) => p.admission === "admitted");
  const prevAdmittedIds = new Set(prevAdmitted.map((p) => p.id));
  const nextAdmittedIds = new Set(nextAdmitted.map((p) => p.id));

  const calmRoom = Math.max(prevAdmitted.length, nextAdmitted.length) <= PEER_CHIME_MAX_PARTICIPANTS;

  if (calmRoom) {
    const someoneJoined = nextAdmitted.some((p) => p.id !== selfParticipantId && !prevAdmittedIds.has(p.id));
    if (someoneJoined) sounds.push("call-peer-join");

    const someoneLeft = prevAdmitted.some((p) => p.id !== selfParticipantId && !nextAdmittedIds.has(p.id));
    if (someoneLeft) sounds.push("call-peer-leave");
  }

  const someoneRaisedHand = nextAdmitted.some((p) => {
    if (p.id === selfParticipantId || !p.hand) return false;
    const before = prevById.get(p.id);
    return !before || !before.hand;
  });
  if (someoneRaisedHand) sounds.push("call-hand");

  if (isHost) {
    const prevWaitingIds = new Set(previous.participants.filter((p) => p.admission === "waiting").map((p) => p.id));
    const someoneKnocked = next.participants.some((p) => p.admission === "waiting" && !prevWaitingIds.has(p.id));
    if (someoneKnocked) sounds.push("call-knock");
  }

  return sounds;
}

/**
 * Returns true while an outgoing direct/Chat call is actively ringing at least one invitee
 * and only the caller is admitted in the room so far.
 */
export function shouldPlayRingback(
  kind: "meeting" | "call",
  snapshot: CallSnapshotLike | undefined,
  active: boolean,
): boolean {
  if (kind !== "call" || !active || !snapshot) return false;
  const admitted = snapshot.participants.filter((p) => p.admission === "admitted");
  if (admitted.length !== 1) return false;
  return snapshot.invitations.some((inv) => inv.state === "offered");
}
