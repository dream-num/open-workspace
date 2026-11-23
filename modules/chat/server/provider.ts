import type { ConversationKind, ConversationRole, MeetingCard, Mention } from "@open-workspace/chat-contracts";

/*
 * The message provider behind Chat (DESIGN, Layers; COM-08). It carries the workspace's conversations over as rooms,
 * its people as accounts and its rules as membership and power levels, and keeps the messages. The workspace decides;
 * the provider is brought in line (CHAT-002). Matrix with Tuwunel is the provider (decisions 0006 and 0039); a provider
 * on the workspace database could take its place behind this interface.
 */

/** What a message holds, as the workspace sends it and reads it back. */
export interface ProviderMessage {
  /** The workspace's id of the message, carried in the event so that both ways of learning of it agree. */
  id: string;
  text: string;
  mentions: Mention[];
  everyone: boolean;
  files: string[];
  meeting?: MeetingCard;
  /** The provider's event of the thread's root, for a reply. */
  root?: string;
}

/** Something that happened in a room, as the provider tells it. */
export type ProviderEvent = { room: string; eventId: string; at: number; sender?: string } & (
  | { type: "message"; message: ProviderMessage }
  | { type: "edit"; target: string; message: ProviderMessage }
  | { type: "reaction"; target: string; emoji: string }
  | { type: "redaction"; target: string }
);

/** Whether an organization's provider is set up and answers. */
export interface ProviderState { configured: boolean; ready: boolean; reason?: string; server?: string; version?: string }

/** A member as the provider carries them over: their role sets their power, a guest's is a member's. */
export interface ProviderMember { user: string; name: string; role: ConversationRole }

export interface ChatProvider {
  state(workspace: string): Promise<ProviderState>;
  /** Makes the room of a conversation, with its members; answers the room's id. */
  createRoom(workspace: string, conversation: { id: string; kind: ConversationKind; name: string; description?: string }, members: ProviderMember[]): Promise<string>;
  /** Brings the room's members and their power in line with the workspace's: adds, removes and sets roles. */
  setMembers(workspace: string, room: string, members: ProviderMember[]): Promise<void>;
  setRoom(workspace: string, room: string, details: { name?: string; description?: string }): Promise<void>;
  /** Sends a message as its sender. The same `transaction` sends it once, however often it is asked. */
  send(workspace: string, room: string, sender: string, message: ProviderMessage, transaction: string): Promise<{ eventId: string; at: number }>;
  edit(workspace: string, room: string, sender: string, target: string, message: ProviderMessage, transaction: string): Promise<{ eventId: string; at: number }>;
  react(workspace: string, room: string, user: string, target: string, emoji: string, transaction: string): Promise<{ eventId: string; at: number }>;
  /** Finish a pending edit transaction during retention: an existing edit wins, otherwise an empty replacement does. */
  settleEdit(workspace: string, room: string, sender: string, target: string, transaction: string): Promise<string>;
  /** All replacement event ids of a message, including superseded edits whose text the provider still holds. */
  edits(workspace: string, room: string, target: string): Promise<string[]>;
  /** Removes an event for everyone: a message, an edit or a reaction. The workspace decided who may. */
  redact(workspace: string, room: string, target: string, reason?: string): Promise<void>;
  /** The messages of these events, as the room's administrator reads them; one the provider cannot give is left out. */
  read(workspace: string, room: string, eventIds: string[]): Promise<Map<string, ProviderEvent>>;
  /** Events whose text matches, newest first, in these rooms, and where to go on. The workspace decides what of it a person sees. */
  search(workspace: string, rooms: string[], term: string, next?: string): Promise<{ hits: { room: string; eventId: string }[]; next?: string }>;
  /** Ends every session the person has with the provider, at once. */
  revoke(workspace: string, user: string): Promise<void>;
  /** What happened since `since`, waiting up to `timeoutMs` for something, and where to go on from. */
  sync(workspace: string, since: string | undefined, timeoutMs: number, signal?: AbortSignal): Promise<{ events: ProviderEvent[]; next: string }>;
  close(): Promise<void>;
}

/** The provider for an organization that has none: Chat is not set up there (AT-20). */
export class NotConfigured extends Error {}
