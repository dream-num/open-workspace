import type { AgentFace } from "@open-workspace/core/agent-face";
import type { StoredResourceLink } from "@open-workspace/core/resource-links";
import type { AnswerKept, ChatTaskState, ConversationKind, ConversationRole, MeetingCard, Mention, MessageClip, MessageTakeBackMode, OutsideLinkPreview, RemovalKind, SharedRole } from "@open-workspace/chat-contracts";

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
  /** Only Chat marks a new, validated pick as eligible to publish a mention. */
  picked?: true;
  /**
   * The members a person confirmed the message for, when an app or a service account sent it under a confirmation
   * (AGP-031, issue #479). Whoever projects it gives the conversation to anyone added since, with no earlier history,
   * from after this message, and tells nobody outside it: the message reaches those approved and no one added meanwhile.
   */
  audience?: string[];
  /** An app posts through the workspace service account and never holds a Matrix session. */
  app?: { connector: string; name: string; organizationAgent?: true; spaceAgent?: true; spaceFace?: AgentFace; personalFace?: AgentFace; platform?: string; requester: string; task?: string; state?: ChatTaskState; sequence?: number; kept?: AnswerKept };
  everyone: boolean;
  files: string[];
  /** Workspace resource links recognized on this message (URL, ResourceRef, and optional target only; CHAT-130). */
  links?: StoredResourceLink[];
  /**
   * What the server's own post gave the conversation on its files (the owner's answer of 2026-12-04, item 10). Never
   * sent to or read from the provider: set on the server's own send before it is projected, so that no client of the
   * room can claim a grant that was not made.
   */
  shared?: Record<string, SharedRole>;
  meeting?: MeetingCard;
  /** The provider's event of the thread's root, for a reply. */
  root?: string;
  /** The original event explicitly quoted by this reply, independently of the thread root. */
  quote?: string;
  /** A voice message: its recording in the provider's media store, and what a player draws of it (VOI-033). */
  voice?: ProviderVoice;
  /** A video message: its one file is the sender's camera recording (CHAT-166). */
  clip?: MessageClip;
  /** An accepted outside https link preview stored alongside the message (CHAT-131). */
  linkPreview?: OutsideLinkPreview;
}

/** Person ids for membership, notifications and Matrix's user mentions. Other kinds have their own identity space. */
export const mentionedPeople = (mentions: Mention[]) =>
  [...new Set(mentions.filter(({ ref }) => ref.kind === "person").map(({ ref }) => ref.id))];

/** A voice message's recording as the provider carries it. */
export interface ProviderVoice {
  /** The recording, as `putMedia` named it. */
  media: string;
  mediaType: string;
  size: number;
  seconds: number;
  waveform: number[];
  language?: string;
  /** Where the transcript stands when the message is sent: being made, or none to come. Absent for a recording another client sent. */
  transcript?: "pending" | "none";
}

/** Only the workspace decides this. A local echo may reach the projection before the synchronous caller. */
export interface RedactionDecision {
  by: "author" | "manager" | "administrator";
  kind: RemovalKind;
  mode: MessageTakeBackMode;
}

/** Something that happened in a room, as the provider tells it. */
export type ProviderEvent = { room: string; eventId: string; at: number; sender?: string } & (
  | { type: "message"; message: ProviderMessage }
  | { type: "edit"; target: string; message: ProviderMessage }
  /** The transcript of a voice message, written by the workspace: the text the message has from then on. */
  | { type: "transcript"; target: string; message: ProviderMessage; language?: string }
  | { type: "reaction"; target: string; emoji: string }
  | { type: "redaction"; target: string; decision?: RedactionDecision }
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
  send(workspace: string, room: string, sender: string, message: ProviderMessage, transaction: string, authorize?: () => Promise<void>): Promise<Extract<ProviderEvent, { type: "message" }>>;
  edit(workspace: string, room: string, sender: string, target: string, message: ProviderMessage, transaction: string, authorize?: () => Promise<void>): Promise<{ eventId: string; at: number }>;
  react(workspace: string, room: string, user: string, target: string, emoji: string, transaction: string): Promise<{ eventId: string; at: number }>;
  /** Finish a pending edit transaction during retention: an existing edit wins, otherwise an empty replacement does. */
  settleEdit(workspace: string, room: string, sender: string, target: string, transaction: string): Promise<string>;
  /** All replacement event ids of a message, including superseded edits whose text the provider still holds. */
  edits(workspace: string, room: string, target: string): Promise<string[]>;
  /**
   * Keeps a recording in the provider's media store, as its sender, and answers how the provider names it. Voice
   * messages are the only bytes Chat keeps there; every other file is a Drive file (decision 0026).
   */
  putMedia(workspace: string, sender: string, media: { bytes: Uint8Array; mediaType: string; name: string }): Promise<string>;
  /** The bytes `putMedia` kept, as the workspace reads them; undefined once the provider no longer has them. */
  media(workspace: string, media: string): Promise<{ bytes: Uint8Array; mediaType?: string } | undefined>;
  /**
   * Writes a voice message's transcript beside it, as the workspace: an event related to the message whose text
   * search finds. The same `transaction` writes it once.
   */
  transcript(workspace: string, room: string, target: string, transcript: { id: string; text: string; language?: string }, transaction: string): Promise<{ eventId: string; at: number }>;
  /** Removes an event for everyone: a message, an edit or a reaction. The workspace decided who may. */
  redact(workspace: string, room: string, target: string, reason?: string, authorize?: () => Promise<void>, decision?: RedactionDecision): Promise<void>;
  /** The messages of these events, as the room's administrator reads them; one the provider cannot give is left out. */
  read(workspace: string, room: string, eventIds: string[]): Promise<Map<string, ProviderEvent>>;
  /** Return only requested room and event pairs, grouped by room and then event id. */
  readMany?(workspace: string, rooms: ReadonlyMap<string, string[]>): Promise<Map<string, Map<string, ProviderEvent>>>;
  /** Event id to expected room. Providers without a cross-room read keep their room-specific path. */
  readPreviews?(workspace: string, events: ReadonlyMap<string, string>): Promise<Map<string, ProviderEvent> | undefined>;
  /** Events whose text matches, newest first, in these rooms, and where to go on. The workspace decides what of it a person sees. */
  search(workspace: string, rooms: string[], term: string, next?: string): Promise<{ hits: { room: string; eventId: string }[]; next?: string }>;
  /** Ends every session the person has with the provider, at once. */
  revoke(workspace: string, user: string): Promise<void>;
  /** What happened since `since`, waiting up to `timeoutMs` for something, and where to go on from. */
  sync(workspace: string, since: string | undefined, timeoutMs: number, signal?: AbortSignal): Promise<{ events: ProviderEvent[]; next: string; localEcho?: boolean }>;
  close(): Promise<void>;
}

/** A failed room must not hide other search results. Matrix already limits parallel reads within each room. */
export async function readProviderRooms(provider: ChatProvider, workspace: string, rooms: ReadonlyMap<string, string[]>) {
  if (rooms.size > 1 && provider.readMany) {
    const batch = await provider.readMany(workspace, rooms).catch(() => undefined);
    if (batch) return batch;
  }
  const found = new Map<string, Map<string, ProviderEvent>>();
  for (const [room, ids] of rooms) {
    const rows = await provider.read(workspace, room, ids).catch(() => undefined);
    const events = new Map<string, ProviderEvent>();
    for (const id of ids) {
      const event = rows?.get(id);
      if (event?.room === room && event.eventId === id) events.set(id, event);
    }
    found.set(room, events);
  }
  return found;
}

/** The provider for an organization that has none: Chat is not set up there (AT-20). */
export class NotConfigured extends Error {}
