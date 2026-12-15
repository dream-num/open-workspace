import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { roomTimeline, type RoomTimeline, type HistoryPage } from "./matrix-timeline.ts";
import { WorkspaceError } from "@open-workspace/core/errors";
import { answerKeptReasons, chatTaskStates, WAVEFORM_BARS, WAVEFORM_MAX, type SharedRole } from "@open-workspace/chat-contracts";
import { isMentionRef } from "@open-workspace/core/mention";
import { mentionedPeople, type ChatProvider, type ProviderEvent, type ProviderMember, type ProviderMessage, type ProviderState, type ProviderVoice, type RedactionDecision } from "../provider.ts";

/*
 * The Matrix provider (decisions 0006 and 0039): an organization's conversations carried by a homeserver of its own,
 * Tuwunel or one that keeps the same boundary, reached over the Matrix Client-Server API through matrix-js-sdk. The
 * homeserver is private to the workspace: people never sign in to it, and their pages read and write through the Chat
 * service, which applies the workspace's rules (DESIGN, Open).
 *
 * - Accounts: every person has an account made at their first JWT login (`org.matrix.login.jwt`), signed with the key
 *   the homeserver shares with the workspace, so registration stays closed. The workspace's service account makes
 *   every room and holds power 100 there.
 * - Rooms are private, by invitation, with history visible from joining (`joined`) and guest access forbidden. Managers
 *   have power 50, which inviting, removing, redacting and changing the room's state need; members and guests 0.
 * - A message carries the workspace's own record of it under `org.openworkspace.message`: its id, its mentions by
 *   reference, its files and meeting card. Threads are `m.thread` relations, edits `m.replace`, reactions `m.annotation`.
 * - What happened is read as the service account's sync, which a checkpoint in the workspace database resumes.
 * - A voice message is an `m.audio` event with the voice flag and waveform other Matrix clients read (MSC3245,
 *   MSC1767); its recording is in the homeserver's media store, the one kind of bytes Chat keeps there (decision
 *   0026). Its transcript is an event of the service account's, related to it by `org.openworkspace.transcript`,
 *   whose body is the text the homeserver's search finds.
 */

export interface MatrixSettings {
  /** The homeserver's address, reachable from the workspace server only. */
  url: string;
  /** The key the homeserver checks JWT logins with (`[global.jwt] key`). */
  jwtKey: string;
  issuer: string;
  audience: string;
}

type Sdk = typeof import("matrix-js-sdk");
let loaded: Promise<Sdk> | undefined;
/** The SDK loads with the first organization that has a homeserver, not with the server. */
const sdk = () => loaded ??= import("matrix-js-sdk");

/** The key of the workspace's own record in a message's content. */
export const RECORD = "org.openworkspace.message";
/** A video message's description as the workspace writes it (CHAT-166). */
const isClip = (value: unknown): value is { kind: "video"; seconds: number; width: number; height: number } => {
  const clip = value as Record<string, unknown> | undefined;
  return Boolean(clip) && clip!.kind === "video" && typeof clip!.seconds === "number" && clip!.seconds > 0
    && Number.isInteger(clip!.width) && Number.isInteger(clip!.height);
};

/** How a transcript's event is related to its voice message. */
export const TRANSCRIPT = "org.openworkspace.transcript";
/** The keys other Matrix clients read a voice message by, unstable until their proposals are merged. */
const VOICE_FLAG = "org.matrix.msc3245.voice";
const VOICE_AUDIO = "org.matrix.msc1767.audio";
/** How long a recording may take to reach the homeserver or come back: more than a request, since it is megabytes. */
const MEDIA_WAIT_MS = 60_000;
/** How long a login's token is asked to last; an expired one is renewed with a new login. */
const TOKEN_SECONDS = 60 * 60;
/** The one device the workspace logs in as for each person. */
const DEVICE = "OPENWORKSPACE";
/** How long a request waits for the homeserver. The SDK's own timeout keeps a timer per request alive; this one does not. */
const WAIT_MS = 15_000;
const within = (milliseconds: number, signal?: AbortSignal) => AbortSignal.any([AbortSignal.timeout(milliseconds), ...(signal ? [signal] : [])]);
/** The SDK's request options with only a signal; its type asks for fields of RequestInit that a request may leave out. */
const waiting = (abortSignal: AbortSignal) => ({ abortSignal }) as unknown as Parameters<InstanceType<Sdk["MatrixHttpApi"]>["request"]>[4];

/** A localpart keeps lower-case letters, digits and dashes; anything else is `=` and its UTF-8 bytes in hex. */
export const escapePart = (value: string) => [...Buffer.from(value, "utf8")]
  .map((byte) => /[a-z0-9-]/.test(String.fromCharCode(byte)) ? String.fromCharCode(byte) : `=${byte.toString(16).padStart(2, "0")}`).join("");
export const unescapePart = (value: string) => Buffer.from(value.replace(/=([0-9a-f]{2})|./g, (match, hex: string | undefined) => hex ? String.fromCharCode(parseInt(hex, 16)) : match), "latin1").toString("utf8");
/** The localpart of a person of an organization, and of the organization's service account. */
export const personPart = (workspace: string, user: string) => `w.${escapePart(workspace)}.u.${escapePart(user)}`;
export const servicePart = (workspace: string) => `w.${escapePart(workspace)}.service`;

/** The workspace's id of a message that came from another Matrix client, the same from either way of learning of it. */
const idOfEvent = (eventId: string) => `x${createHash("sha256").update(eventId).digest("base64url").slice(0, 26)}`;

function token(settings: MatrixSettings, subject: string) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ sub: subject, iss: settings.issuer, aud: settings.audience, exp: Math.floor(Date.now() / 1000) + TOKEN_SECONDS })}`;
  return `${body}.${createHmac("sha256", settings.jwtKey).update(body).digest("base64url")}`;
}

/** Matrix may reorder object keys in canonical JSON. Bind a pick to the exact draft, author, room and logical message. */
function pickProof(key: string, workspace: string, room: string, sender: string, message: ProviderMessage) {
  const data = ["chat.mention.pick.v1", workspace, room, sender, message.id, message.root, message.text,
    message.mentions, message.files, message.everyone, message.meeting];
  const ordered = (_key: string, value: unknown) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) : value;
  return createHmac("sha256", key).update(JSON.stringify(data, ordered)).digest("base64url");
}

/**
 * Binds a confirmed message's audience to the workspace's key, the room, the Matrix user who sent it and the message, as
 * `pickProof` binds a pick: any client of the room can write a record, and an audience it made up would keep later
 * members from the message and what follows it (AGP-031, issue #479).
 */
function audienceProof(key: string, workspace: string, room: string, sender: string, id: string, audience: string[]) {
  return createHmac("sha256", key).update(JSON.stringify(["chat.message.audience.v1", workspace, room, sender, id, [...audience].sort()])).digest("base64url");
}

/** Binds file card sharing roles to the workspace's key, room, sender and message so another Matrix client cannot forge them. */
function sharedProof(key: string, workspace: string, room: string, sender: string, id: string, shared: Record<string, SharedRole>) {
  const entries = Object.entries(shared).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return createHmac("sha256", key).update(JSON.stringify(["chat.message.shared.v1", workspace, room, sender, id, entries])).digest("base64url");
}

interface Session { userId: string; url: string; accessToken: string; http: { authedRequest<T>(method: string, path: string, query?: Record<string, string>, body?: unknown, options?: { prefix?: string; abortSignal?: AbortSignal }): Promise<T> } }
// A homeserver can drop custom redaction fields. Only the workspace service's own
// fixed reasons describe an authorized decision, never text from another sender.
function removalReason({ by, kind, mode }: RedactionDecision) {
  return `Open Workspace (${by}, ${kind}, ${mode})`;
}

const removalDecisions: RedactionDecision[] = [
  { by: "author", kind: "recall", mode: "recall" },
  { by: "author", kind: "remove", mode: "recall" },
  { by: "author", kind: "remove", mode: "remove" },
  { by: "manager", kind: "remove", mode: "recall" },
  { by: "manager", kind: "remove", mode: "remove" },
  { by: "administrator", kind: "remove", mode: "recall" },
  { by: "administrator", kind: "remove", mode: "remove" },
];

interface MatrixEventJson { event_id: string; type: string; sender: string; room_id?: string; origin_server_ts: number; content: Record<string, unknown>; redacts?: string; state_key?: string }

const errcodeOf = (error: unknown) => (error as { errcode?: string })?.errcode;
const statusOf = (error: unknown) => (error as { httpStatus?: number })?.httpStatus;

export function matrixProvider(settingsOf: (workspace: string) => Promise<MatrixSettings | undefined>): ChatProvider {
  const sessions = new Map<string, Promise<Session>>();
  const named = new Set<string>();
  /** Event contents do not change once written, but for redaction, which the workspace's index knows of. */
  const cache = new Map<string, ProviderEvent | null>();
  const remember = (key: string, value: ProviderEvent | null) => {
    cache.set(key, value);
    if (cache.size > 5000) cache.delete(cache.keys().next().value!);
  };

  async function settings(workspace: string) {
    const found = await settingsOf(workspace);
    if (!found?.url || !found.jwtKey) throw new WorkspaceError("not_configured", "Chat has no message server in this organization. An administrator sets one in Admin › Apps › Chat.");
    return found;
  }

  function unreachable(error: unknown): never {
    if (error instanceof WorkspaceError) throw error;
    if (statusOf(error) === undefined || (statusOf(error) ?? 0) >= 500) throw new WorkspaceError("unavailable", "Chat's message server does not answer. Try again in a moment.");
    throw error;
  }

  async function login(workspace: string, subject: string): Promise<Session> {
    const { MatrixHttpApi, TypedEventEmitter, ClientPrefix, Method } = await sdk();
    const found = await settings(workspace);
    const anonymous = new MatrixHttpApi(new TypedEventEmitter(), { baseUrl: found.url, prefix: ClientPrefix.V3, onlyData: true });
    const answer = await anonymous.request<{ user_id: string; access_token: string }>(Method.Post, "/login", undefined,
      { type: "org.matrix.login.jwt", token: token(found, subject), device_id: DEVICE, initial_device_display_name: "Open Workspace" }, waiting(within(WAIT_MS))).catch(unreachable);
    const http = new MatrixHttpApi(new TypedEventEmitter(), {
      baseUrl: found.url, prefix: ClientPrefix.V3, onlyData: true, accessToken: answer.access_token, useAuthorizationHeader: true,
    });
    return { userId: answer.user_id, url: found.url, accessToken: answer.access_token, http: http as unknown as Session["http"] };
  }

  function session(workspace: string, subject: string) {
    const key = `${workspace}\u0000${subject}`;
    let found = sessions.get(key);
    if (!found) {
      found = login(workspace, subject);
      sessions.set(key, found);
      found.catch(() => sessions.delete(key));
    }
    return found;
  }

  /** A request as someone, logging in again once when the homeserver no longer knows their token. */
  async function call<T>(workspace: string, subject: string, method: string, path: string, body?: unknown, query?: Record<string, string>,
    options: { prefix?: string; waitMs?: number; abortSignal?: AbortSignal; authorize?: () => Promise<void> } = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const { http } = await session(workspace, subject);
      if (options.authorize) await options.authorize();
      try {
        return await http.authedRequest<T>(method, path, query, body, {
          ...(options.prefix ? { prefix: options.prefix } : {}), abortSignal: within(options.waitMs ?? WAIT_MS, options.abortSignal),
        });
      } catch (error) {
        if (attempt === 0 && errcodeOf(error) === "M_UNKNOWN_TOKEN") { sessions.delete(`${workspace}\u0000${subject}`); continue; }
        if (options.abortSignal?.aborted && (error as Error)?.name === "AbortError") throw error;
        unreachable(error);
      }
    }
  }

  /**
   * A request with bytes as its body or its answer, which the SDK's JSON requests do not carry: as someone, logging
   * in again once when the homeserver no longer knows their token.
   */
  async function raw(workspace: string, subject: string, path: string, init: { method: string; headers?: Record<string, string>; body?: Uint8Array }): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const found = await session(workspace, subject);
      let response: Response;
      try {
        response = await fetch(`${found.url}${path}`, {
          method: init.method, headers: { ...init.headers, Authorization: `Bearer ${found.accessToken}` },
          ...(init.body ? { body: Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength) } : {}), signal: AbortSignal.timeout(MEDIA_WAIT_MS),
        });
      } catch {
        throw new WorkspaceError("unavailable", "Chat's message server does not answer. Try again in a moment.");
      }
      if (response.status === 401 && attempt === 0) { sessions.delete(`${workspace}\u0000${subject}`); await response.arrayBuffer().catch(() => undefined); continue; }
      if (response.status >= 500) throw new WorkspaceError("unavailable", "Chat's message server does not answer. Try again in a moment.");
      return response;
    }
  }

  const service = (workspace: string) => servicePart(workspace);
  /** Whether a Matrix account is the organization's service account, which alone writes transcripts. */
  const isService = async (workspace: string, sender: string) => sender === await matrixId(workspace, service(workspace));
  const person = (workspace: string, user: string) => personPart(workspace, user);
  async function matrixId(workspace: string, subject: string) { return (await session(workspace, subject)).userId; }
  /** The workspace's person a Matrix account is, or undefined for the service account and anyone else. */
  function userOf(workspace: string, sender: string) {
    const local = /^@([^:]+):/.exec(sender)?.[1] ?? "";
    const prefix = `w.${escapePart(workspace)}.u.`;
    return local.startsWith(prefix) ? unescapePart(local.slice(prefix.length)) : undefined;
  }

  async function ensure(workspace: string, member: ProviderMember) {
    const subject = person(workspace, member.user);
    const key = `${workspace}\u0000${subject}\u0000${member.name}`;
    const { userId } = await session(workspace, subject);
    if (!named.has(key)) {
      // The name is for other Matrix clients and the homeserver's own tools; the workspace shows its own.
      await call(workspace, subject, "PUT", `/profile/${encodeURIComponent(userId)}/displayname`, { displayname: member.name }).catch(() => undefined);
      named.add(key);
    }
    return userId;
  }

  const levelOf = (role: ProviderMember["role"]) => role === "manager" ? 50 : 0;
  const room = (id: string) => `/rooms/${encodeURIComponent(id)}`;

  function contentOf(message: ProviderMessage, mentionIds: string[], proof?: string, audience?: string, shared?: string) {
    const record = {
      id: message.id, mentions: message.mentions, everyone: message.everyone, files: message.files,
      ...(message.links?.length ? { links: message.links } : {}),
      ...(proof ? { pickProof: proof } : {}), ...(message.app ? { app: message.app } : {}), ...(message.meeting ? { meeting: message.meeting } : {}),
      ...(message.clip ? { clip: message.clip } : {}),
      ...(message.audience && audience ? { audience: message.audience, audienceProof: audience } : {}),
      ...(message.shared && shared ? { shared: message.shared, sharedProof: shared } : {}),
    };
    const replyTo = message.quote ?? message.root;
    const thread = replyTo ? { "m.relates_to": {
      ...(message.root && { rel_type: "m.thread", event_id: message.root, is_falling_back: !message.quote }),
      "m.in_reply_to": { event_id: replyTo },
    } } : {};
    const mentions = { "m.mentions": { user_ids: mentionIds, ...(message.everyone ? { room: true } : {}) } };
    const { voice } = message;
    if (voice) {
      // The body stays empty: it is what the homeserver's search reads, and a voice message is found by its transcript.
      const duration = Math.round(voice.seconds * 1000);
      return {
        msgtype: "m.audio", body: "", url: voice.media, info: { duration, mimetype: voice.mediaType, size: voice.size },
        [VOICE_AUDIO]: { duration, waveform: voice.waveform }, [VOICE_FLAG]: {}, ...mentions,
        // Whether a transcript is being made travels with the message, so that both ways of learning of it agree. How
        // long it lasts is the duration above, in whole milliseconds: a homeserver refuses an event that holds a
        // fraction, since canonical JSON has none.
        [RECORD]: { ...record, voice: { ...(voice.language ? { language: voice.language } : {}), ...(voice.transcript === "pending" ? { transcript: "pending" } : {}) } }, ...thread,
      };
    }
    return { msgtype: "m.text", body: message.text, ...mentions, [RECORD]: record, ...thread };
  }

  /** A voice message's recording as its event carries it: ours, or another Matrix client's with the voice flag. */
  function voiceOf(content: Record<string, unknown>, record: { voice?: { seconds?: unknown; language?: unknown; transcript?: unknown } }): ProviderVoice | undefined {
    if (content.msgtype !== "m.audio" || typeof content.url !== "string" || (!record.voice && !content[VOICE_FLAG])) return undefined;
    const info = (content.info ?? {}) as { duration?: unknown; mimetype?: unknown; size?: unknown };
    const audio = (content[VOICE_AUDIO] ?? {}) as { duration?: unknown; waveform?: unknown };
    const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
    const seconds = number(record.voice?.seconds) ?? (number(info.duration) ?? number(audio.duration) ?? 0) / 1000;
    return {
      media: content.url, mediaType: typeof info.mimetype === "string" ? info.mimetype : "audio/ogg", size: number(info.size) ?? 0, seconds,
      waveform: Array.isArray(audio.waveform) ? audio.waveform.filter((value): value is number => typeof value === "number").slice(0, WAVEFORM_BARS).map((value) => Math.max(0, Math.min(WAVEFORM_MAX, Math.round(value)))) : [],
      ...(typeof record.voice?.language === "string" ? { language: record.voice.language } : {}),
      ...(record.voice?.transcript === "pending" ? { transcript: "pending" as const } : {}),
    };
  }

  function messageOf(eventId: string, content: Record<string, unknown>, root?: string): ProviderMessage | undefined {
    if (typeof content.body !== "string") return undefined;
    const record = (content[RECORD] ?? {}) as Partial<Omit<ProviderMessage, "voice">> & { voice?: { seconds?: unknown; language?: unknown; transcript?: unknown } };
    const voice = voiceOf(content, record);
    return {
      // What another client put in a voice message's body is a file's name, not what was said.
      id: typeof record.id === "string" ? record.id : idOfEvent(eventId), text: voice ? "" : content.body, mentions: Array.isArray(record.mentions) ? record.mentions.filter((mention) => isMentionRef(mention?.ref)) : [],
      everyone: Boolean(record.everyone), files: Array.isArray(record.files) ? record.files.filter((file) => typeof file === "string") : [],
      ...(Array.isArray(record.links) && record.links.length ? { links: record.links } : {}),
      ...(record.meeting ? { meeting: record.meeting } : {}), ...(root ? { root } : {}), ...(voice ? { voice } : {}),
      // A video message's description, kept only when it is one: another client's key of the same name is not trusted.
      ...(isClip(record.clip) ? { clip: { kind: "video" as const, seconds: record.clip.seconds, width: record.clip.width, height: record.clip.height } } : {}),
    };
  }

  /** What a Matrix event is to the workspace, or undefined for what it does not follow: state, receipts, others' types. */
  async function eventOf(workspace: string, roomId: string, event: MatrixEventJson): Promise<ProviderEvent | undefined> {
    const base = { room: roomId, eventId: event.event_id, at: event.origin_server_ts, sender: userOf(workspace, event.sender) };
    if (event.state_key !== undefined) return undefined;
    const relates = event.content["m.relates_to"] as { rel_type?: string; event_id?: string; key?: string; is_falling_back?: boolean; "m.in_reply_to"?: { event_id?: unknown } } | undefined;
    if (event.type === "m.room.redaction") {
      const target = event.redacts ?? (event.content.redacts as string | undefined);
      if (!target) return undefined;
      const decision = removalDecisions.find(entry => removalReason(entry) === event.content.reason);
      if (decision && await isService(workspace, event.sender)) return { ...base, type: "redaction", target, decision };
      return { ...base, type: "redaction", target };
    }
    if (event.type === "m.reaction") {
      return relates?.rel_type === "m.annotation" && relates.event_id && relates.key ? { ...base, type: "reaction", target: relates.event_id, emoji: relates.key } : undefined;
    }
    if (event.type !== "m.room.message") return undefined;
    if (relates?.rel_type === TRANSCRIPT) {
      // Only the workspace writes transcripts; the same relation from anyone else is neither a transcript nor a message.
      if (!relates.event_id || !await isService(workspace, event.sender) || typeof event.content.body !== "string") return undefined;
      const record = (event.content[RECORD] ?? {}) as { id?: unknown; language?: unknown };
      return {
        ...base, type: "transcript", target: relates.event_id, ...(typeof record.language === "string" ? { language: record.language } : {}),
        message: { id: typeof record.id === "string" ? record.id : idOfEvent(relates.event_id), text: event.content.body, mentions: [], everyone: false, files: [] },
      };
    }
    const target = relates?.rel_type === "m.replace" ? relates.event_id : undefined;
    const content = target ? (event.content["m.new_content"] ?? {}) as Record<string, unknown> : event.content;
    const message = messageOf(target ?? event.event_id, content, relates?.rel_type === "m.thread" ? relates.event_id : undefined);
    if (!message) return undefined;
    const quoted = relates?.["m.in_reply_to"]?.event_id;
    if ((!relates?.rel_type || relates.rel_type === "m.thread") && typeof quoted === "string") {
      if (!relates?.is_falling_back) message.quote = quoted;
      // Legacy fallbacks attribute the original to a Matrix user and separate it from the reply with a blank line.
      if (!content[RECORD] && /^> (?:\* )?<@[^:\s>]+:[^\s>]+> /.test(message.text)) {
        const lines = message.text.split("\n");
        let start = 0;
        while (lines[start]?.startsWith("> ")) start++;
        if (start < lines.length - 1 && (lines[start] === "" || lines[start] === "\r")) {
          message.text = lines.slice(start + 1).join("\n");
        }
      }
    }
    const record = content[RECORD] as { app?: ProviderMessage["app"]; pickProof?: unknown; audience?: unknown; audienceProof?: unknown; shared?: unknown; sharedProof?: unknown } | undefined;
    // An audience narrows who is given the message from then on, so it is taken only as the workspace signed it.
    if (!target && Array.isArray(record?.audience) && typeof record.audienceProof === "string" && record.audience.every((user) => typeof user === "string")) {
      const expected = audienceProof((await settings(workspace)).jwtKey, workspace, roomId, event.sender, message.id, record.audience as string[]);
      const supplied = Buffer.from(record.audienceProof);
      if (supplied.length === expected.length && timingSafeEqual(supplied, Buffer.from(expected))) message.audience = record.audience as string[];
    }
    // Sharing roles on file cards travel signed so background sync projects them immediately without trusting other clients.
    if (!target && record?.shared && typeof record.shared === "object" && !Array.isArray(record.shared) && typeof record.sharedProof === "string") {
      const entries = Object.entries(record.shared as Record<string, unknown>);
      if (entries.length && entries.every(([file, role]) => message.files.includes(file) && (role === "viewer" || role === "commenter" || role === "editor"))) {
        const verified = Object.fromEntries(entries) as Record<string, SharedRole>;
        const expected = sharedProof((await settings(workspace)).jwtKey, workspace, roomId, event.sender, message.id, verified);
        const supplied = Buffer.from(record.sharedProof);
        if (supplied.length === expected.length && timingSafeEqual(supplied, Buffer.from(expected))) message.shared = verified;
      }
    }
    const app = record?.app;
    if (app && await isService(workspace, event.sender) && typeof app.connector === "string" && typeof app.requester === "string"
        && typeof app.name === "string" && (app.task === undefined || typeof app.task === "string")
        && (app.state === undefined || (app.task && chatTaskStates.includes(app.state)))
        && (app.sequence === undefined || ((app.state || (typeof app.platform === "string" && /^rule:[a-f0-9]{64}$/.test(app.connector))) && Number.isSafeInteger(app.sequence) && app.sequence >= 0))
        && (app.kept === undefined || (app.state === "completed" && answerKeptReasons.includes(app.kept)))) {
      message.app = app;
      base.sender = app.connector;
    } else if (!target && base.sender && typeof record?.pickProof === "string" && record.pickProof.length === 43) {
      const expected = pickProof((await settings(workspace)).jwtKey, workspace, roomId, event.sender, message);
      const supplied = Buffer.from(record.pickProof);
      if (supplied.length === expected.length && timingSafeEqual(supplied, Buffer.from(expected))) message.picked = true;
    }
    return target ? { ...base, type: "edit", target, message } : { ...base, type: "message", message };
  }

  async function powerLevels(workspace: string, roomId: string, members: ProviderMember[]) {
    const serviceId = await matrixId(workspace, service(workspace));
    const current = await call<{ users?: Record<string, number> }>(workspace, service(workspace), "GET", `${room(roomId)}/state/m.room.power_levels/`);
    // Earlier room versions list the creator explicitly. Newer rooms give the creator power implicitly.
    const users: Record<string, number> = {};
    if (current.users && Object.hasOwn(current.users, serviceId)) users[serviceId] = current.users[serviceId];
    for (const member of members) {
      const level = levelOf(member.role);
      if (level) users[await matrixId(workspace, person(workspace, member.user))] = level;
    }
    const same = JSON.stringify(Object.entries(current.users ?? {}).sort()) === JSON.stringify(Object.entries(users).sort());
    if (!same) await call(workspace, service(workspace), "PUT", `${room(roomId)}/state/m.room.power_levels/`, { ...current, users });
  }

  const provider: ChatProvider = {
    async state(workspace): Promise<ProviderState> {
      const found = await settingsOf(workspace).catch(() => undefined);
      if (!found?.url || !found.jwtKey) return { configured: false, ready: false, reason: "No message server is set for Chat in this organization." };
      try {
        const { MatrixHttpApi, TypedEventEmitter, Method } = await sdk();
        const http = new MatrixHttpApi(new TypedEventEmitter(), { baseUrl: found.url, prefix: "", onlyData: true });
        await http.request(Method.Get, "/_matrix/client/versions", undefined, undefined, waiting(within(5_000)));
        const about = await http.request<{ server?: { name?: string; version?: string } }>(Method.Get, "/_matrix/federation/v1/version", undefined, undefined, waiting(within(5_000)))
          .catch(() => ({ server: undefined }));
        await session(workspace, service(workspace));
        return { configured: true, ready: true, ...(about.server?.name ? { server: about.server.name } : {}), ...(about.server?.version ? { version: about.server.version } : {}) };
      } catch (error) {
        return { configured: true, ready: false, reason: error instanceof WorkspaceError ? error.message : "The message server does not answer." };
      }
    },
    async createRoom(workspace, conversation, members) {
      await session(workspace, service(workspace));
      const answer = await call<{ room_id: string }>(workspace, service(workspace), "POST", "/createRoom", {
        preset: "private_chat", visibility: "private", ...(conversation.name ? { name: conversation.name } : {}),
        ...(conversation.description ? { topic: conversation.description } : {}), is_direct: conversation.kind === "direct",
        initial_state: [
          { type: "m.room.history_visibility", state_key: "", content: { history_visibility: "joined" } },
          { type: "m.room.guest_access", state_key: "", content: { guest_access: "forbidden" } },
          { type: "org.openworkspace.conversation", state_key: "", content: { id: conversation.id, kind: conversation.kind } },
        ],
        power_level_content_override: { users_default: 0, events_default: 0, state_default: 50, invite: 50, kick: 50, ban: 50, redact: 50 },
      });
      await provider.setMembers(workspace, answer.room_id, members);
      return answer.room_id;
    },
    async setMembers(workspace, roomId, members) {
      const serviceId = await matrixId(workspace, service(workspace));
      const joined = Object.keys((await call<{ joined: Record<string, unknown> }>(workspace, service(workspace), "GET", `${room(roomId)}/joined_members`)).joined);
      const wanted = new Map<string, ProviderMember>();
      for (const member of members) wanted.set(await ensure(workspace, member), member);
      // Power first for those who stay, so that nobody removed holds power over the room while it changes.
      await powerLevels(workspace, roomId, members);
      for (const id of joined) {
        if (id !== serviceId && !wanted.has(id)) await call(workspace, service(workspace), "POST", `${room(roomId)}/kick`, { user_id: id, reason: "No longer a member in the workspace." });
      }
      for (const [id, member] of wanted) {
        if (joined.includes(id)) continue;
        await call(workspace, service(workspace), "POST", `${room(roomId)}/invite`, { user_id: id });
        await call(workspace, person(workspace, member.user), "POST", `/join/${encodeURIComponent(roomId)}`, {});
      }
    },
    async setRoom(workspace, roomId, details) {
      if (details.name !== undefined) await call(workspace, service(workspace), "PUT", `${room(roomId)}/state/m.room.name/`, { name: details.name });
      if (details.description !== undefined) await call(workspace, service(workspace), "PUT", `${room(roomId)}/state/m.room.topic/`, { topic: details.description });
    },
    async send(workspace, roomId, sender, message, transaction, authorize) {
      const mentionIds = await Promise.all(mentionedPeople(message.mentions).map((user) => matrixId(workspace, person(workspace, user))));
      const subject = message.app ? service(workspace) : person(workspace, sender);
      const proof = message.picked && !message.app
        ? pickProof((await settings(workspace)).jwtKey, workspace, roomId, await matrixId(workspace, subject), message) : undefined;
      const audience = message.audience
        ? audienceProof((await settings(workspace)).jwtKey, workspace, roomId, await matrixId(workspace, subject), message.id, message.audience) : undefined;
      const shared = message.shared && Object.keys(message.shared).length
        ? sharedProof((await settings(workspace)).jwtKey, workspace, roomId, await matrixId(workspace, subject), message.id, message.shared) : undefined;
      const answer = await call<{ event_id: string }>(workspace, subject, "PUT",
        `${room(roomId)}/send/m.room.message/${encodeURIComponent(transaction)}`, contentOf(message, mentionIds, proof, audience, shared), undefined, { authorize });
      // A concurrent retry can get the first writer's event id even when it sent different content.
      const written = (await provider.read(workspace, roomId, [answer.event_id])).get(answer.event_id);
      if (written?.type !== "message" || written.room !== roomId) throw new WorkspaceError("conflict", "The sent message is no longer available.");
      return written;
    },
    async edit(workspace, roomId, sender, target, message, transaction, authorize) {
      const mentionIds = await Promise.all(mentionedPeople(message.mentions).map((user) => matrixId(workspace, person(workspace, user))));
      const { "m.relates_to": _thread, ...replacement } = contentOf(message, mentionIds) as Record<string, unknown>;
      const subject = message.app ? service(workspace) : person(workspace, sender);
      const answer = await call<{ event_id: string }>(workspace, subject, "PUT", `${room(roomId)}/send/m.room.message/${encodeURIComponent(transaction)}`, {
        msgtype: "m.text", body: `* ${message.text}`, "m.new_content": replacement, "m.relates_to": { rel_type: "m.replace", event_id: target },
      }, undefined, { authorize });
      const at = Date.now();
      // A retention worker may have already settled this transaction and redacted it.
      cache.delete(`${workspace}\u0000${answer.event_id}`);
      return { eventId: answer.event_id, at };
    },
    async react(workspace, roomId, user, target, emoji, transaction) {
      const answer = await call<{ event_id: string }>(workspace, person(workspace, user), "PUT", `${room(roomId)}/send/m.reaction/${encodeURIComponent(transaction)}`,
        { "m.relates_to": { rel_type: "m.annotation", event_id: target, key: emoji } });
      return { eventId: answer.event_id, at: Date.now() };
    },
    async settleEdit(workspace, roomId, sender, target, transaction) {
      // Matrix makes a PUT idempotent on (device, endpoint, transaction). If an edit was interrupted before Matrix
      // accepted it, this harmless replacement takes its place. A delayed writer therefore cannot add text after cleanup.
      const subject = transaction.startsWith("app-edit-") ? service(workspace) : person(workspace, sender);
      const answer = await call<{ event_id: string }>(workspace, subject, "PUT",
        `${room(roomId)}/send/m.room.message/${encodeURIComponent(transaction)}`, {
          msgtype: "m.notice", body: "", "m.new_content": { msgtype: "m.notice", body: "" },
          "m.relates_to": { rel_type: "m.replace", event_id: target },
        });
      return answer.event_id;
    },
    async edits(workspace, roomId, target) {
      const ids = new Set<string>();
      const cursors = new Set<string>();
      let from: string | undefined;
      do {
        const page: { chunk: { event_id: string }[]; next_batch?: string } =
          await call(workspace, service(workspace), "GET", `${room(roomId)}/relations/${encodeURIComponent(target)}/m.replace`,
            undefined, { limit: "100", ...(from ? { from } : {}) }, { prefix: "/_matrix/client/v1" });
        for (const event of page.chunk) ids.add(event.event_id);
        from = page.next_batch;
        if (from && cursors.has(from)) throw new WorkspaceError("unavailable", "Chat's message server repeated its edit history page.");
        if (from) cursors.add(from);
      } while (from);
      return [...ids];
    },
    async putMedia(workspace, sender, media) {
      const response = await raw(workspace, person(workspace, sender), `/_matrix/media/v3/upload?filename=${encodeURIComponent(media.name)}`,
        { method: "POST", headers: { "Content-Type": media.mediaType }, body: media.bytes });
      if (response.status === 413) throw new WorkspaceError("invalid_input", "The recording is larger than Chat's message server takes.");
      const answer = response.ok ? await response.json().catch(() => undefined) as { content_uri?: unknown } | undefined : undefined;
      if (typeof answer?.content_uri !== "string") throw new WorkspaceError("unavailable", "Chat's message server did not keep the recording. Try again in a moment.");
      return answer.content_uri;
    },
    async media(workspace, media) {
      const found = /^mxc:\/\/([^/?#]+)\/([^/?#]+)$/.exec(media);
      if (!found) return undefined;
      const place = `${encodeURIComponent(found[1])}/${encodeURIComponent(found[2])}`;
      // The authenticated address of Matrix 1.11 first; a homeserver from before it answers the earlier one.
      for (const path of [`/_matrix/client/v1/media/download/${place}`, `/_matrix/media/v3/download/${place}`]) {
        const response = await raw(workspace, service(workspace), path, { method: "GET" });
        if (response.ok) {
          const mediaType = response.headers.get("content-type") ?? undefined;
          return { bytes: new Uint8Array(await response.arrayBuffer()), ...(mediaType ? { mediaType } : {}) };
        }
        await response.arrayBuffer().catch(() => undefined);
        if (response.status !== 404) throw new WorkspaceError("unavailable", "Chat's message server did not give the recording. Try again in a moment.");
      }
      return undefined;
    },
    async transcript(workspace, roomId, target, transcript, transaction) {
      const answer = await call<{ event_id: string }>(workspace, service(workspace), "PUT", `${room(roomId)}/send/m.room.message/${encodeURIComponent(transaction)}`, {
        msgtype: "m.notice", body: transcript.text, "m.relates_to": { rel_type: TRANSCRIPT, event_id: target },
        [RECORD]: { id: transcript.id, ...(transcript.language ? { language: transcript.language } : {}) },
      });
      const at = Date.now();
      remember(`${workspace}\u0000${answer.event_id}`, {
        room: roomId, eventId: answer.event_id, at, type: "transcript", target, ...(transcript.language ? { language: transcript.language } : {}),
        message: { id: transcript.id, text: transcript.text, mentions: [], everyone: false, files: [] },
      });
      return { eventId: answer.event_id, at };
    },
    async redact(workspace, roomId, target, reason, authorize, decision) {
      if (decision) reason = removalReason(decision);
      // The service account removes what the workspace decided may be removed: an author's own, or a manager's choice.
      await call(workspace, service(workspace), "PUT", `${room(roomId)}/redact/${encodeURIComponent(target)}/${encodeURIComponent(`r-${target}`)}`, reason ? { reason } : {}, undefined, { authorize })
        .catch((error: unknown) => { if (statusOf(error) !== 404 || errcodeOf(error) !== "M_NOT_FOUND") throw error; });
      cache.delete(`${workspace}\u0000${target}`);
    },
    async read(workspace, roomId, eventIds) {
      const found = new Map<string, ProviderEvent>();
      const missing = eventIds.filter((id) => {
        const cached = cache.get(`${workspace}\u0000${id}`);
        if (cached) found.set(id, cached);
        return cached === undefined;
      });
      // A few at a time: a page of a timeline asks for some dozens.
      for (let start = 0; start < missing.length; start += 16) {
        await Promise.all(missing.slice(start, start + 16).map(async (id) => {
          try {
            const event = await call<MatrixEventJson>(workspace, service(workspace), "GET", `${room(roomId)}/event/${encodeURIComponent(id)}`);
            const read = await eventOf(workspace, roomId, event) ?? null;
            remember(`${workspace}\u0000${id}`, read);
            if (read) found.set(id, read);
          } catch (error) {
            if (statusOf(error) === 404 || statusOf(error) === 403) return;
            throw error;
          }
        }));
      }
      return found;
    },
    async search(workspace, rooms, term, next) {
      if (!rooms.length || !term.trim()) return { hits: [] };
      const answer = await call<{ search_categories: { room_events: { results?: { result: MatrixEventJson }[]; next_batch?: string } } }>(
        workspace, service(workspace), "POST", "/search",
        { search_categories: { room_events: { search_term: term, keys: ["content.body"], order_by: "recent", filter: { rooms, limit: 50 } } } },
        next ? { next_batch: next } : undefined);
      const events = answer.search_categories.room_events;
      return {
        hits: (events.results ?? []).map(({ result }) => ({ room: result.room_id ?? "", eventId: result.event_id })).filter((hit) => hit.room),
        ...(events.next_batch ? { next: events.next_batch } : {}),
      };
    },
    async revoke(workspace, user) {
      const subject = person(workspace, user);
      try {
        await call(workspace, subject, "POST", "/logout/all", {});
      } catch (error) {
        // Organizations without a provider have no Chat session to revoke. Configured provider failures must be retried by the event queue.
        if (!(error instanceof WorkspaceError && error.code === "not_configured")) throw error;
      } finally {
        sessions.delete(`${workspace}\u0000${subject}`);
      }
    },
    async sync(workspace, since, timeoutMs, signal) {
      const filter = {
        room: { timeline: { limit: since ? 200 : 0 }, state: { lazy_load_members: true, types: [] }, ephemeral: { not_types: ["*"] }, account_data: { not_types: ["*"] } },
        presence: { not_types: ["*"] }, account_data: { not_types: ["*"] },
      };
      const query: Record<string, string> = { timeout: String(since ? timeoutMs : 0), filter: JSON.stringify(filter), ...(since ? { since } : {}) };
      const answer = await call<{ next_batch: string; rooms?: { join?: Record<string, { timeline?: RoomTimeline<MatrixEventJson> }> } }>(
        workspace, service(workspace), "GET", "/sync", undefined, query, { waitMs: timeoutMs + WAIT_MS, ...(signal ? { abortSignal: signal } : {}) });
      const events: ProviderEvent[] = [];
      for (const [roomId, joined] of Object.entries(answer.rooms?.join ?? {})) {
        const timeline = await roomTimeline(since, joined.timeline ?? {}, (from, to) =>
          call<HistoryPage<MatrixEventJson>>(workspace, service(workspace), "GET", `${room(roomId)}/messages`, undefined,
            { dir: "b", from, to, limit: "200" }, { abortSignal: signal }));
        for (const event of timeline) {
          const read = await eventOf(workspace, roomId, event);
          if (read) events.push(read);
        }
      }
      return { events, next: answer.next_batch };
    },
    async close() {
      sessions.clear();
      cache.clear();
    },
  };
  return provider;
}
