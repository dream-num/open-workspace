import type { CallRecord, EndpointRecord, InvitationRecord, ParticipantRecord, RtcRepository, TrackRecord } from "./repository.ts";

/* Calls and what belongs to them in memory: the repository's second implementation, for tests. */
export function memoryRtc(): RtcRepository {
  let state = {
    calls: new Map<string, CallRecord>(), invitations: new Map<string, InvitationRecord>(), participants: new Map<string, ParticipantRecord>(),
    endpoints: new Map<string, EndpointRecord>(), tracks: new Map<string, TrackRecord>(), grants: new Map<string, number>(),
  };
  const copy = <T>(value: T): T => structuredClone(value);
  const key = (...parts: string[]) => parts.join("\u0000");
  const newest = (left: CallRecord, right: CallRecord) => right.createdAt - left.createdAt || right.id.localeCompare(left.id);
  const oldest = <T extends { id: string; createdAt: number }>(left: T, right: T) => left.createdAt - right.createdAt || left.id.localeCompare(right.id);
  const over = (call: CallRecord) => call.state === "ended" || call.state === "failed";
  const store: Omit<RtcRepository, "atomically"> = {
    async call(workspace, id) { const found = state.calls.get(key(workspace, id)); return found && copy(found); },
    async putCall(call) { state.calls.set(key(call.workspace, call.id), copy(call)); },
    async callByOperation(workspace, operationId) {
      const found = [...state.calls.values()].find((call) => call.workspace === workspace && call.operationId === operationId);
      return found && copy(found);
    },
    async callsOf(workspace, originType, originId, limit) {
      return [...state.calls.values()].filter((call) => call.workspace === workspace && call.originType === originType && call.originId === originId)
        .sort(newest).slice(0, limit).map(copy);
    },
    async callsWith(workspace, user, limit) {
      const mine = new Set([
        ...[...state.participants.values()].filter((entry) => entry.workspace === workspace && entry.user === user).map((entry) => entry.call),
        ...[...state.invitations.values()].filter((entry) => entry.workspace === workspace && entry.invitee === user).map((entry) => entry.call),
      ]);
      return [...state.calls.values()].filter((call) => call.workspace === workspace && mine.has(call.id)).sort(newest).slice(0, limit).map(copy);
    },
    async unfinished(limit) { return [...state.calls.values()].filter((call) => !over(call)).sort((left, right) => -newest(left, right)).slice(0, limit).map(copy); },
    async invitations(workspace, call) {
      return [...state.invitations.values()].filter((entry) => entry.workspace === workspace && entry.call === call)
        .sort((left, right) => left.offeredAt - right.offeredAt || left.invitee.localeCompare(right.invitee)).map(copy);
    },
    async putInvitation(invitation) { state.invitations.set(key(invitation.workspace, invitation.call, invitation.invitee), copy(invitation)); },
    async invitationsFor(workspace, user, states) {
      return [...state.invitations.values()].filter((entry) => entry.workspace === workspace && entry.invitee === user && states.includes(entry.state))
        .sort((left, right) => right.offeredAt - left.offeredAt || right.call.localeCompare(left.call)).map(copy);
    },
    async participants(workspace, call) {
      return [...state.participants.values()].filter((entry) => entry.workspace === workspace && entry.call === call)
        .sort((left, right) => (left.joinedAt ?? Infinity) - (right.joinedAt ?? Infinity) || left.id.localeCompare(right.id)).map(copy);
    },
    async participant(workspace, id) { const found = state.participants.get(key(workspace, id)); return found && copy(found); },
    async participantOf(workspace, call, user) {
      const found = [...state.participants.values()].find((entry) => entry.workspace === workspace && entry.call === call && entry.user === user);
      return found && copy(found);
    },
    async putParticipant(participant) {
      const clash = [...state.participants.values()].find((entry) => entry.workspace === participant.workspace && entry.call === participant.call
        && entry.user === participant.user && entry.id !== participant.id);
      if (clash) throw new Error(`${participant.user} has a participant in ${participant.call} already.`);
      state.participants.set(key(participant.workspace, participant.id), copy(participant));
    },
    async endpoints(workspace, call) { return [...state.endpoints.values()].filter((entry) => entry.workspace === workspace && entry.call === call).sort(oldest).map(copy); },
    async endpoint(workspace, id) { const found = state.endpoints.get(key(workspace, id)); return found && copy(found); },
    async putEndpoint(endpoint) { state.endpoints.set(key(endpoint.workspace, endpoint.id), copy(endpoint)); },
    async tracks(workspace, call) { return [...state.tracks.values()].filter((entry) => entry.workspace === workspace && entry.call === call).sort(oldest).map(copy); },
    async putTrack(track) { state.tracks.set(key(track.workspace, track.id), copy(track)); },
    async useGrant(id, _workspace, expiresAt, now) {
      for (const [grant, until] of state.grants) if (until < now) state.grants.delete(grant);
      if (state.grants.has(id)) return false;
      state.grants.set(id, expiresAt);
      return true;
    },
  };
  // Transactions take turns, as a database's do: two answers at once are settled one after the other (RTC-018).
  let turn: Promise<unknown> = Promise.resolve();
  const inside: RtcRepository = { ...store, atomically: (change) => change(inside) };
  return {
    ...store,
    atomically<T>(change: (store: RtcRepository) => Promise<T>): Promise<T> {
      const run = turn.then(async () => {
        const before = structuredClone(state);
        try { return await change(inside); } catch (error) { state = before; throw error; }
      });
      turn = run.catch(() => undefined);
      return run;
    },
  };
}
