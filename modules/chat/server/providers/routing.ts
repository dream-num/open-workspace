import { WorkspaceError } from "@open-workspace/core/errors";
import { readProviderRooms, type ChatProvider, type ProviderState } from "../provider.ts";
import type { ActiveChatBackend } from "../settings.ts";
import { isBuiltinMedia, isBuiltinRoom, isBuiltinSyncToken } from "./builtin.ts";

/*
 * Per-organization Chat provider router: uses the built-in stateless workspace database provider by default, switches
 * seamlessly to Matrix (Tuwunel) when an organization configures `chat.matrix.url` + `chat.matrix.jwtKey` (or selects
 * `chat.provider = "matrix"`), and refuses operations with `not_configured` when `chat.provider = "none"` (AT-20).
 */

const NOT_CONFIGURED_REASON = "No message server is set for Chat in this organization.";
const NOT_CONFIGURED_MESSAGE = "Chat has no message server in this organization. An administrator sets one in Admin › Apps › Chat.";

function notConfigured(): never {
  throw new WorkspaceError("not_configured", NOT_CONFIGURED_MESSAGE);
}

export function routingChatProvider(options: {
  backend(workspace: string): Promise<ActiveChatBackend>;
  builtin: ChatProvider;
  matrix: ChatProvider;
}): ChatProvider {
  const { backend, builtin, matrix } = options;

  async function forWorkspace(workspace: string): Promise<ChatProvider> {
    const active = await backend(workspace);
    if (active === "none") notConfigured();
    return active === "matrix" ? matrix : builtin;
  }

  async function forRoom(workspace: string, room: string): Promise<ChatProvider> {
    const active = await backend(workspace);
    if (active === "none") notConfigured();
    if (isBuiltinRoom(room)) return builtin;
    return active === "matrix" ? matrix : builtin;
  }

  return {
    async state(workspace): Promise<ProviderState> {
      const active = await backend(workspace);
      if (active === "none") return { configured: false, ready: false, reason: NOT_CONFIGURED_REASON };
      return active === "matrix" ? matrix.state(workspace) : builtin.state(workspace);
    },
    async createRoom(workspace, conversation, members) {
      return (await forWorkspace(workspace)).createRoom(workspace, conversation, members);
    },
    async setMembers(workspace, room, members) {
      return (await forRoom(workspace, room)).setMembers(workspace, room, members);
    },
    async setRoom(workspace, room, details) {
      return (await forRoom(workspace, room)).setRoom(workspace, room, details);
    },
    async send(workspace, room, sender, message, transaction, authorize) {
      return (await forRoom(workspace, room)).send(workspace, room, sender, message, transaction, authorize);
    },
    async edit(workspace, room, sender, target, message, transaction, authorize) {
      return (await forRoom(workspace, room)).edit(workspace, room, sender, target, message, transaction, authorize);
    },
    async react(workspace, room, user, target, emoji, transaction) {
      return (await forRoom(workspace, room)).react(workspace, room, user, target, emoji, transaction);
    },
    async settleEdit(workspace, room, sender, target, transaction) {
      return (await forRoom(workspace, room)).settleEdit(workspace, room, sender, target, transaction);
    },
    async edits(workspace, room, target) {
      return (await forRoom(workspace, room)).edits(workspace, room, target);
    },
    async putMedia(workspace, sender, media) {
      return (await forWorkspace(workspace)).putMedia(workspace, sender, media);
    },
    async media(workspace, uri) {
      const active = await backend(workspace);
      if (active === "none") notConfigured();
      if (isBuiltinMedia(uri)) return builtin.media(workspace, uri);
      return matrix.media(workspace, uri);
    },
    async transcript(workspace, room, target, transcript, transaction) {
      return (await forRoom(workspace, room)).transcript(workspace, room, target, transcript, transaction);
    },
    async redact(workspace, room, target, reason, authorize, decision) {
      return (await forRoom(workspace, room)).redact(workspace, room, target, reason, authorize, decision);
    },
    async readPreviews(workspace, events) {
      if (![...events.values()].every(isBuiltinRoom)) return undefined;
      if (await backend(workspace) === "none") notConfigured();
      return builtin.readPreviews?.(workspace, events);
    },
    async read(workspace, room, eventIds) {
      return (await forRoom(workspace, room)).read(workspace, room, eventIds);
    },
    async readMany(workspace, rooms) {
      const active = await backend(workspace);
      if (active === "none") notConfigured();
      if (active !== "matrix") return readProviderRooms(builtin, workspace, rooms);
      const local = new Map<string, string[]>(), remote = new Map<string, string[]>();
      for (const [room, ids] of rooms) (isBuiltinRoom(room) ? local : remote).set(room, ids);
      const found = await readProviderRooms(builtin, workspace, local);
      for (const [room, events] of await readProviderRooms(matrix, workspace, remote)) found.set(room, events);
      return found;
    },
    async search(workspace, rooms, term, next) {
      const active = await backend(workspace);
      if (active === "none") notConfigured();
      const builtinRooms = rooms.filter(isBuiltinRoom);
      const matrixRooms = rooms.filter((room) => !isBuiltinRoom(room));
      if (builtinRooms.length && !matrixRooms.length) return builtin.search(workspace, builtinRooms, term, next);
      if (matrixRooms.length && !builtinRooms.length) return matrix.search(workspace, matrixRooms, term, next);
      return active === "matrix"
        ? matrix.search(workspace, matrixRooms, term, next)
        : builtin.search(workspace, builtinRooms, term, next);
    },
    async revoke(workspace, user) {
      const active = await backend(workspace);
      if (active === "matrix") return matrix.revoke(workspace, user);
      return builtin.revoke(workspace, user);
    },
    async sync(workspace, since, timeoutMs, signal) {
      const active = await backend(workspace);
      if (active === "none") notConfigured();
      if (active === "matrix") {
        return matrix.sync(workspace, since && isBuiltinSyncToken(since) ? undefined : since, timeoutMs, signal);
      }
      return builtin.sync(workspace, since && !isBuiltinSyncToken(since) ? undefined : since, timeoutMs, signal);
    },
    async close() {
      await Promise.all([builtin.close(), matrix.close()]);
    },
  };
}
