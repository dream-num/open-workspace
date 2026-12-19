import type { JsonSchema } from "./capability.ts";
import { taskStates, type TaskState } from "./task.ts";

/** Headers as received by the HTTP server. Names are case-insensitive and repeated values may be arrays. */
export interface PlatformDelivery {
  headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  rawBody: string;
  /** Query parameters as received by the HTTP server, for platforms whose signature or verification lives in the URL (WeCom). */
  query?: Readonly<Record<string, string | readonly string[] | undefined>>;
  /** HTTP method when relevant (for example GET for WeCom callback URL verification). Absent defaults to POST. */
  method?: string;
}

/** The platform's statement of who spoke, never a workspace identity. It only selects a link established
 * by signing in (AGP-060). Nothing else the platform says about the speaker or their access is trusted. */
export interface PlatformSpeaker {
  platform: string;
  /** The speaker's own team on the platform, never an Open Workspace organization. */
  workspace: string;
  user: string;
}

/** A signed-in account's confirmed link to an outside speaker in one organization. Times are Unix milliseconds. */
export interface PlatformLink {
  organization: string;
  speaker: PlatformSpeaker;
  account: string;
  linkedAt: number;
  lastUsedAt?: number;
  revokedAt?: number;
}

export interface PlatformMention {
  /** The platform id of the installation where the caller claims this deliveryId. */
  installation: string;
  speaker: PlatformSpeaker;
  text: string;
  conversation: string;
  thread?: string;
  deliveryId: string;
  /** Unix milliseconds when the original message was sent. */
  sentAt: number;
  /** Written to the bot directly, in a conversation of the speaker and the bot alone, where the platform says so. */
  directMessage?: boolean;
  /** The platform could not place the speaker inside the installation, as a direct message from someone of none of
   * its servers: taken from a linked speaker alone, and nobody else is invited to link. */
  outside?: boolean;
}

/** Ignored delivery codes are for logs and counters, never shown to a person. */
export const platformIgnoreReasons = ["unreadable", "not_a_mention", "from_a_bot", "edited", "incomplete", "outside_installation", "not_linked", "not_a_member"] as const;
export type PlatformIgnoreReason = (typeof platformIgnoreReasons)[number];

/** Explicit Good/Bad feedback received from a chat platform reaction or interactive action button (BP69 X.3). */
export interface PlatformFeedback {
  /** Platform installation identifier (e.g. Slack team_id). */
  installation: string;
  /** Platform delivery / deduplication identifier. */
  deliveryId: string;
  /** Platform conversation/channel identifier. */
  conversation: string;
  /** Platform message timestamp or message ID of the AI output being rated. */
  platformMessageId: string;
  /** Platform statement of who reacted or clicked — resolved strictly via confirmed PlatformLink (AGP-060). */
  speaker: PlatformSpeaker;
  /** Explicit verdict mapped from reaction or button click. */
  verdict: "good" | "bad";
  /** Optional raw reaction name or action ID for diagnostics. */
  rawReaction?: string;
}

/** Explicit one-click stance kinds offered on chat platform proposal messages (Z.17 E.15, BP90). */
export const platformStanceKinds = ["agree", "disagree", "agree_with_conditions", "question"] as const;
export type PlatformStanceKind = (typeof platformStanceKinds)[number];

/** Standard 4-button definition shared by every chat platform connector builder (Z.17 E.15, BP90). */
export const PLATFORM_STANCE_BUTTONS: readonly { stance: PlatformStanceKind; actionId: string; label: string }[] = [
  { stance: "agree", actionId: "ow_stance_agree", label: "Agree" },
  { stance: "disagree", actionId: "ow_stance_disagree", label: "Disagree" },
  { stance: "agree_with_conditions", actionId: "ow_stance_agree_with_conditions", label: "Agree with conditions" },
  { stance: "question", actionId: "ow_stance_question", label: "Question" },
];

/** Input handed to a chat platform connector to render a proposal with four non-voting stance buttons. */
export interface PlatformStanceProposalPrompt {
  decisionId: string;
  optionId: string;
  optionVersion: number;
  proposalId?: string;
  question: string;
  optionTitle: string;
  optionSummary?: string;
  /** Resolved decider name(s) shown in the mandatory non-voting footer. */
  deciderName: string;
  /** Optional HTTPS base URL for platforms whose ActionCard buttons open a callback URL. */
  actionBaseUrl?: string;
}

/** Explicit non-voting footer shown on every chat platform proposal card (Z.17 E.15). */
export function platformStanceFooter(deciderName: string): string {
  const label = deciderName.trim() || "the designated decider";
  return `Stances inform the decision; ${label} decides`;
}

/** Compact encoded stance action payload carried inside a button value / callback key. */
export interface PlatformStancePayload {
  decisionId: string;
  optionId: string;
  optionVersion: number;
  proposalId?: string;
  stance: PlatformStanceKind;
  conditionText?: string;
  questionText?: string;
}

export function encodePlatformStanceValue(payload: PlatformStancePayload): string {
  return JSON.stringify({
    k: "ow_stance",
    d: payload.decisionId,
    o: payload.optionId,
    v: payload.optionVersion,
    ...(payload.proposalId ? { p: payload.proposalId } : {}),
    s: payload.stance,
    ...(payload.conditionText ? { c: payload.conditionText } : {}),
    ...(payload.questionText ? { q: payload.questionText } : {}),
  });
}

const COMPACT_STANCE_ENCODE: Readonly<Record<PlatformStanceKind, string>> = {
  agree: "a",
  disagree: "d",
  agree_with_conditions: "c",
  question: "q",
};
const COMPACT_STANCE_DECODE: Readonly<Record<string, PlatformStanceKind>> = {
  a: "agree",
  d: "disagree",
  c: "agree_with_conditions",
  q: "question",
  agree: "agree",
  disagree: "disagree",
  agree_with_conditions: "agree_with_conditions",
  question: "question",
};
const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const BASE64URL_INDEX: Readonly<Record<string, number>> = Object.fromEntries(
  [...BASE64URL_ALPHABET].map((ch, idx) => [ch, idx]),
);
const UUID_RE = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/i;
const COMPACT_PREFIX_TAGS: readonly [prefix: string, tag: string][] = [
  ["dec-", "!d"],
  ["opt-", "!o"],
  ["sp-", "!p"],
];

function encodeUuidBase64Url(uuid: string): string | undefined {
  const match = UUID_RE.exec(uuid);
  if (!match) return undefined;
  const hex = match[1]! + match[2]! + match[3]! + match[4]! + match[5]!;
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  let out = "";
  for (let i = 0; i < 16; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < 16 ? bytes[i + 1]! : 0;
    const b2 = i + 2 < 16 ? bytes[i + 2]! : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64URL_ALPHABET[(triple >> 18) & 0x3f];
    out += BASE64URL_ALPHABET[(triple >> 12) & 0x3f];
    if (i + 1 < 16) out += BASE64URL_ALPHABET[(triple >> 6) & 0x3f];
    if (i + 2 < 16) out += BASE64URL_ALPHABET[triple & 0x3f];
  }
  return out;
}

function decodeUuidBase64Url(encoded: string): string | undefined {
  if (encoded.length !== 22) return undefined;
  const bytes = new Uint8Array(16);
  let byteIdx = 0;
  for (let i = 0; i < 22; i += 4) {
    const c0 = BASE64URL_INDEX[encoded[i]!];
    const c1 = BASE64URL_INDEX[encoded[i + 1]!];
    const c2 = i + 2 < 22 ? BASE64URL_INDEX[encoded[i + 2]!] : 0;
    const c3 = i + 3 < 22 ? BASE64URL_INDEX[encoded[i + 3]!] : 0;
    if (c0 === undefined || c1 === undefined || c2 === undefined || c3 === undefined) return undefined;
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (byteIdx < 16) bytes[byteIdx++] = (triple >> 16) & 0xff;
    if (byteIdx < 16 && i + 2 < 22) bytes[byteIdx++] = (triple >> 8) & 0xff;
    if (byteIdx < 16 && i + 3 < 22) bytes[byteIdx++] = triple & 0xff;
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function compactStanceId(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("|") || /[\r\n\0]/.test(trimmed)) {
    throw new Error("Invalid stance identifier for compact key encoding.");
  }
  const direct = encodeUuidBase64Url(trimmed);
  if (direct) return `!${direct}`;
  for (const [prefix, tag] of COMPACT_PREFIX_TAGS) {
    if (trimmed.startsWith(prefix)) {
      const rest = encodeUuidBase64Url(trimmed.slice(prefix.length));
      if (rest) return `${tag}${rest}`;
    }
  }
  if (trimmed.startsWith("!")) {
    throw new Error("Invalid stance identifier prefix.");
  }
  return trimmed;
}

function expandStanceId(token: string): string | undefined {
  if (!token || token.includes("|") || /[\r\n\0]/.test(token)) return undefined;
  if (!token.startsWith("!")) return token;
  if (token.length === 23) return decodeUuidBase64Url(token.slice(1));
  for (const [prefix, tag] of COMPACT_PREFIX_TAGS) {
    if (token.startsWith(tag) && token.length === tag.length + 22) {
      const decoded = decodeUuidBase64Url(token.slice(tag.length));
      return decoded ? `${prefix}${decoded}` : undefined;
    }
  }
  return undefined;
}

/**
 * Compact delimiter-encoded form for platforms with tight custom_id/event_key length limits
 * (Discord 100 chars, WeCom 128 bytes). Encodes UUIDs as 22-char base64url + 1-char stance code
 * so even full `dec-<uuid>` + `opt-<uuid>` + `sp-<uuid>` payloads fit cleanly under 90 chars.
 */
export function encodeCompactStanceKey(
  payload: Pick<PlatformStancePayload, "decisionId" | "optionId" | "optionVersion" | "proposalId" | "stance">,
): string {
  if (!Number.isInteger(payload.optionVersion) || payload.optionVersion < 1) {
    throw new Error("Invalid optionVersion for compact stance key.");
  }
  const stanceCode = COMPACT_STANCE_ENCODE[payload.stance];
  if (!stanceCode) throw new Error(`Unsupported stance kind: ${String(payload.stance)}`);
  const parts = [
    "ow_s",
    stanceCode,
    compactStanceId(payload.decisionId),
    compactStanceId(payload.optionId),
    String(payload.optionVersion),
  ];
  if (payload.proposalId !== undefined) parts.push(compactStanceId(payload.proposalId));
  return parts.join("|");
}

export function decodePlatformStanceValue(raw: unknown): PlatformStancePayload | undefined {
  let obj: Record<string, unknown> | undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("ow_s|") || trimmed.startsWith("ow_stance|")) {
      const parts = trimmed.split("|");
      if (parts.length !== 5 && parts.length !== 6) return undefined;
      const [, stanceToken, rawDec, rawOpt, verRaw, rawProp] = parts;
      const stance = stanceToken ? COMPACT_STANCE_DECODE[stanceToken] : undefined;
      const decisionId = rawDec ? expandStanceId(rawDec) : undefined;
      const optionId = rawOpt ? expandStanceId(rawOpt) : undefined;
      const proposalId = rawProp !== undefined ? expandStanceId(rawProp) : undefined;
      const optionVersion = /^\d+$/.test(verRaw ?? "") ? Number(verRaw) : NaN;
      if (
        stance &&
        decisionId &&
        optionId &&
        Number.isInteger(optionVersion) &&
        optionVersion >= 1 &&
        (rawProp === undefined || proposalId !== undefined)
      ) {
        return {
          decisionId,
          optionId,
          optionVersion,
          ...(proposalId ? { proposalId } : {}),
          stance,
        };
      }
      return undefined;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  }
  // Strictly require the explicit `k: "ow_stance"` marker so unrelated card payloads can never spoof stances.
  if (!obj || obj.k !== "ow_stance") return undefined;
  const decisionId = typeof obj.d === "string" ? obj.d : typeof obj.decisionId === "string" ? obj.decisionId : "";
  const optionId = typeof obj.o === "string" ? obj.o : typeof obj.optionId === "string" ? obj.optionId : "";
  const verRaw = obj.v ?? obj.optionVersion;
  const optionVersion = typeof verRaw === "number" ? verRaw : typeof verRaw === "string" ? Number(verRaw) : NaN;
  const stanceRaw = typeof obj.s === "string" ? obj.s : typeof obj.stance === "string" ? obj.stance : "";
  const proposalId = typeof obj.p === "string" ? obj.p : typeof obj.proposalId === "string" ? obj.proposalId : undefined;
  const conditionText = typeof obj.c === "string" ? obj.c : typeof obj.conditionText === "string" ? obj.conditionText : undefined;
  const questionText = typeof obj.q === "string" ? obj.q : typeof obj.questionText === "string" ? obj.questionText : undefined;
  if (
    !decisionId.trim() ||
    !optionId.trim() ||
    !Number.isInteger(optionVersion) ||
    optionVersion < 1 ||
    !(platformStanceKinds as readonly string[]).includes(stanceRaw)
  ) {
    return undefined;
  }
  return {
    decisionId: decisionId.trim(),
    optionId: optionId.trim(),
    optionVersion,
    ...(proposalId?.trim() ? { proposalId: proposalId.trim() } : {}),
    stance: stanceRaw as PlatformStanceKind,
    ...(conditionText?.trim() ? { conditionText: conditionText.trim() } : {}),
    ...(questionText?.trim() ? { questionText: questionText.trim() } : {}),
  };
}

/** Explicit one-click decision stance received from a chat platform interactive button (Z.17 E.15, BP90). */
export interface PlatformStanceAction {
  /** Platform installation identifier (e.g. Slack team_id). */
  installation: string;
  /** Platform delivery / deduplication identifier. */
  deliveryId: string;
  /** Platform conversation/channel identifier. */
  conversation: string;
  /** Platform message timestamp or message ID carrying the proposal buttons. */
  platformMessageId: string;
  /** Platform statement of who clicked — resolved strictly via confirmed PlatformLink (AGP-060). */
  speaker: PlatformSpeaker;
  decisionId: string;
  optionId: string;
  optionVersion: number;
  proposalId?: string;
  stance: PlatformStanceKind;
  conditionText?: string;
  questionText?: string;
  rawActionId?: string;
}

export type PlatformEvent =
  | { kind: "challenge"; challenge: string }
  | { kind: "mention"; mention: PlatformMention }
  | { kind: "feedback"; feedback: PlatformFeedback }
  | { kind: "stance"; stance: PlatformStanceAction }
  | { kind: "ignored"; reason: PlatformIgnoreReason };

export interface PlatformSupport {
  identify: boolean;
  privateReplies: boolean;
  threads: boolean;
  editAnswer: boolean;
  states: boolean;
  directMessages: boolean;
  files: boolean;
  links: boolean;
}

export interface PlatformReplyTarget {
  conversation: string;
  /** The workspace-generated account or task link included in the literal notice, never a URL from agent output. */
  actionUrl?: string;
  thread?: string;
  directMessage?: boolean;
  /** In a recipient-only message, this identifies the person's agent within the installing app's message. */
  personalAgent?: { name: string; image?: string };
  /** Explicit AI interaction disclosure attached to secretary/bot replies (BP65 Requirement W.1). */
  aiDisclosure?: { label?: string; agentName?: string; locale?: string };
}

export interface PlatformAnswer extends PlatformReplyTarget {
  text: string;
  /** Render each HTTPS link after the answer text, in order, with its literal label. */
  links?: { text: string; url: string }[];
  /** Platform file ids to include with the reply. */
  files?: readonly string[];
}

export interface PlatformState {
  state: TaskState;
  /** Text resolved by the caller in the language that applies to this reply. */
  text: string;
}

/** The caller adds credentials and sends the request. `pending` is never sent: where a platform sends a message in two
 * steps, it is what the connector's `next` builds the second request from, kept with the first. */
export type PlatformRequest =
  | { kind: "request"; method: string; url: string; authorization: "bearer"; headers: Record<string, string>; body: string; pending?: string }
  | { kind: "unsupported"; feature: keyof PlatformSupport };

export interface PlatformResponse {
  status: number;
  body: string;
}

/** `missing_permission`: the app was not granted a scope or permission the request needs (Slack's missing_scope).
 * `unavailable` is the platform saying it cannot answer now (a busy dependency, a precondition of concurrent
 * changes): the request is tried again later, as a rate limit is, without a wait the platform named. */
export const platformSendFailures = ["rate_limited", "not_in_conversation", "revoked", "missing_permission", "unknown", "unavailable"] as const;
export type PlatformFailure = { failed: (typeof platformSendFailures)[number] };
export type PlatformSent = { message: string } | PlatformFailure;
export type PlatformIdentified = { botUserId: string; installation?: string } | PlatformFailure;

/** The one request that carries the installation's stored credentials themselves, where a platform issues its
 * bearer in exchange for them. The caller sends it at once and never queues, stores or logs it. */
export interface PlatformCredentialRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}
/** The bearer for later requests and the seconds it stays valid, counted from the platform's answer. */
export type PlatformBearer = { bearer: string; expiresIn: number } | PlatformFailure;

export type PlatformPrivateMessage = {
  /** The original provider message at the root of this reply. */
  thread?: string;
  installation: string;
  conversation: string;
  message: string;
  text: string;
  sentAt: number;
} & ({ change?: undefined; speaker: PlatformSpeaker } | { change: "edit"; sequence: number; speaker: PlatformSpeaker }
  | { change: "remove"; sequence: number });

export interface PlatformManifestOptions {
  /** Explicit administrator consent for receiving private-channel posts in individually paired rooms. */
  privateChannelMessages?: boolean;
  appName: string;
  /** The installation's id once it is known: a platform whose app configuration names the app's own id (Teams'
   * bot id) writes it from this. Absent where it is not known yet (`installationFrom`). */
  installation?: string;
  /** The installation's last change in Unix milliseconds, which only grows: a platform whose app configuration has a
   * version that must rise with each change (Teams' app) derives it from this. */
  revision?: number;
  /** Absent while the installation's id is not known yet (`installationFrom`): the configuration is then written
   * without the address, which the administrator copies once it is. */
  requestUrl?: string;
}

/** One value an installation keeps for a platform, under the id its connector gives it. A secret is kept in the
 * secret store and never answered. A value that is not secret, such as an app's public id, is shown again. */
export interface PlatformCredentialField {
  id: string;
  secret: boolean;
}
/** The values of the fields a connector declared, by id. A field that was not entered yet is absent. */
export type PlatformCredentials = Readonly<Record<string, string>>;

/** One step of reading the keys a platform publishes for what it signs: the next public HTTPS address to read with
 * GET, or the keys to hand to `verify` and the seconds they may be kept, or a failure when an answer is not usable. */
export type PlatformKeyStep = { read: string } | { keys: string; keepFor: number } | PlatformFailure;

export interface ChatPlatformConnector {
  readonly platform: string;
  readonly supports: Readonly<PlatformSupport>;
  /** What an installation keeps for this platform, in the order its setup asks for it. The caller keeps each
   * under its id and hands back exactly these, and an installation is ready once every one is there. */
  readonly credentials: readonly PlatformCredentialField[];
  /** The ids among them that requests are sent with: the one credential that is itself the bearer, or those
   * `authorize` exchanges for one. A change to them identifies the bot again, and `revoked` is said of them alone. */
  readonly sendsWith: readonly string[];
  /** False where the platform's statement of who spoke does not cover the message it came with: Bot Framework's
   * token binds the bot, its time and the service address, not the body, and DingTalk's HTTP mode signs the time of a
   * post alone, so a captured token or signature can carry another body naming another speaker. A mention there may
   * be read and answered, but every act of the speaker's agent that writes, sends or deletes waits for the person's own confirmation in the workspace (requirements-agent-permissions
   * 13.1 and section 11 items 27 and 28); an answer that used the person's data goes to them alone until they post
   * it. True where the statement is signed with the body (Slack, Feishu) or came over a connection the workspace
   * opened (Discord's Gateway). */
  readonly speakerSigned: boolean;
  /** Where present, the only origins a request that carries the bearer may be sent to; the caller refuses any other
   * before it adds the bearer. */
  readonly origins?: readonly string[];
  /** Origins that may receive the separate, administrator-approved private-channel bearer. */
  readonly privateOrigins?: readonly string[];
  /** Where present, the only origin of `authorize`'s exchange, checked apart from `origins`. */
  readonly exchangeOrigin?: string;
  /** Where the platform's own id of an installation is one of these credentials, its id: the administrator then
   * enters it once, as that credential, and a mention's `installation` is its value. Absent where the administrator
   * names the installation when creating it. The credential is not a secret, since it is part of an address. */
  readonly installationFrom?: string;
  /** The scheme of the Authorization header requests are sent with, `Bearer` where absent: Discord takes a bot token
   * as `Bot`. */
  readonly authorizationScheme?: string;
  /** Where a platform does not read Authorization at all: the header that carries the bearer as it is, with no
   * scheme (DingTalk's `x-acs-dingtalk-access-token`). Absent, the caller sends Authorization with
   * `authorizationScheme`. A request the connector builds names neither header. */
  readonly bearerHeader?: string;
  /** Where a platform carries the bearer in a URL query parameter instead of a header (WeCom's `access_token`).
   * Absent, the caller sends it in `bearerHeader` or `Authorization`. A request the connector builds never names this parameter. */
  readonly bearerQueryParam?: string;
  /** HTTP method used for setup verification challenges: `"POST"` by default, or `"GET"` for platforms such as WeCom. */
  readonly challengeMethod?: "GET" | "POST";
  /** How a setup verification challenge is answered over HTTP: JSON `{"challenge": …}` by default, or `"text"` for
   * plain text (WeCom's decrypted `echostr`). */
  readonly challengeFormat?: "json" | "text";
  /** Present where the platform signs what it delivers with keys it publishes, not with a credential (Bot
   * Framework's OpenID metadata, then the key set it names). Given the answers read so far, in order, it names the
   * next address to read or returns the keys. The caller reads them outside any transaction, keeps them for the
   * platform until they are older than `keepFor`, reads them again sooner when a delivery does not verify with keys
   * that are older than a few minutes, and hands them to `verify`. Without keys such a connector verifies nothing. */
  signingKeys?(answers: readonly PlatformResponse[]): PlatformKeyStep;
  /** Verify the original body with the installation's credentials and the caller's clock in Unix milliseconds,
   * and, for a connector with `signingKeys`, the keys they gave. Credentials that lack what the check needs verify
   * nothing. */
  verify(delivery: PlatformDelivery, credentials: PlatformCredentials, now: number, keys?: string): boolean | "forbidden";
  /** For a connector with `signingKeys`: whether the keys hold the one the delivery names. A refused delivery reads
   * the keys again only when they do not, so that refusals do not make the caller read them each time. */
  keyKnown?(delivery: PlatformDelivery, keys: string): boolean;
  /** Present where a platform encrypts what it delivers. After verification it returns the delivery with its plain
   * body, which deliveryId, read and the registry's installation then take, or nothing when the credentials do
   * not open it. A connector without it is given the delivery as it arrived. */
  open?(delivery: PlatformDelivery, credentials: PlatformCredentials): PlatformDelivery | undefined;
  /** Present where the platform's signature covers its time and not the body (DingTalk signs its timestamp alone).
   * After verification it returns an id of the signature, which the caller accepts with one delivery per
   * installation: a second delivery under the same signature makes nothing, whatever its body, so headers seen
   * elsewhere cannot carry another body. Nothing where the delivery has no signature to take. */
  signatureId?(delivery: PlatformDelivery): string | undefined;
  /** Present where an installation belongs to one organization of the platform that each delivery names but the
   * signature does not bind (DingTalk's `chatbotCorpId`). After verification it returns that organization, or nothing
   * where the delivery names none. The caller keeps the first one a verified delivery names with the installation and
   * refuses every delivery that names another. */
  tenant?(delivery: PlatformDelivery): string | undefined;
  /** After verification, use this id to claim a delivery once per installation. Challenges may have no id. */
  deliveryId(delivery: PlatformDelivery): string | undefined;
  /** The caller must verify this delivery before interpreting it or answering its challenge. */
  read(delivery: PlatformDelivery): PlatformEvent;
  /** Called only for a verified delivery to an installation with the optional private-channel profile. */
  privateMessage?(delivery: PlatformDelivery): PlatformPrivateMessage | undefined;
  /** Present where no credential is itself the bearer: the request that exchanges those of `sendsWith` for one,
   * or a failure while one of them is missing. Without it the single credential of `sendsWith` is the bearer. */
  authorize?(credentials: PlatformCredentials, profile?: "privateChannel"): PlatformCredentialRequest | PlatformFailure;
  /** Reads the answer to authorize. `revoked` means the credential no longer works, not only the bearer. */
  authorized?(response: PlatformResponse, profile?: "privateChannel"): PlatformBearer;
  /** `credentials` are the installation's credentials that are no secret, for a platform whose call names one of
   * them (DingTalk's robot code). Without them the request may be `unsupported`; `supports.identify` says whether the
   * platform identifies the bot at all. */
  identify(credentials?: PlatformCredentials): PlatformRequest;
  /** The caller also passes the request it sent, for a platform whose answer does not repeat the bot's id. */
  identified(response: PlatformResponse, request?: Extract<PlatformRequest, { kind: "request" }>): PlatformIdentified;
  /** Present where the platform does not prove the speaker with the message (`speakerSigned` false): the request that
   * asks whether the speaker is a member of the conversation, sent with the bearer before the mention is handed
   * over, and the reading of its answer. A speaker who is not a member makes nothing. */
  membership?(mention: PlatformMention): PlatformRequest;
  /** For such a connector: true where the conversation is the speaker's own by how the platform addresses it, with
   * nobody else in it (DingTalk's direct conversation with the robot, which is the speaker's userId). Nothing is
   * asked then. */
  ownConversation?(mention: PlatformMention): boolean;
  member?(response: PlatformResponse, mention: PlatformMention): boolean | PlatformFailure;
  /** Present where the platform offers no lookup and the bot's id follows from a credential that is no secret
   * (Teams' bot is `28:` and the app's id). `identify` then answers unsupported and is not sent: the caller
   * exchanges the credentials once with `authorize`, so that a refused secret is known when it is entered, as a
   * lookup would show it, and takes the id this returns. Nothing while that credential is missing. A bot named this
   * way counts as identified: `supports.identify` is true for such a connector. */
  bot?(credentials: PlatformCredentials): string | undefined;
  private(target: PlatformReplyTarget, speaker: PlatformSpeaker, text: string): PlatformRequest;
  /** Non-HTTPS links and links on a platform without link support return unsupported. */
  answer(reply: PlatformAnswer, messageId?: string): PlatformRequest;
  state(target: PlatformReplyTarget, shown: PlatformState, messageId?: string): PlatformRequest;
  /** The message id can be passed to a later edit. Platform error text stays inside the connector. The caller
   * also passes the request it sent, for a platform whose answer to an edit does not repeat the message's id. */
  sent(response: PlatformResponse, request?: Extract<PlatformRequest, { kind: "request" }>): PlatformSent;
  /** Present where a platform sends some messages in two steps, such as a private message that first opens the
   * conversation with the person (Discord's Create DM, Teams' Create Conversation): the answer to a request that carries `pending`, read into the request that
   * follows it, or a failure. The caller sends that one in its place and reads its answer with `sent`. */
  next?(response: PlatformResponse, request: Extract<PlatformRequest, { kind: "request" }>): Extract<PlatformRequest, { kind: "request" }> | PlatformFailure;
  manifest(options: PlatformManifestOptions): Record<string, unknown>;
}

const id = { type: "string", minLength: 1 };
const text = { type: "string" };
const flag = { type: "boolean" };
const headers = { type: "object", additionalProperties: text };
function object(properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema {
  return { type: "object", properties, required, additionalProperties: false };
}

export const platformDeliverySchema = object({
  headers: { type: "object", additionalProperties: { anyOf: [text, { type: "array", items: text }] } }, rawBody: text,
  query: { type: "object", additionalProperties: { anyOf: [text, { type: "array", items: text }] } }, method: text,
}, ["headers", "rawBody"]);
export const platformSpeakerSchema = object({ platform: id, workspace: id, user: id });
export const platformLinkSchema = object({
  organization: id, speaker: platformSpeakerSchema, account: id, linkedAt: { type: "integer" }, lastUsedAt: { type: "integer" }, revokedAt: { type: "integer" },
}, ["organization", "speaker", "account", "linkedAt"]);
export const platformIdentifiedSchema: JsonSchema = { oneOf: [object({ botUserId: id }), object({ failed: { enum: platformSendFailures } })] };
export const platformMentionSchema = object({
  installation: id, speaker: platformSpeakerSchema, text, conversation: id, thread: id, deliveryId: id, sentAt: { type: "integer" }, directMessage: flag, outside: flag,
}, ["installation", "speaker", "text", "conversation", "deliveryId", "sentAt"]);
export const platformEventSchema: JsonSchema = {
  oneOf: [
    object({ kind: { const: "challenge" }, challenge: id }),
    object({ kind: { const: "mention" }, mention: platformMentionSchema }),
    object({ kind: { const: "ignored" }, reason: { enum: platformIgnoreReasons } }),
  ],
};
const features = { identify: flag, privateReplies: flag, threads: flag, editAnswer: flag, states: flag, directMessages: flag, files: flag, links: flag } satisfies Record<keyof PlatformSupport, JsonSchema>;
export const platformSupportSchema = object(features);
const target = { conversation: id, thread: id, directMessage: flag, personalAgent: object({ name: id, image: id }, ["name"]) };
export const platformReplyTargetSchema = object(target, ["conversation"]);
export const platformAnswerLinksSchema = { type: "array", items: object({ text, url: id }) };
export const platformAnswerSchema = object({ ...target, text, links: platformAnswerLinksSchema, files: { type: "array", items: id } }, ["conversation", "text"]);
export const platformStateSchema = object({ state: { enum: taskStates }, text });
export const platformRequestSchema: JsonSchema = {
  oneOf: [
    object({ kind: { const: "request" }, method: id, url: id, authorization: { const: "bearer" }, headers, body: text, pending: text },
      ["kind", "method", "url", "authorization", "headers", "body"]),
    object({ kind: { const: "unsupported" }, feature: { enum: Object.keys(features) } }),
  ],
};
export const platformResponseSchema = object({ status: { type: "integer" }, body: text });
export const platformCredentialRequestSchema = object({ method: id, url: id, headers, body: text });
export const platformBearerSchema: JsonSchema = {
  oneOf: [object({ bearer: id, expiresIn: { type: "integer", minimum: 1 } }), object({ failed: { enum: platformSendFailures } })],
};
export const platformSentSchema: JsonSchema = { oneOf: [object({ message: id }), object({ failed: { enum: platformSendFailures } })] };
export const platformManifestOptionsSchema = object({ appName: id, installation: id, revision: { type: "integer" }, requestUrl: id, privateChannelMessages: flag }, ["appName"]);
export const platformCredentialFieldSchema = object({ id, secret: flag });

export const platformManifestSchema: JsonSchema = { type: "object" };
