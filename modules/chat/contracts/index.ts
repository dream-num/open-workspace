import type { FileAiDisclosureSummary } from "@open-workspace/core/ai-disclosure";
import type { ResolvedCard, ResolvedCardKind } from "@open-workspace/core/resource-links";
import type { JsonSchema } from "@open-workspace/core/capability";
import { agentFaceSchema, agentOwnerBadgeSchema, type AgentFace, type AgentOwnerBadge } from "@open-workspace/core/agent-face";
import { directoryMemberStates, type DirectoryMemberState } from "@open-workspace/core/people";
import { conversationRoute } from "@open-workspace/core/navigation";
import { organizationGoalAddressed } from "@open-workspace/core/mention";
import type { DelegationEnd } from "@open-workspace/core/agent-delegation";
import type { EventDefinition } from "@open-workspace/core/event";
import type { SpaceAgentDuty, SpaceAgentMode } from "@open-workspace/core/space-agent";
import { CHAT_SPACE_TODOS_USE, type SpaceTodoReminderKind } from "@open-workspace/core/space-todos";
import type { SpaceMeetingView } from "@open-workspace/core/space-meeting";
import { CHAT_SPACE_ASYNC_USE, type ChatPollView, type ChatSurveyView } from "@open-workspace/core/space-async";
import { answerKeptReasons, chatTaskStates, type AnswerKept, type ChatTaskState } from "@open-workspace/core/mention-task";
import { forwardRuleChanged, forwardRuleMessage } from "./forward-rules.ts";
import { snippet, type Mention } from "./text.ts";

/*
 * Chat's contract between its server and its page, and what programs read in its capabilities' schemas (M1;
 * docs/requirements-chat.md). Conversations are resources of the workspace: who belongs and with which role is
 * decided here and carried over to the message provider, never the other way round (CHAT-002). Messages are kept by
 * the provider; the workspace keeps what it needs to decide and to tell: who wrote what where and when, mentions,
 * files, threads, read positions and notifications, never the text (CHAT-127).
 */

export { hasLinks, type Mention } from "./text.ts";
export * from "./forward.ts";
export * from "./flow-message.ts";
export * from "./forward-rules.ts";

/** A page of shared rooms, without message previews or membership lists. */
export interface CommonConversations {
  items: { id: string; name: string; avatarUrl?: string; avatarPeople?: Pick<ChatPerson, "id" | "name" | "picture">[] }[];
  next?: { lastActivityAt: number; id: string };
}

/**
 * Direct messages are two people; a group conversation a few, without a name; a space is named, with managers and
 * settings. A person's conversation with themselves (`self`, BRG-012) has them alone: nobody else reads or joins it,
 * and it is made the first time it is used (chat.conversation.self). An `ephemeral` conversation (CHAT-158) is a
 * distinct one-to-one plain-text session alongside the same pair's ordinary direct message.
 */
export const conversationKinds = ["direct", "group", "space", "self", "ephemeral"] as const;
export type ConversationKind = (typeof conversationKinds)[number];
export type ConversationRole = "member" | "manager";
/**
 * What notifies a person in a conversation (CHAT-032): `all`, every message and reply; `default`, mentions, followed
 * threads and, in direct and group conversations, every message; `none`, nothing, a mention still marked.
 */
export const notifyLevels = ["all", "default", "none"] as const;
export type NotifyLevel = (typeof notifyLevels)[number];

/** How much of what was written before someone was added they may read (CHAT-004). */
export const historyModes = ["none", "last", "all"] as const;
export type HistoryMode = (typeof historyModes)[number];
export interface HistoryGrant { mode: HistoryMode; count?: number }

/** The resource types Chat registers with the authorization service. */
export const CONVERSATION = "chat.conversation";
/** A message as a source of the content index, found by its id (KG1); what may read it is its conversation's matter. */
export const MESSAGE = "chat.message";
export const MESSAGE_CREATED = "chat.message.created";
/** A person's own part of Chat: their read positions, notifications and preferences, which only they read (CHAT-081). */
export const INBOX = "chat.inbox";
/** The subject kind of a grant to a conversation, so that access follows its membership (decision 0026). */
export const CONVERSATION_SUBJECT = "chat.conversation";

/** A person as Chat shows them. A guest of the organization is `external`, labeled so wherever their name appears (CHAT-063). */
export interface ChatPerson { id: string; name: string; email?: string; picture?: string; external?: boolean; state?: DirectoryMemberState }

const personProperties = {
  id: { type: "string" }, name: { type: "string" }, email: { type: "string" }, picture: { type: "string" },
  external: { type: "boolean", description: "A guest of the organization." },
  state: { type: "string", enum: [...directoryMemberStates], description: "Lifecycle standing of the person in this organization." },
};
export const chatPersonSchema: JsonSchema = { type: "object", required: ["id", "name"], properties: personProperties };

/** An app's sender id is its connector id. A person keeps their directory profile. */
export type ChatAuthor = (ChatPerson & { kind: "person" }) | { kind: "app"; id: string; name: string; spaceAgent?: true; organizationAgent?: true; personalAgent?: true; /** Whose agent a personal agent is, by name (WSA-031). */ of?: string; /** Who an agent belongs to, carried for composite agent avatars (AGV1). */ owner?: AgentOwnerBadge; face?: AgentFace; platform?: string };
export const chatAuthorSchema: JsonSchema = {
  oneOf: [
    { type: "object", required: ["kind", "id", "name"], properties: { ...personProperties, kind: { const: "person" } } },
    { type: "object", required: ["kind", "id", "name"], additionalProperties: false,
      properties: { kind: { const: "app" }, spaceAgent: { const: true }, organizationAgent: { const: true }, personalAgent: { const: true }, of: { type: "string", description: "Whose agent a personal agent is, by name." }, owner: agentOwnerBadgeSchema, face: agentFaceSchema, platform: { type: "string", minLength: 1 }, id: { type: "string", description: "The connector id." }, name: { type: "string" } } },
  ],
};

/** What the caller may see about a connector offered in this conversation's picker. */
export interface ChatConnector { id: string; name: string; kind: "agent" | "mcp"; description: string }
export const chatConnectorSchema: JsonSchema = {
  type: "object", required: ["id", "name", "kind", "description"], additionalProperties: false,
  properties: { id: { type: "string" }, name: { type: "string" }, kind: { enum: ["agent", "mcp"] },
    description: { type: "string", description: "One line approved for the picker." } },
};

export { answerKeptReasons, chatTaskStates, type AnswerKept, type ChatTaskState };

/** The task id opens its view. Only the requester may cancel, while the task can still be cancelled. */
export interface ThreadTask {
  task: string; state: ChatTaskState; requester: string; canCancel: boolean;
  /** Why the answer is in the task's page rather than in the thread (CHAT-103). */
  kept?: AnswerKept;
}
export const threadTaskSchema: JsonSchema = {
  type: "object", required: ["task", "state", "requester", "canCancel"], additionalProperties: false,
  properties: { task: { type: "string" }, state: { enum: [...chatTaskStates] }, requester: { type: "string" },
    canCancel: { type: "boolean", description: "Whether this reader can cancel the task now." },
    kept: { enum: [...answerKeptReasons], description: "Why the answer is in the task's page and not in the thread: audience, someone here is outside the people the app may reply to; files, someone here cannot open what it was made from." } },
};

/** A Drive file in a message, as Drive resolves it for the reader (CHAT-040). A restricted card says nothing of the file. */
export interface FileCard {
  id: string;
  state: "ok" | "restricted" | "trashed" | "deleted";
  name?: string;
  kind?: string;
  mediaType?: string;
  size?: number;
  /** Whether the reader may share it, and so grant it to the conversation. */
  canShare?: boolean;
  /** Its posting gave the conversation's members this access: "can view" or "can edit" (CHAT-041; the owner's answer of 2026-12-04, item 10). */
  shared?: SharedRole;
  /** Present when the attached file carries C2PA/GB 45438 AI provenance or was generated by AI (BP65 W.4). */
  aiDisclosure?: FileAiDisclosureSummary;
  /** Optional thumbnail data URL generated at upload time, exposed only to authorized readers of non-protected files (CHAT-042, CHAT-152). */
  preview?: string;
  /** Per-reader resolved resource card from RESOURCE_LINKS when bound (LK3; CHAT-134 to CHAT-136). */
  card?: ResolvedCard;
}

/** What posting a file gives the conversation's members on it, through Drive. */
export const sharedRoles = ["viewer", "editor"] as const;
export type SharedRole = (typeof sharedRoles)[number];

/** A meeting in a message (CHAT-073, AGH-252): it starts or joins a meeting where Meet provides one. */
export interface MeetingCard { title?: string; link?: string; code?: string; start?: string; end?: string; agenda?: string }

/** Authenticated route prefix serving custom conversation cover avatars from workspace blob storage. */
export const CHAT_CONVERSATION_AVATARS = "/workspace-api/chat/avatars";
/** Stored cover avatar key format: SHA-256 hex plus raster extension (never SVG). */
export const CHAT_CONVERSATION_AVATAR_KEY = /^[a-f0-9]{64}\.(png|jpg|webp)$/;
/** Maximum uploaded conversation cover size (bytes): 2 MB. */
export const CHAT_CONVERSATION_AVATAR_MAX_BYTES = 2 * 1024 * 1024;
/** Maximum number of members shown in a default group/space collage avatar. */
export const CHAT_COLLAGE_MAX_MEMBERS = 9;

/** Returns the authenticated workspace URL for a conversation's custom cover avatar. */
export function chatConversationAvatarUrl(conversation: string, avatarKey: string): string {
  return `${CHAT_CONVERSATION_AVATARS}/${encodeURIComponent(conversation)}/${avatarKey}`;
}

/**
 * Balanced WeChat-style row distribution for 1..9 member avatars inside a square tile:
 * 1→[1], 2→[2], 3→[1,2], 4→[2,2], 5→[2,3], 6→[3,3], 7→[1,3,3], 8→[2,3,3], 9→[3,3,3].
 */
export function collageRowPattern(count: number): readonly number[] {
  const patterns: Record<number, readonly number[]> = {
    1: [1],
    2: [2],
    3: [1, 2],
    4: [2, 2],
    5: [2, 3],
    6: [3, 3],
    7: [1, 3, 3],
    8: [2, 3, 3],
    9: [3, 3, 3],
  };
  return patterns[Math.max(1, Math.min(CHAT_COLLAGE_MAX_MEMBERS, Math.floor(count)))] ?? [1];
}

/**
 * Maximum member tiles drawn in a group/space collage at a given pixel diameter:
 * compact 24px drawer rows converge to 2×2 (4 tiles) so each member stays legible;
 * 32px headers, 40px Home rows, and larger previews show up to 3×3 (9 tiles).
 */
export function collageMaxForSize(size: number): number {
  return size < 32 ? 4 : CHAT_COLLAGE_MAX_MEMBERS;
}

/** Authenticated route prefix serving re-encoded outside link preview images from workspace blob storage (CHAT-131). */
export const CHAT_LINK_PREVIEW_IMAGES = "/workspace-api/chat/link-previews";
/** Public image key format stored in `chat-link-previews`: SHA-256 hex plus raster extension (never SVG). */
export const CHAT_LINK_PREVIEW_IMAGE_KEY = /^[a-f0-9]{64}\.(png|jpg|webp|gif)$/;

/** Returns the authenticated workspace URL for a stored outside link preview image key. */
export function chatLinkPreviewImageUrl(imageKey: string): string {
  return `${CHAT_LINK_PREVIEW_IMAGES}/${imageKey}`;
}

/** An outside `https` link preview accepted by the sender and stored on a message (CHAT-131 to CHAT-133). */
export interface OutsideLinkPreview {
  url: string;
  title: string;
  description?: string;
  siteName?: string;
  /** Workspace-hosted favicon path when a raster favicon was cached; never fetched directly from the outside origin by readers. */
  faviconUrl?: string;
  /** Key of the sanitized raster image kept in `BLOB_STORAGE` area `chat-link-previews`. */
  imageKey?: string;
}

export const outsideLinkPreviewSchema: JsonSchema = {
  type: "object",
  required: ["url", "title"],
  additionalProperties: false,
  properties: {
    url: { type: "string", minLength: 10, maxLength: 2048, description: "The outside https URL that was previewed." },
    title: { type: "string", minLength: 1, maxLength: 300, description: "Page title from Open Graph, Twitter card, or HTML <title>." },
    description: { type: "string", maxLength: 600, description: "Optional short description from page metadata." },
    siteName: { type: "string", maxLength: 120, description: "Site name or host of the outside page." },
    faviconUrl: { type: "string", maxLength: 256, description: "Workspace-hosted path to the cached raster favicon, if available." },
    imageKey: { type: "string", pattern: CHAT_LINK_PREVIEW_IMAGE_KEY.source, description: "Blob key of the workspace-hosted preview image." },
  },
};

const OUTSIDE_URL_IN_TEXT = /https:\/\/[^\s<>"'`\]]+/gi;
const OUTSIDE_MARKDOWN_LINK = /\[[^\]]*\]\((https:\/\/[^\s)]+)\)/gi;

function trimUrlTrailingPunctuation(raw: string): string {
  let out = raw;
  while (out.length > 0 && /[.,;:!?)]$/.test(out)) {
    if (out.endsWith(")") && (out.match(/\(/g)?.length ?? 0) >= (out.match(/\)/g)?.length ?? 0)) break;
    out = out.slice(0, -1);
  }
  return out;
}

/**
 * Extracts the first outside `https://` URL from message text (plain URL or markdown `[label](url)`),
 * skipping URLs on `publicOrigin` (workspace links) and malformed or credential-bearing URLs.
 */
export function extractFirstOutsideUrl(text: string, publicOrigin?: string): string | undefined {
  if (!text) return undefined;
  let workspaceOrigin: string | undefined;
  if (publicOrigin) {
    try {
      workspaceOrigin = new URL(publicOrigin).origin;
    } catch {
      workspaceOrigin = undefined;
    }
  }
  const candidates: { index: number; url: string }[] = [];
  for (const match of text.matchAll(OUTSIDE_MARKDOWN_LINK)) {
    if (match[1]) candidates.push({ index: match.index ?? 0, url: match[1] });
  }
  for (const match of text.matchAll(OUTSIDE_URL_IN_TEXT)) {
    const cleaned = trimUrlTrailingPunctuation(match[0]);
    if (cleaned) candidates.push({ index: match.index ?? 0, url: cleaned });
  }
  candidates.sort((a, b) => a.index - b.index);
  for (const candidate of candidates) {
    if (candidate.url.length > 2048 || /[\u0000-\u001f\u007f]/.test(candidate.url)) continue;
    try {
      const parsed = new URL(candidate.url);
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) continue;
      if (workspaceOrigin && parsed.origin === workspaceOrigin) continue;
      return parsed.href;
    } catch {
      continue;
    }
  }
  return undefined;
}

export const CHAT_EMOJI_PATH = "/workspace-api/chat/emoji";
export const CHAT_EMOJI_BYTES = 256 * 1024;
export const CHAT_EMOJI_NAME = /^[a-z0-9][a-z0-9_]{1,31}$/;
// The first row of each category also makes up the featured page. Use the
// corresponding Unicode entry for localized names and search synonyms.
export const emojiPacks = {
  "anim": {
    faces: {
      joy: "😂", smile: "😊", giggle: "🤭", sunglasses: "😎", wink: "😉",
      grin: "😁", tonguewink: "😜", smilehappy: "😄", angel: "😇", derpyhappy: "🤪",
      owo: "😮", aww: "🥺", uwu: "🥰", nwn: "☺️", derpy: "🙃",
      surpriseblush: "😳", hearteyes: "😍", whistle: "😗", squish: "🫠", drool: "🤤",
    },
    gestures: {
      wave: "👋", nod: "🙂‍↕️", headshake: "🙂‍↔️", salute: "🫡", pats: "🫳",
      shrug: "🤷", peek: "🫣", thinking: "🤔", raisehand: "🙋", attention: "👀",
      kiss: "😘", smooch: "😚", couple: "💑", sadpats: "🫂", thinkingeyes: "🧐",
      nomcookie: "🍪", popcorn: "🍿", nom: "😋", lurk: "🫥", stare: "👁️",
    },
    moods: {
      cry: "😭", sadrain: "😢", panic: "😱", nervous: "😰", rage: "😡",
      melt: "🫠", sleepy: "😪", woah: "😲", unamused: "😒", rollingeyes: "🙄",
      sigh: "😮‍💨", sweating: "😓", dizzy: "😵", flushed: "😳", grimace: "😬",
      scream: "😨", sleeping: "😴", goodnight: "🌙", weary: "😩", painrain: "🌧️",
    },
    party: {
      cheer: "🙌", jam: "🎧", bounce: "🥳", party: "🎉", hype: "🤩",
      guitar: "🎸", saxophone: "🎷", drum: "🥁", microphone: "🎤", keyboard: "🎹",
      dancer: "💃", maracas: "🪇", note: "🎵", whee: "😆", hop: "🐇",
      blastoff: "🚀", wobroll: "🤸", enjoyrain: "🌈", caramelldansen: "🕺", gift: "🎁",
    },
  },
  "3d": {
    faces: {
      face_with_tears_of_joy: "😂", rolling_on_the_floor_laughing: "🤣", grinning_face: "😀", smiling_face_with_hearts: "🥰", smiling_face_with_sunglasses: "😎",
      beaming_face_with_smiling_eyes: "😁", winking_face: "😉", zany_face: "🤪", upside_down_face: "🙃", face_savoring_food: "😋",
      grinning_face_with_sweat: "😅", hugging_face: "🤗", smiling_face_with_halo: "😇", nerd_face: "🤓", smirking_face: "😏",
      face_with_tongue: "😛", winking_face_with_tongue: "😜", face_blowing_a_kiss: "😘", smiling_face_with_heart_eyes: "😍", cowboy_hat_face: "🤠",
    },
    gestures: {
      thumbs_up: "👍", thumbs_down: "👎", waving_hand: "👋", clapping_hands: "👏", folded_hands: "🙏",
      heart_hands: "🫶", handshake: "🤝", victory_hand: "✌️", ok_hand: "👌", flexed_biceps: "💪",
      crossed_fingers: "🤞", call_me_hand: "🤙", raising_hands: "🙌", raised_fist: "✊", oncoming_fist: "👊",
      person_facepalming: "🤦", person_raising_hand: "🙋", eyes: "👀", shushing_face: "🤫", thinking_face: "🤔",
    },
    moods: {
      melting_face: "🫠", loudly_crying_face: "😭", angry_face: "😠", pleading_face: "🥺", astonished_face: "😲",
      face_with_rolling_eyes: "🙄", yawning_face: "🥱", face_with_monocle: "🧐", face_with_spiral_eyes: "😵‍💫", cold_face: "🥶",
      anxious_face_with_sweat: "😰", face_screaming_in_fear: "😱", unamused_face: "😒", grimacing_face: "😬", face_holding_back_tears: "🥹",
      flushed_face: "😳", sleepy_face: "😪", face_with_medical_mask: "😷", drooling_face: "🤤", pouting_face: "😡",
    },
    party: {
      fire: "🔥", party_popper: "🎉", rocket: "🚀", star: "⭐", beating_heart: "💓",
      birthday_cake: "🎂", clinking_glasses: "🥂", partying_face: "🥳", star_struck: "🤩", rainbow: "🌈",
      heart_on_fire: "❤️‍🔥", musical_notes: "🎶", man_dancing: "🕺", woman_dancing: "💃", glowing_star: "🌟",
      heart_with_arrow: "💘", revolving_hearts: "💞", heart_with_ribbon: "💝", sparkling_heart: "💖", shooting_star: "🌠",
    },
  },
};
export type ImagePack = keyof typeof emojiPacks;
export type ImageCategory = keyof typeof emojiPacks[ImagePack];

export const imageEmojiPattern = /:(3d|anim|fluent|blob|org)_([a-z0-9][a-z0-9_]{1,31}):/g;
const imageEmojiToken = new RegExp(`^${imageEmojiPattern.source}$`);
export function imageEmojiUrl(value: string) {
  const match = imageEmojiToken.exec(value);
  if (!match) return;
  const [, pack, name] = match;
  if (pack === "org") return `${CHAT_EMOJI_PATH}/${name}`;
  // Earlier messages used the source collection as their prefix.
  const threeD = pack === "3d" || pack === "fluent";
  const groups = emojiPacks[threeD ? "3d" : "anim"];
  if (Object.values(groups).some(group => Object.hasOwn(group, name))) {
    return `/emoji/${threeD ? "fluent" : "blob"}/${name}.webp`;
  }
}
export interface ChatEmoji {
  id: string;
  name: string;
  status: "pending" | "approved";
}
export interface ChatEmojiList {
  items: ChatEmoji[];
  canUpload: boolean;
  requiresReview: boolean;
}

export interface Reaction { emoji: string; count: number; mine: boolean; people: string[] }

// ---------------------------------------------------------------------------------------------------------------
// Voice (V3; docs/design/voice-input.md, section 8). Two uses of the models module, declared by Chat's server so that
// an administrator chooses their models and may turn either off: the composer's microphone, whose words are sent as
// an ordinary text message (VOI-030), and the transcripts of voice messages, made in the background (VOI-033).

/** The use of the composer's voice input: speech becomes the text of a message. */
export const CHAT_VOICE_USE = "chat.voice";
/** The use that turns a voice message's recording into its transcript, in the background. */
export const CHAT_VOICE_MESSAGE_USE = "chat.voiceMessage";

/**
 * Where a voice message's transcript stands: `pending` while it is made; `ready` once the message's text is the
 * transcript; `none` when there is none to make (no speech model, transcripts turned off, nothing was said, a
 * recording the model cannot read); `failed` when making it failed.
 */
export const transcriptStates = ["pending", "ready", "none", "failed"] as const;
export type TranscriptState = (typeof transcriptStates)[number];

/** The containers a recording may be sent in. The page records WAV, which every browser plays and every speech model reads. */
export const voiceMediaTypes = ["audio/wav", "audio/ogg", "audio/webm", "audio/mp4", "audio/mpeg"] as const;
/** How many values a waveform has at most, each from 0 to `WAVEFORM_MAX`, as Matrix draws one (MSC3246). */
export const WAVEFORM_BARS = 64;
export const WAVEFORM_MAX = 1024;
/**
 * The longest voice message where the organization says nothing: Google Chat's 10 minutes (VOI-008). The models
 * module's `models.voice.messageMaxSeconds` is the setting.
 */
export const VOICE_MESSAGE_SECONDS = 600;
/**
 * The longest screen recording the composer makes unless the organization says otherwise (CHAT-169): Google Chat's
 * three minutes for a recorded message. Administrators may raise it to the 30 minutes of Google Vids' recorder.
 */
export const SCREEN_RECORDING_SECONDS = 180;
export const SCREEN_RECORDING_SECONDS_LIMIT = 1800;
/** Google Chat's longest video message, three minutes: the default and the most `chat.videoMessage.maxSeconds` allows (CHAT-166). */
export const VIDEO_MESSAGE_SECONDS = 180;
/** What a conversation's composer may capture (CHAT-169), and whether it records video messages (CHAT-166). */
export interface ConversationCapture {
  screenshots: boolean; screenRecording: boolean; screenRecordingSeconds: number;
  /** Video messages are offered here, up to `videoMessageSeconds`. Absent from a server older than VM1. */
  videoMessage?: boolean; videoMessageSeconds?: number;
}
/**
 * A video message (CHAT-166): a message whose one file is a recording of the sender's camera, shown as a video message
 * and played inline. The file is an ordinary Drive file; `clip` says what it is.
 */
export interface MessageClip { kind: "video"; seconds: number; width: number; height: number }
/** The most bytes a second of a recording may take: what 16 kHz 16-bit mono PCM takes, above any speech codec. */
export const VOICE_BYTES_PER_SECOND = 32_000;

/**
 * A voice message's recording, as a message carries it (VOI-033). The bytes are read with `chat.voice.get`; the
 * transcript, once `ready`, is the message's `text`, which search finds and programs read like any message's.
 */
export interface VoiceClip {
  /** How long the recording is, in seconds. */
  seconds: number;
  mediaType: string;
  /** Its size in bytes. */
  size: number;
  /** Loudness over time, for the bars of the player: up to `WAVEFORM_BARS` values from 0 to `WAVEFORM_MAX`. */
  waveform: number[];
  transcript: TranscriptState;
  /** The language spoken, as a tag, where the sender's client said it. */
  language?: string;
}

/** A thread as its root shows it to one reader (CHAT-021, CHAT-022). */
export interface ThreadFilters {
  resolution?: "open" | "resolved";
  followedOnly?: boolean;
  unreadOnly?: boolean;
}

export interface ThreadListInput extends ThreadFilters {
  conversation?: string;
  filter?: "all" | "following" | "mentions" | "awaitingReply";
  limit?: number;
  /** Exclusive last reply position for a room's chronological pages. */
  before?: number;
  /** A short, unpaged preview that puts followed topics first. */
  followedFirst?: boolean;
  /** Include the latest visible reply preview for each room thread on this page. */
  includeLatestReply?: boolean;
}

export interface ThreadState {
  latestReply?: MessageQuote;
  lastPosition?: number;
  replies: number;
  /** Replies this reader has not read. */
  unread: number;
  /** Unread replies that mention this reader. */
  mentions: number;
  repliers: ChatPerson[];
  lastAt?: number;
  following: boolean;
  /** Taken as done, by whoever started it or a manager (AGH-242). */
  resolved?: { at: number; by: string };
}

/** Something that happened to the conversation, shown in its timeline: "Mei was added and can see the last 50 messages". */
export type Notice =
  | { kind: "created"; by: string }
  | { kind: "added"; by: string; people: string[]; history: HistoryGrant }
  | { kind: "removed"; by: string; people: string[] }
  | { kind: "left"; people: string[] }
  | { kind: "renamed"; by: string; name: string }
  | { kind: "space"; by: string; name: string }
  | { kind: "guests_off"; by: string }
  | { kind: "history"; by: string; enabled: boolean }
  | { kind: "ephemeral_timer"; by: string; readSeconds: number; unreadSeconds: number }
  | { kind: "ephemeral_ended"; by: string }
  | { kind: "avatar"; by: string; action: "set" | "clear" }
  | AgentNotice
  | CallNotice;

/**
 * What happened to the space's agent, told to everyone in the space (AGH-203, AGH-005): it was appointed, managed
 * mode was turned on (`managed`) or off (`mentioned`), or its appointment ended, with why. `by` is who did it, absent
 * where the workspace ended the appointment by itself; `people` are the ids the page draws names for: who did it and
 * whose agent it is.
 */
export interface AgentNotice {
  kind: "agent";
  change: "appointed" | "managed" | "mentioned" | "stopped";
  by?: string;
  people: string[];
  agent: { kind: "personal" | "organization" | "space"; id: string; name: string; of?: string };
  /** Why the appointment ended, for `stopped`. */
  reason?: DelegationEnd;
}

/**
 * A call started from the conversation, as its card (RTC-014): a projection of the call's state, kept with the
 * message. Without `startedAt` nobody has answered yet; with `endedAt` it is over, and `reason` says how.
 */
export interface CallNotice {
  kind: "call";
  by: string;
  /** The call, as rtc.call.get reads it. */
  call: string;
  mode: "direct" | "group" | "huddle";
  startedAt?: number;
  endedAt?: number;
  reason?: CallEnd;
}
export const callEnds = ["ended", "missed", "declined", "cancelled", "empty", "failed", "left"] as const;
export type CallEnd = (typeof callEnds)[number];
/** What a card says to its reader: ringing for the caller is "calling", for the others "incoming"; after that the call runs or is over. */
export type CallCardState = "calling" | "incoming" | "active" | "ended" | "missed" | "noAnswer" | "declined" | "cancelled";
export function callCardState(notice: CallNotice, reader: string): CallCardState {
  const own = notice.by === reader;
  if (notice.endedAt === undefined) return notice.startedAt !== undefined ? "active" : own ? "calling" : "incoming";
  if (notice.startedAt !== undefined) return "ended";
  if (notice.reason === "declined") return "declined";
  if (notice.reason === "cancelled" || notice.reason === "left") return own ? "cancelled" : "missed";
  return own ? "noAnswer" : "missed";
}

export interface ForwardedMessage { platform?: string; conversationName: string; authorName: string; sentAt: number; source?: ChatLink }
/** A single quoted source as this reader may see it now. An unavailable source discloses no identifiers or text. */
export type MessageQuote = { state: "unavailable" } | {
  state: "available"; message: string; thread?: string; expiresAt?: number; sender: ChatAuthor; text: string; kind: "text" | "file" | "voice" | "meeting";
};

export function quoteOf(source: Pick<ChatMessage, "id" | "thread" | "sender" | "text" | "removed" | "unavailable" | "pendingCards"> & { voice?: unknown; meeting?: unknown; files: readonly unknown[] }): MessageQuote {
  if (source.removed || source.unavailable) return { state: "unavailable" };
  return { state: "available", message: source.id, ...(source.thread && { thread: source.thread }), sender: source.sender,
    text: snippet(source.text), kind: source.voice ? "voice" : source.files.length || source.pendingCards?.files ? "file" : source.meeting ? "meeting" : "text" };
}

/** Live interactive approval card posted into Chat: approvers decide directly from the card (BP55 Step 2; B.2). */
export interface ChatApprovalCard {
  requestId: string;
  stepId: string;
  title: string;
  requesterName: string;
  summary: string;
  status: "pending" | "approved" | "declined" | "returned" | "withdrawn" | "expired";
  canDecide: boolean;
  link: string;
  dueAt?: number;
  decidedByName?: string;
}

export const DEFAULT_NOTIFICATION_PAUSE_MINUTES = [30, 60, 120, 240, 480, 1440] as const;

/** Google Chat's default three quick-reaction emoji used until a person fills their recent-3 list (CHAT-139). */
export const DEFAULT_QUICK_REACTIONS = ["👍", "😂", "❤️"] as const;

/** Keep recency order and fill every empty quick slot with a distinct default. */
export function normalizeQuickReactions(raw: readonly unknown[] = []): string[] {
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const value = item.trim();
    if (!value || out.includes(value)) continue;
    if ((value.startsWith(":") || [...value].length > 8) && !imageEmojiUrl(value)) continue;
    out.push(value);
    if (out.length === 3) return out;
  }
  for (const fallback of DEFAULT_QUICK_REACTIONS) {
    if (!out.includes(fallback)) out.push(fallback);
    if (out.length === 3) break;
  }
  return out;
}

/** Limits for personal custom sidebar sections in Chat. */
export const CHAT_SECTION_MAX_NAME = 60;
export const CHAT_SECTION_MAX_COUNT = 50;

/** A person's custom sidebar section grouping any mix of direct messages and spaces (Google Chat / Slack model). */
export interface ChatSectionView {
  id: string;
  name: string;
  position: number;
  collapsed: boolean;
  /** Active conversation ids currently assigned to this section for the caller. */
  conversations: string[];
  createdAt: number;
  changedAt: number;
}

export interface ChatMessage {
  /** Whether this mention follows the reader’s position in its own timeline. */
  unreadMention?: boolean;
  /** Returned for an assistant read when the message concerns the reader. */
  assistantRelation?: { kind: "direct" | "mention" | "thread"; answered: boolean };
  quote?: MessageQuote;
  /** The source link is returned only while this reader can still open the original message. */
  forwarded?: ForwardedMessage;
  id: string;
  conversation: string;
  /** The root of the thread this message replies in; absent for the main timeline. */
  thread?: string;
  /** The order of messages in the organization: later is larger. */
  position: number;
  sender: ChatAuthor;
  /** The server's time it was written (G7). */
  sentAt: number;
  text: string;
  mentions: Mention[];
  /** Present on the thread's state message for a task (CHAT-102). */
  task?: ThreadTask;
  everyone: boolean;
  files: FileCard[];
  /** Counts only, when the timeline reader requested deferred attachments. */
  pendingCards?: { files: number; links: number };
  /** Per-reader resolved cards for workspace links recognized in this message (LK3; CHAT-130, CHAT-134). */
  links?: ResolvedCard[];
  meeting?: MeetingCard;
  /** Outside `https` link preview accepted by the sender and served from workspace storage (CHAT-131). */
  linkPreview?: OutsideLinkPreview;
  edited?: number;
  removed?: {
    at: number;
    by: "author" | "manager" | "administrator" | "retention" | "expiry";
    /** Present as `"recall"` when the author recalled the message under recall mode (CHAT-113, CHAT-114). */
    kind?: RemovalKind;
    /** Policy mode in effect when the removal happened, so later mode changes never rewrite earlier notices (CHAT-112). */
    mode?: MessageTakeBackMode;
  };
  /** Effective expiry timestamp (epoch ms) when the message has a history-off or ephemeral deadline (CHAT-157, CHAT-159). */
  expiresAt?: number;
  /** For ephemeral messages, the server timestamp when first confirmed display by the recipient started the read countdown (CHAT-159). */
  readTriggeredAt?: number;
  /** Per-message ephemeral countdown metadata shown to participants in an ephemeral conversation (CHAT-158, CHAT-159). */
  ephemeral?: {
    readSeconds: number;
    unreadSeconds: number;
    unreadExpiresAt: number;
    readTriggeredAt?: number;
    expiresAt: number;
  };
  reactions: Reaction[];
  /** A voice message: its recording. Its `text` is the transcript once that is ready, and empty until then. */
  voice?: VoiceClip;
  /** A video message: its one file is the sender's recording (CHAT-166). */
  clip?: MessageClip;
  /** For a message of the main timeline: its thread. */
  replies?: ThreadState;
  /** The matching reply when search groups messages by thread. */
  threadMatch?: { id: string; text: string; sender?: string };
  notice?: Notice;
  /** The provider could not give its text just now. */
  unavailable?: boolean;
  /** For a message the space's agent posted: whether it is disputed and what this reader said of it (AGH-215). */
  agentAnswer?: AgentAnswerState;
  /** For a reminder message the space's agent posted for a space to-do: live state and owner-only completion (AGH-234). */
  todoReminder?: TodoReminderCard;
  /** For a meeting poll posted by the space's agent: the proposal, its candidate slots, votes, and confirmed event (AGH-250, AGH-251). */
  meetingProposal?: SpaceMeetingView;
  /** For a poll message in Chat: live tallies, voting controls, and closing state (CA7; AGH-260). */
  poll?: ChatPollView;
  /** For a short survey message in Chat: private submission entry, response count, and compiled results (CA7; AGH-261). */
  survey?: ChatSurveyView;
  /** For an interactive approval notification card in Chat: live state and Approve/Decline controls (BP55; B.2). */
  approvalCard?: ChatApprovalCard;
  /** True when authored by a secretary/agent or AI assistant (BP65 W.1). */
  aiGenerated?: boolean;
  /** True when privately starred by the current caller (CHAT-142). */
  starred?: boolean;
}

/** One privately starred message returned by `chat.starred.list`, newest first (CHAT-142). */
export interface StarredMessageView {
  conversation: string;
  conversationName: string;
  message: ChatMessage;
  starredAt: number;
}

/**
 * A permission in a conversation, with the reason when it is not given (CAT-31): in English, and as `why`, a stable
 * name the page translates (`chat.why.<why>`).
 */
export type Permission = { allowed: true } | { allowed: false; reason: string; why: string };
export const allowed: Permission = { allowed: true };
export const refused = (why: string, reason: string): Permission => ({ allowed: false, reason, why });

/** What the caller may do in a conversation, each with its reason: the page disables what is refused and says why. */
export interface ConversationPermissions {
  post: Permission;
  addMembers: Permission;
  addGuests: Permission;
  removeMembers: Permission;
  rename: Permission;
  changeSettings: Permission;
  mentionEveryone: Permission;
  enableApps: Permission;
  startTask: Permission;
  deleteSpace: Permission;
  manageRoles: Permission;
  leave: Permission;
  /** Starting a call from the conversation, where calls are installed (RTC-007, RTC-008). */
  call: Permission;
  /** Sending a voice message, which the organization may turn off apart from voice input (VOI-033). */
  voiceMessage: Permission;
  /**
   * Appointing an agent to the space, changing its settings or its mode (AGH-200): a manager's, in a space that is
   * not encrypted. A group conversation has none (`notSpace`), and the page offers nothing there.
   */
  appointAgent: Permission;
  /** Sharing or uploading files in this conversation, under `chat.fileSharing` and `chat.externalFileSharing` (CHT-BP-009). */
  shareFiles: Permission;
  /** Toggling per-conversation history on or off, under `chat.historyDefaultLocked`, `chat.historyToggleAllowedBy` and conversation role (CHT-BP-002, CHAT-157). */
  toggleHistory: Permission;
  /** Ending an ephemeral conversation for both participants (CHAT-160). */
  endEphemeral?: Permission;
  /** Uploading or clearing a custom cover avatar on a group conversation or space. */
  changeAvatar?: Permission;
}

/**
 * The duties of a space's agent that do something today (AGH-201): each is built by its own package, and the page
 * shows the others disabled with the reason, never as if they worked. CA2 adds answering, CA3 welcoming and
 * housekeeping, CA4 todos, CA5 summaries, CA6 meetings.
 */
export const spaceAgentDutiesBuilt: readonly SpaceAgentDuty[] = ["answering", "welcoming", "housekeeping", "todos", "summaries", "meetings", "polls", "standups"];

export { CHAT_SPACE_TODOS_USE, CHAT_SPACE_ASYNC_USE };
export const TODO_REMINDER_EVENT = "chat.todos.reminded";
export const TODO_REMINDER_MESSAGE_PREFIX = "agent-todo-rem-";

/** Live card attached to a space agent's reminder message for a space to-do (CA4; AGH-232, AGH-234). */
export interface TodoReminderCard {
  todo: string;
  title: string;
  owner: { id: string; name?: string };
  kind: SpaceTodoReminderKind;
  state: "open" | "done";
  due?: string;
  /** Only the to-do's owner may mark it done (AGH-234). */
  canComplete: boolean;
}

/** The board posts one picked person and one task reference. The task title stays with Todos. */
export function isTaskMention(message: Pick<ChatMessage, "text" | "mentions">, links?: { ref: { type: string } }[]) {
  const [mention] = message.mentions;
  return links?.length === 1 && links[0].ref.type === "todos.item" && message.mentions.length === 1
    && mention.ref.kind === "person" && mention.start === 0 && mention.length === message.text.length;
}

/** One to-do on a space's shared task board (AGH-231). */
export interface SpaceTodoBoardItem {
  assignedTo?: { id: string; name?: string };
  parent?: string;
  id: string;
  list: string;
  owner: { id: string; name?: string };
  title: string;
  notes?: string;
  state: "pending" | "open" | "done" | "dismissed";
  due?: { date: string; time?: string; timeZone?: string; at?: string };
  overdue: boolean;
  source?: { type: string; id?: string; anchor?: { kind: string; id: string; at?: number; thread?: string }; available: boolean };
  version: number;
  access: "manage" | "edit" | "read";
}

/** A space's shared task board as `chat.todos.board` answers it (AGH-230, AGH-231, AGH-232). */
export interface SpaceTodoBoardView {
  conversation: string;
  list: string;
  items: SpaceTodoBoardItem[];
  /** Proposals and assignments the caller can accept. The sender can also see their outgoing assignment in items. */
  pending: SpaceTodoBoardItem[];
  canCreate: boolean;
  remindInPrivate: boolean;
}

/** A pinned message in a conversation (CHAT-014, AGH-224). */
export interface PinView {
  files?: FileCard[];
  conversation: string;
  message: string;
  thread?: string;
  text: string;
  sender: ChatAuthor;
  sentAt: number;
  pinnedBy: string;
  pinnedAt: number;
  note?: string;
  byAgent?: string;
}

/** A rule violation flagged privately by the space agent to the space's managers (AGH-225). */
export interface FlagView {
  id: string;
  conversation: string;
  message: string;
  thread?: string;
  messageText?: string;
  messageSender?: ChatAuthor;
  rule: string;
  reason: string;
  state: "open" | "dismissed" | "acknowledged";
  flaggedBy: string;
  flaggedAt: number;
  resolvedBy?: string;
  resolvedAt?: number;
}

/** An inactive member proposed for removal to the space's managers (AGH-226). The agent removes nobody. */
export interface InactiveMemberView {
  id: string;
  conversation: string;
  user: string;
  name: string;
  email?: string;
  external?: boolean;
  lastActiveAt: number;
  inactiveDays: number;
  state: "proposed" | "removed" | "dismissed";
  proposedBy: string;
  proposedAt: number;
  decidedBy?: string;
  decidedAt?: number;
}

/** A frequent question of a space (AGH-214), as chat.faq.list answers it: proposed ones to the managers alone. */
export interface FaqEntry { id: string; state: "proposed" | "accepted"; thread: string; question: string; answer: string; by: string; at: number; version: number }

/** What a reader is told of an answer the space's agent posted (AGH-215): whether it is disputed, and what they said of it. */
export interface AgentAnswerState { disputed?: true; mine?: "helpful" | "wrong" | "corrected" }

/**
 * The agent appointed to a space, as its header and its member list show it (AGH-203): which agent, whose it is, and
 * whether it acts only when mentioned or also by itself. It is no member: it reads the space as its person does.
 */
export interface ConversationAgent {
  kind: "personal" | "organization" | "space";
  /** The agent's account: what a mention of it names. */
  id: string;
  name: string;
  /** Whose agent it is; absent for the organization's. */
  of?: ChatPerson;
  /** Who this agent belongs to, carried for composite agent avatars (AGV1). */
  owner?: AgentOwnerBadge;
  face?: AgentFace;
  mode: SpaceAgentMode;
  /** Its duty of summaries is on (AGH-240): the unread line offers each reader a private catch-up. */
  summaries?: true;
  /** Its duty of to-dos is on (AGH-230): commitments are proposed and reminders/weekly lists run. */
  todos?: true;
  /** Its duty of arranging meetings is on (AGH-250): members can ask it to find a time and arrange a meeting. */
  meetings?: true;
  /** Its duty of polls and surveys is on (AGH-260, AGH-261): members can ask it to run polls and compile surveys. */
  polls?: true;
  /** Its duty of daily stand-ups is on (AGH-262): the agent runs working-day stand-ups and compiles check-ins. */
  standups?: true;
}

// ---------------------------------------------------------------------------------------------------------------
// Summaries of a space's agent (CA5; requirements-agent-host, AGH-240 to AGH-243). Chat declares its uses of the
// models module, each in an AI feature that is off until an administrator turns it on (AGH-034, decision 0054).

/** The use of a reader's private catch-up on their unread messages (AGH-240): asked by the reader, made for them alone. */
export const CHAT_CATCH_UP_USE = "chat.catchUp";

/** A point of a catch-up, with the messages it rests on, each opened under its reader's own access. */
export interface CatchUpPoint { text: string; links: { message: string; thread?: string }[] }

/** A reader's private catch-up on their unread messages, as chat.agent.catchup answers it (AGH-240). */
export interface CatchUp {
  conversation: string;
  /** How many unread messages it was made from; none means no model was asked. */
  count: number;
  /** More were unread than one catch-up reads: the oldest are summarized. */
  more?: true;
  points: CatchUpPoint[];
  /** What the models module asks the reader to be told beside the answer, such as a budget nearly spent. */
  notices?: string[];
}

/** The use of the agent's summaries for a space: its digests and the conclusions of its threads (AGH-241, AGH-242), made by itself. */
export const CHAT_SPACE_SUMMARIES_USE = "chat.spaceSummaries";

export const digestFrequencies = ["daily", "weekly"] as const;
export type DigestFrequency = (typeof digestFrequencies)[number];
/** Posted in the space, which needs managed mode, or sent in private to the members who ask for it (AGH-241; the owner's answer 5). */
export const digestDeliveries = ["posted", "private"] as const;
export type DigestDelivery = (typeof digestDeliveries)[number];

/** A space's digest as its managers set it, and what holds now. */
export interface DigestView {
  conversation: string;
  /** Absent while the space has no digest. */
  frequency?: DigestFrequency;
  delivery?: DigestDelivery;
  /** The local time it is made at, in the organization's time zone: 09:00 unless the managers chose another. */
  at?: string;
  timeZone?: string;
  /** Where it goes now: posted only while managed mode is on; otherwise in private to those who asked. */
  goes?: DigestDelivery;
  /** When the next one is due, in milliseconds since 1970. */
  next?: number;
  /** Whether the caller asked for it in private. */
  subscribed: boolean;
  /** The caller's own private digests, newest first. */
  mine: SpaceDigest[];
}

export const digestItemKinds = ["decision", "question", "file", "action"] as const;
export type DigestItemKind = (typeof digestItemKinds)[number];
/** One line of a digest, linked to its thread (AGH-241). */
export interface DigestItem { kind: DigestItemKind; text: string; thread: string }
/** A digest made: the one posted in the space, or a member's own. */
export interface SpaceDigest { id: string; conversation: string; period: string; items: DigestItem[]; files: string[]; message?: string; at: number }

/** What may be given to someone added, by the organization's settings (CHAT-004, CHAT-064). */
export interface HistoryPolicy { offers: HistoryMode[]; mode: HistoryMode; count: number; maxCount: number; locked: boolean }

export interface SpaceSettings {
  /** Whether members, and not only managers, may add people. */
  membersMayAdd: boolean;
  /** Who may mention everyone. */
  everyone: "members" | "managers";
  /** Allow the configured organization agent to cite messages that every current member can read. */
  agentMessageAnswers?: boolean;
  /** Let the configured knowledge worker extract cited topics from this internal space's messages. */
  knowledgeTopics?: boolean;
  /** Require a manager's approval (via AP3 join request) before a member joins this discoverable space (AGH-221). */
  joinApproval?: boolean;
}
export const defaultSpaceSettings: SpaceSettings = { membersMayAdd: true, everyone: "members" };

export interface ConversationView {
  id: string;
  /** On request, validates the reader's latest plain timeline page against chat.message.list. */
  timelineRevision?: string;
  kind: ConversationKind;
  /** A space's name; empty for direct and group conversations, which the page names after their people, and for the conversation with oneself. */
  name: string;
  description?: string;
  /** Workspace-hosted URL of a custom uploaded cover avatar for a group conversation or space; absent when using the default member collage. */
  avatarUrl?: string;
  /** Up to 9 earliest active members (sorted stably by join time) used to render a consistent default collage for every reader of a group or space. */
  avatarPeople?: ChatPerson[];
  /** The members, up to 50, the caller first: enough to name the conversation and offer mentions. */
  people: ChatPerson[];
  /** Empty when connector tasks are unavailable. */
  mentionableConnectors: ChatConnector[];
  mentionableOrganizationAgents?: { id: string; name: string; face?: AgentFace }[];
  /** The space's agent while one is appointed (CA1). */
  agent?: ConversationAgent;
  memberCount: number;
  role: ConversationRole;
  /** Whether a guest is a member: the list and the conversation's top say so (CHAT-063). */
  external: boolean;
  allowsGuests: boolean;
  discoverable: boolean;
  settings: SpaceSettings;
  starred: boolean;
  /** Personal conversation pin, independent of starring (CHAT-154). */
  pinned?: boolean;
  /** When the caller pinned this conversation, used to order pinned conversations (CHAT-154). */
  pinnedAt?: number;
  /** Server-side personal clear position floor; messages at or before this position are hidden for this reader (CHAT-155). */
  clearedBeforePosition?: number;
  muted: boolean;
  conversationPausedUntil?: number;
  notify: NotifyLevel;
  /** Unread messages of the main timeline. */
  unread: number;
  /** Followed threads with unread replies. */
  threadUnread: number;
  /** At least one readable root has a current, visible reply. */
  hasThreads?: boolean;
  /** The silent voice room members can join from this conversation. */
  huddle?: string;
  /** Unread messages that mention the caller, in the timeline and in threads. */
  mentions: number;
  readPosition: number;
  /** True when the caller explicitly marked a message in this conversation as unread (CHAT-141). */
  markedUnread?: boolean;
  createdAt: number;
  lastActivityAt: number;
  /** The latest message of the main timeline; `voice` when it is a voice message, whose snippet is empty until its transcript is ready; `card` when it carries a file or workspace link (CHAT-138). */
  last?: {
    id: string;
    sender: ChatAuthor;
    sentAt: number;
    expiresAt?: number;
    snippet: string;
    voice?: boolean;
    card?: { state: "ok"; kind: ResolvedCardKind; name: string } | { state: "restricted" };
  };
  may: ConversationPermissions;
  history: { member: HistoryPolicy; guest: HistoryPolicy };
  /** The longest voice message that may be sent here, in seconds (VOI-008). */
  voiceMessageSeconds: number;
  /**
   * What the composer may capture here: a screenshot, a screen recording, and the longest recording (CHAT-169). Never in
   * an ephemeral conversation, which takes plain text alone (CHAT-161).
   */
  capture: ConversationCapture;
  /**
   * The conversation is end-to-end encrypted: the composer's microphone then listens on the device only (VOI-032).
   * Absent until encrypted conversations are built (README, "Later"); the page honours it from now on.
   */
  encrypted?: boolean;
  /** Whether conversation history is currently on or off for this conversation (CHT-BP-001, CHT-BP-002). */
  historyEnabled: boolean;
  /** Whether the organization locked conversation history so individual conversations cannot toggle it (CHT-BP-001). */
  historyLocked: boolean;
  /** Whether the organization allows sharing receipts here (CHAT-174). */
  receiptsAvailable?: boolean;
  /** Effective organization policy for taking back messages (CHAT-112 to CHAT-114). */
  takeBack?: TakeBackPolicy;
  /** Independent edit and delete windows governing authors' own ordinary messages (CHAT-156). */
  messageWindows?: MessageEditDeletePolicy;
  /** History-off expiry window in hours applied to new messages accepted while history is off (CHAT-157). */
  historyOffExpiryHours?: number;
  /** Metadata for a distinct 1:1 ephemeral text conversation (CHAT-158 to CHAT-162). */
  ephemeral?: EphemeralConversationView;
  /** For a 1v1 direct conversation: lifecycle standing of the other participant when not active (OFF2). */
  peerState?: DirectoryMemberState;
  /** For a 1v1 direct conversation: true when the other participant has departed or been erased (OFF2). */
  peerDeparted?: boolean;
  blockedByMe?: boolean;
  /** Authors collapsed by the reader in a group or space. */
  blockedSenders?: string[];
}

// ---------------------------------------------------------------------------------------------------------------
// Chat policies (BP33; CHT-BP-001 to CHT-BP-012; CHAT-112 to CHAT-117).

export const messageTakeBackModes = ["remove", "recall"] as const;
export type MessageTakeBackMode = (typeof messageTakeBackModes)[number];

export const removalKinds = ["remove", "recall"] as const;
export type RemovalKind = (typeof removalKinds)[number];

/** Effective organization message take-back policy exposed to conversation participants (CHAT-112 to CHAT-114). */
export interface TakeBackPolicy {
  mode: MessageTakeBackMode;
  windowMinutes: number;
  reedit: boolean;
  reeditMinutes: number;
}

/** Text and mentions returned once to the author on recall when re-edit is allowed (CHAT-113, CHAT-114). */
export interface RecalledText {
  text: string;
  mentions: Mention[];
  everyone: boolean;
}

/** Non-fatal notice returned when a bridged platform refused the recall while the local recall still stands (CHAT-115). */
export interface BridgeRecallWarning {
  platform: string;
  platformName: string;
  reason: string;
  message: string;
}

/** Result of `chat.message.remove` (CHAT-012, CHAT-113, CHAT-115). */
export interface RemoveMessageResult {
  conversation: string;
  message: string;
  removed: boolean;
  mode: MessageTakeBackMode;
  recalledText?: RecalledText;
  bridgeWarnings?: BridgeRecallWarning[];
}

export const historyDefaults = ["on", "off"] as const;
export type HistoryDefault = (typeof historyDefaults)[number];

export const externalPolicies = ["off", "trusted_domains", "anyone"] as const;
export type ExternalPolicy = (typeof externalPolicies)[number];

export const fileSharingPolicies = ["off", "internal_only", "all"] as const;
export type FileSharingPolicy = (typeof fileSharingPolicies)[number];

export const thirdPartyAppsPolicies = ["off", "trusted_only", "allowed"] as const;
export type ThirdPartyAppsPolicy = (typeof thirdPartyAppsPolicies)[number];

/** Independent admin switches and age windows for authors editing and deleting ordinary messages (CHAT-156). */
export interface MessageEditDeletePolicy {
  /** Whether authors may edit their own ordinary messages (default true). */
  editEnabled: boolean;
  /** Edit window in minutes after sending; 0 means unlimited (default 0). */
  editWindowMinutes: number;
  /** Whether authors may delete/remove their own ordinary messages (default true). */
  deleteEnabled: boolean;
  /** Delete window in minutes after sending; 0 means unlimited (default 0). */
  deleteWindowMinutes: number;
}

/** Who may toggle per-conversation history when `chat.historyDefaultLocked` is false (CHAT-157). */
export const historyToggleRoles = ["participants", "managers", "admins"] as const;
export type HistoryToggleRole = (typeof historyToggleRoles)[number];

/**
 * Organization policy for 1:1 ephemeral text conversations (CHAT-158).
 * Numeric defaults record either a published industry reference or an explicit product decision:
 * - `enabled`: `false` (product decision: ships default-off).
 * - `minReadSeconds`: `5` (product decision floor; Telegram Secret Chats start at 1-5s).
 * - `maxReadSeconds`: `604800` / 7 days (published reference: Telegram Secret Chats support up to 1 week, https://telegram.org/faq#q-how-do-self-destructing-messages-work).
 * - `defaultReadSeconds`: `30` (product decision: standard 30-second self-destruct preset).
 * - `minUnreadSeconds`: `300` / 5 minutes (product decision floor).
 * - `maxUnreadSeconds`: `604800` / 7 days (product decision aligned with 1-week Telegram ceiling).
 * - `defaultUnreadSeconds`: `86400` / 24 hours (product decision aligned with Google Chat 24h history-off lifetime, https://support.google.com/chat/answer/7664687?hl=en).
 */
export interface EphemeralPolicy {
  enabled: boolean;
  minReadSeconds: number;
  maxReadSeconds: number;
  defaultReadSeconds: number;
  minUnreadSeconds: number;
  maxUnreadSeconds: number;
  defaultUnreadSeconds: number;
}

export const defaultEphemeralPolicy: EphemeralPolicy = {
  enabled: false,
  minReadSeconds: 5,
  maxReadSeconds: 604_800,
  defaultReadSeconds: 30,
  minUnreadSeconds: 300,
  maxUnreadSeconds: 604_800,
  defaultUnreadSeconds: 86_400,
};

/** Published reference: Google Chat deletes messages sent with history off after 24 hours (https://support.google.com/chat/answer/7664687?hl=en). */
export const DEFAULT_HISTORY_OFF_EXPIRY_HOURS = 24;

/** Ephemeral session state attached to `ConversationView` when `kind === "ephemeral"` (CHAT-158, CHAT-160). */
export interface EphemeralConversationView {
  initiator: string;
  readSeconds: number;
  unreadSeconds: number;
  /** Who may end the session for both participants; always `"both"` in v1 (CHAT-160). */
  canEnd: "both";
  /** Present once either participant explicitly ended the session for both (CHAT-160). */
  endedAt?: number;
  endedBy?: string;
}

/** Classified search filter types (CHAT-070, CHAT-153). */
export const searchMessageTypes = ["text", "image", "video", "link", "file"] as const;
export type SearchMessageType = (typeof searchMessageTypes)[number];

/** Effective expiry computation for a message (CHAT-150, CHAT-159). */
export function effectiveMessageExpiry(input: {
  unreadExpiresAt?: number;
  readTriggeredAt?: number;
  readSeconds?: number;
  expiresAt?: number;
}): number | undefined {
  const candidates: number[] = [];
  if (typeof input.expiresAt === "number" && Number.isFinite(input.expiresAt)) candidates.push(input.expiresAt);
  if (typeof input.unreadExpiresAt === "number" && Number.isFinite(input.unreadExpiresAt)) candidates.push(input.unreadExpiresAt);
  if (typeof input.readTriggeredAt === "number" && Number.isFinite(input.readTriggeredAt)
    && typeof input.readSeconds === "number" && Number.isFinite(input.readSeconds) && input.readSeconds > 0) {
    candidates.push(input.readTriggeredAt + input.readSeconds * 1000);
  }
  return candidates.length ? Math.min(...candidates) : undefined;
}

/** Validates an initiator's chosen read/unread ephemeral timers against the organization's policy (CHAT-158). */
export function validateEphemeralTimers(
  policy: EphemeralPolicy,
  readSeconds: number,
  unreadSeconds: number,
): string | undefined {
  if (!Number.isInteger(readSeconds) || readSeconds < policy.minReadSeconds || readSeconds > policy.maxReadSeconds) {
    return `Read timer must be between ${policy.minReadSeconds} and ${policy.maxReadSeconds} seconds.`;
  }
  if (!Number.isInteger(unreadSeconds) || unreadSeconds < policy.minUnreadSeconds || unreadSeconds > policy.maxUnreadSeconds) {
    return `Unread lifetime must be between ${policy.minUnreadSeconds} and ${policy.maxUnreadSeconds} seconds.`;
  }
  return undefined;
}

/** Organization Chat policy state returned by `chat.policy.get` and `chat.policy.update`. */
export interface ChatPolicyView {
  readReceipts: "personal" | "on" | "off";
  historyDefault: HistoryDefault;
  historyDefaultLocked: boolean;
  /** Who may change per-conversation history when not locked (CHAT-157). */
  historyToggleAllowedBy?: HistoryToggleRole;
  /** Hours before messages sent with history off expire; default 24 (Google Chat reference, CHAT-157). */
  historyOffExpiryHours?: number;
  messageExpiryDays: number;
  emojiUploads: boolean;
  emojiReview: boolean;
  autoAcceptInvitations: boolean;
  externalMessaging: ExternalPolicy;
  externalSpaces: ExternalPolicy;
  fileSharing: FileSharingPolicy;
  externalFileSharing: boolean;
  thirdPartyApps: ThirdPartyAppsPolicy;
  thirdPartyAppsAllowlist: string[];
  /** Whether the organization also enforces `organization.trustedDomainsOnly` across all external collaboration. */
  trustedDomainsOnly: boolean;
  /** Whether the organization's `identity.appAccess` restricts apps to administrator-trusted apps. */
  identityAppAccess: "any" | "trusted";
  /** How authors take back their messages: `"remove"` (default, Google Chat) or `"recall"` (time-limited with notice, CHAT-112). */
  messageTakeBack: MessageTakeBackMode;
  /** How many minutes after sending an author may recall a message (2 to 10080, default 1440; CHAT-112). */
  recallWindowMinutes: number;
  /** Whether authors may re-edit recalled text in their client composer (default true; CHAT-112). */
  recallReedit: boolean;
  /** How many minutes after recalling an author may re-edit recalled text (1 to 60, default 5; CHAT-112). */
  recallReeditMinutes: number;
  /** Whether authors may edit their own ordinary messages (default true; CHAT-156). */
  messageEditEnabled?: boolean;
  /** Minutes after sending during which authors may edit their own ordinary messages; 0 = unlimited (CHAT-156). */
  messageEditWindowMinutes?: number;
  /** Whether authors may delete/remove their own ordinary messages (default true; CHAT-156). */
  messageDeleteEnabled?: boolean;
  /** Minutes after sending during which authors may delete/remove their own ordinary messages; 0 = unlimited (CHAT-156). */
  messageDeleteWindowMinutes?: number;
  /** Ephemeral 1:1 text conversation policy (CHAT-158). */
  ephemeral?: EphemeralPolicy;
  /** Whether workspace resource links render as permission-checked rich cards in Chat (CHAT-132). */
  linkCardsWorkspace: boolean;
  /** Whether outside https links generate server-fetched preview cards in Chat (CHAT-132). */
  outsideLinkPreviews: boolean;
  /** Whether outside link previews are permitted in conversations with guests or external members (CHAT-132). */
  outsideLinkPreviewsWithGuests: boolean;
  /** Domains blocked from outside link preview fetching (CHAT-132). */
  linkPreviewBlockedDomains: string[];
  /** Optional allowlist of domains permitted for outside link previews; empty allows any non-blocked public domain (CHAT-132). */
  linkPreviewAllowedDomains: string[];
  /** Per-organization link preview cache lifetime in minutes (default 60; CHAT-132). */
  linkPreviewCacheMinutes: number;
}

/** A pending or answered Chat invitation when `chat.autoAcceptInvitations` is off (CHT-BP-004). */
export interface ChatInvitationView {
  id: string;
  conversation: string;
  conversationKind: ConversationKind;
  conversationName: string;
  external: boolean;
  invitedBy: ChatPerson;
  role: ConversationRole;
  state: "pending" | "accepted" | "declined";
  createdAt: number;
  respondedAt?: number;
}

/** Result of running an organization message expiry sweep through `RETENTION_PORT` (CHT-BP-003). */
export interface RetentionSweepResult {
  dryRun: boolean;
  checked: number;
  removed: number;
  preservedByHold: number;
  preservedByRule: number;
  asOf: number;
}

/** A readable attached Drive file included in a conversation summary (CHT-BP-012). */
export interface ConversationSummaryFile {
  id: string;
  name: string;
  kind: string;
}

/** Summary of a conversation's recent messages together with its readable attached Drive files (CHT-BP-012). */
export interface ConversationSummary {
  conversation: string;
  thread?: string;
  messageCount: number;
  points: CatchUpPoint[];
  includedFiles: ConversationSummaryFile[];
  skippedFiles: number;
  notices?: string[];
}

/** A notification as its recipient reads it (CHAT-032 to CHAT-034). */
export interface ChatNotification {
  id: string;
  conversation: string;
  thread?: string;
  message: string;
  reason: "direct" | "mention" | "thread" | "all";
  at: number;
  read: boolean;
  /** Per-reader preview text for the notification, including `"[Docs] <title>"` or `"shared a file"` (CHAT-138). */
  preview?: string;
  card?: { state: "ok"; kind: ResolvedCardKind; name: string } | { state: "restricted" };
}

/** Why a notification was made, for each recipient. */
export type NotificationReason = ChatNotification["reason"];

// ---------------------------------------------------------------------------------------------------------------
// Links (CHAT-013, CHAT-023). A link names the conversation, the thread's root where there is one, and the message;
// opening it checks access then.

export interface ChatLink { conversation: string; thread?: string; message?: string; ask?: string }

/** The page's address of a conversation, a thread, or a message in either. */
export function chatRoute(link: ChatLink) {
  const path = conversationRoute(link.conversation, link.thread, link.message);
  return link.ask ? path + "?" + new URLSearchParams({ ask: link.ask }) : path;
}

export type ChatPlace =
  | { view: "app"; id: string }
  | { view: "home" } | { view: "mentions" } | { view: "starred" } | { view: "browse" } | { view: "threads" }
  | { view: "search"; query: string; type?: SearchMessageType; conversation?: string; sender?: string; after?: string; before?: string }
  | ({ view: "conversation" } & ChatLink);

/** What an address of the Chat app shows. */
export function chatPlace(route: string): ChatPlace {
  const [path, search = ""] = route.split("?");
  const parts = path.split("/").filter(Boolean).slice(1).map((part) => { try { return decodeURIComponent(part); } catch { return part; } });
  if (parts[0] === "apps" && parts[1]) return { view: "app", id: parts[1] };
  if (parts[0] === "c" && parts[1]) {
    const link: ChatLink = { conversation: parts[1] };
    const ask = new URLSearchParams(search).get("ask");
    if (ask) link.ask = ask;
    for (let index = 2; index + 1 < parts.length; index += 2) {
      if (parts[index] === "t") link.thread = parts[index + 1];
      if (parts[index] === "m") link.message = parts[index + 1];
    }
    return { view: "conversation", ...link };
  }
  if (parts[0] === "search") {
    const query = new URLSearchParams(search);
    const value = (name: string) => query.get(name) || undefined;
    const rawType = value("type");
    const type = rawType && (searchMessageTypes as readonly string[]).includes(rawType) ? rawType as SearchMessageType : undefined;
    return { view: "search", query: query.get("q") ?? "", ...(type ? { type } : {}), conversation: value("conversation"), sender: value("sender"), after: value("after"), before: value("before") };
  }
  if (parts[0] === "mentions" || parts[0] === "starred" || parts[0] === "browse" || parts[0] === "threads") return { view: parts[0] };
  return { view: "home" };
}

// ---------------------------------------------------------------------------------------------------------------
// Events (EVT-05). Each refers to what changed and does not carry it; the text of a message is read through
// `chat.message.get` under the reader's own access (CHAT-081). Notifications and read positions are about the
// person's inbox, which only they read: K3 delivers `chat.notification.created` to phones.

const conversationEvent = (type: string, description: string, properties: Record<string, unknown>, required = Object.keys(properties)): EventDefinition =>
  ({ type, version: 1, description, resource: CONVERSATION, data: { type: "object", required, properties, additionalProperties: false } });
const inboxEvent = (type: string, description: string, properties: Record<string, unknown>, required = Object.keys(properties)): EventDefinition =>
  ({ type, version: 1, description, resource: INBOX, liveRecipient: "subject", data: { type: "object", required, properties, additionalProperties: false } });
const id = (description: string) => ({ type: "string", description });
const conversation = id("The conversation, as chat.conversation.list gives it.");
const message = id("The message, as chat.message.list gives it.");
const thread = { type: ["string", "null"], description: "The root of the thread, or null for the main timeline." };

export const chatEvents: EventDefinition[] = [
  inboxEvent("chat.emoji.changed", "The status of a custom emoji submission changed. Its image is only available through the protected Chat route.",
    { emoji: id("Submission identifier."), status: { enum: ["pending", "approved", "rejected", "removed"] } }),
  conversationEvent(organizationGoalAddressed, "An employee addressed one message to the approved organization agent in this space. Only its published flow revision may receive that message.",
    { conversation, message, author: id("The employee who selected the agent."), address: id("The approved agent address in this space.") }),
  conversationEvent(forwardRuleMessage, "The ordered Chat cursor offers one posted message to this rule's own Flow. Its current reader must fetch the message separately.",
    { conversation, rule: id("The forwarding rule."), flow: id("The only Flow that may start."), message: id("The posted message."), sender: id("The message sender.") }),
  conversationEvent("chat.forwardrule.progressed", "An automatic forwarding rule advanced its delivery position. The event carries no message content, destination address, or credential.",
    { conversation, rule: id("The forwarding rule.") }),
  conversationEvent(forwardRuleChanged, "A source member may reread this rule's current settings and destinations after creation, pause, resume, stop or removal.",
    { conversation, rule: id("The fixed forwarding rule."), version: { type: "integer", minimum: 1 }, state: { enum: ["active", "paused", "stopped", "removed"] } }),
  inboxEvent("chat.message.forwarded", "The sender's receipt for forwarding one message to one destination. No text, file name or address is published.",
    { message, state: { enum: ["queued", "sent", "refused"] } }),
  conversationEvent("chat.conversation.created", "A direct message, group conversation or space was made, or a person's conversation with themselves the first time it was used. Its first members are in chat.member.added events.",
    { conversation, kind: { type: "string", enum: [...conversationKinds] } }),
  conversationEvent("chat.conversation.changed", "A conversation's name, description, cover avatar or settings changed, or a group conversation became a space. `fields` names what changed.",
    { conversation, fields: { type: "array", items: { type: "string" } } }),
  conversationEvent("chat.conversation.deleted", "A space was deleted, with its messages, by its owner or an administrator.", { conversation }),
  conversationEvent("chat.member.added", "Someone was added to a conversation or joined it, with how much earlier history they may read.",
    { conversation, user: id("Who was added."), role: { type: "string", enum: ["member", "manager"] }, history: { type: "string", enum: [...historyModes] }, count: { type: ["integer", "null"] } }),
  conversationEvent("chat.member.removed", "Someone left a conversation, was removed from it, or lost it with their membership of the organization.",
    { conversation, user: id("Who is no longer a member."), reason: { type: "string", enum: ["left", "removed", "membership", "guests_off"] } }),
  conversationEvent("chat.member.changed", "A member's role in a group or space changed.", { conversation, user: id("Whose role changed."), role: { type: "string", enum: ["member", "manager"] } }),
  conversationEvent(MESSAGE_CREATED, "A message was posted, in the main timeline or as a reply in a thread. Read its text with chat.message.get.",
    { conversation, message, thread, sender: id("Who wrote it.") }),
  conversationEvent("chat.message.edited", "A message's text was changed by its author.", { conversation, message, thread }),
  conversationEvent("chat.message.removed", "A message was removed, recalled or expired by its author, a manager, an administrator, the retention policy or its expiry timer.",
    { conversation, message, thread, by: { type: "string", enum: ["author", "manager", "administrator", "retention", "expiry"] }, kind: { type: "string", enum: ["remove", "recall"] } }),
  conversationEvent("chat.message.transcribed", "A voice message's transcript was made, or could not be. With `ready` the message's text is the transcript: read it with chat.message.get.",
    { conversation, message, thread, state: { type: "string", enum: ["ready", "none", "failed"] } }),
  ...(["added", "removed"] as const).map(change => conversationEvent("chat.reaction." + change, "A specific emoji reaction was " + change + " on a readable Chat message.",
    { conversation, message, thread, emoji: id("The exact emoji."), reactor: id("The person whose reaction changed.") })),
  conversationEvent("chat.reaction.changed", "Someone added or took back an emoji reaction to a message.", { conversation, message, thread }),
  conversationEvent("chat.thread.resolved", "A thread was taken as done by whoever started it or a manager. Its root is the thread.", { conversation, thread: id("The thread's root message.") }),
  conversationEvent("chat.faq.changed", "A frequent question of a space was proposed by its agent, accepted, edited or removed by a manager. Read it with chat.faq.list.",
    { conversation, faq: id("The entry."), state: { type: "string", enum: ["proposed", "accepted", "removed"] } }),
  conversationEvent("chat.agent.disputed", "A member marked an answer of the space's agent wrong, or a manager marked it corrected. The managers are told.",
    { conversation, message, disputed: { type: "boolean" } }),
  conversationEvent("chat.call.changed", "A call started from the conversation was answered or ended: its card in the timeline changed. Read the card with chat.message.get.",
    { conversation, message, call: id("The call, as rtc.call.get reads it."), state: { type: "string", enum: ["active", "ended"] } }),
  inboxEvent("chat.read.changed", "The person read a conversation's main timeline or a thread up to a message, on one of their devices.",
    { conversation, thread }),
  inboxEvent("chat.message.starred", "The person privately starred or unstarred a Chat message.",
    { conversation, message, starred: { type: "boolean", description: "Whether the message is now starred by the caller." } }),
  inboxEvent("chat.notification.created", "Something in Chat should reach the person: a direct message, a mention, a reply in a thread they follow, or any message where they chose All. K3 delivers it to their phone. Where the organization holds mentions, the one with the reason `mention` comes when the delay ends, or never when the mention was undone or edited out first; a notification of the same message with its plain reason may come before it.",
    { notification: id("The notification, as chat.notification.list gives it."), conversation, thread, message, reason: { type: "string", enum: ["direct", "mention", "thread", "all"] } }),
  inboxEvent("chat.preference.changed", "The person hid a direct conversation, changed a block, starred, muted or chose what notifies them in a conversation, followed or unfollowed a thread, or paused notifications.",
    { conversation: { type: ["string", "null"] }, thread: { type: ["string", "null"] } }),
  inboxEvent("chat.section.changed", "The person created, updated, deleted, reordered or assigned a conversation to a personal Chat sidebar section.",
    {
      action: { type: "string", enum: ["created", "updated", "deleted", "reordered", "assigned"] },
      section: { type: ["string", "null"] },
      conversation: { type: ["string", "null"] },
    }),
  inboxEvent("chat.membership.changed", "The person was added to a conversation, or no longer belongs to one: their list of conversations changed.",
    { conversation, member: { type: "boolean" } }),
  conversationEvent("chat.conversation.history.changed", "Per-conversation history was turned on or off for a Chat space, group or direct message.",
    { conversation, historyEnabled: { type: "boolean", description: "Whether history is now enabled." }, changedBy: id("Who changed the conversation history setting.") }),
  inboxEvent("chat.invitation.created", "A member was invited to a Chat conversation and must accept before joining because automatic acceptance is off.",
    { invitation: id("The invitation id."), conversation, user: id("The invited user."), invitedBy: id("Who sent the invitation.") }),
  inboxEvent("chat.invitation.responded", "A member accepted or declined a pending Chat invitation.",
    { invitation: id("The invitation id."), conversation, user: id("The invited user."), accepted: { type: "boolean", description: "True if accepted, false if declined." } }),
  conversationEvent("chat.policy.changed", "An organization administrator updated one or more Chat policy settings.",
    { keys: { type: "array", items: { type: "string" }, description: "The Chat policy setting keys that were changed." }, changedBy: id("The administrator who changed the policy.") }),
  inboxEvent("chat.conversation.cleared", "The person cleared their own visible history in a conversation up to a server-side position across their devices.",
    { conversation, clearedBeforePosition: { type: "integer", minimum: 0, description: "Messages at or before this position stay hidden for this reader." } }),
  conversationEvent("chat.ephemeral.timer.changed", "The initiator of an ephemeral conversation updated the read or unread duration for future messages. Content-free.",
    { conversation, readSeconds: { type: "integer", minimum: 1 }, unreadSeconds: { type: "integer", minimum: 1 }, changedBy: id("The initiator who updated the timers.") }),
  conversationEvent("chat.ephemeral.displayed", "An ephemeral message's read countdown started on first confirmed recipient display. Content-free.",
    { conversation, message, expiresAt: { type: "integer", minimum: 0, description: "Effective expiry timestamp in epoch milliseconds." } }),
  conversationEvent("chat.ephemeral.ended", "Either participant explicitly ended an ephemeral conversation for both participants. Content-free.",
    { conversation, endedBy: id("Who ended the ephemeral conversation.") }),
];

// ---------------------------------------------------------------------------------------------------------------
// History when adding people (CHAT-004, CHAT-064, CAT-26).

/** What the organization's settings for history allow when adding people, members or guests. */
export interface HistorySettings { mode: HistoryMode; count: number; maxCount: number; locked: boolean }

/** The choices offered when adding someone, and the one a request may make. */
export function historyPolicy(settings: HistorySettings): HistoryPolicy {
  const maxCount = Math.max(0, settings.maxCount);
  const count = Math.min(Math.max(1, settings.count), Math.max(1, maxCount));
  const all: HistoryMode[] = ["none", ...(maxCount > 0 ? ["last" as const] : []), "all"];
  const mode = settings.mode === "last" && maxCount === 0 ? "none" : settings.mode;
  return { offers: settings.locked ? [mode] : all, mode, count, maxCount, locked: settings.locked };
}

/** The grant a request makes under a policy, or why it may not. */
export function chosenHistory(policy: HistoryPolicy, asked: HistoryGrant | undefined): HistoryGrant | string {
  const wanted = asked ?? { mode: policy.mode, ...(policy.mode === "last" ? { count: policy.count } : {}) };
  if (!policy.offers.includes(wanted.mode)) {
    return policy.locked ? `Your organization sets what new people read: ${describeHistory({ mode: policy.mode, count: policy.count })}.`
      : `${wanted.mode} is not offered here.`;
  }
  if (wanted.mode !== "last") return { mode: wanted.mode };
  const count = wanted.count ?? policy.count;
  if (!Number.isInteger(count) || count < 1) return "Say how many earlier messages, 1 or more.";
  if (count > policy.maxCount) return `Your organization lets new people read at most the last ${policy.maxCount} messages.`;
  return { mode: "last", count };
}

export function describeHistory(grant: HistoryGrant) {
  return grant.mode === "none" ? "no earlier messages" : grant.mode === "all" ? "all earlier messages" : `the last ${grant.count} messages`;
}
