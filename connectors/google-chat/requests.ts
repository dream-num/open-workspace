import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { defaultAiBadgeLabel } from "@open-workspace/core/ai-disclosure";
import type { PlatformAnswer, PlatformBearer, PlatformCredentialRequest, PlatformCredentials, PlatformFailure, PlatformIdentified, PlatformMention, PlatformReplyTarget, PlatformRequest, PlatformResponse, PlatformSent, PlatformSpeaker, PlatformState } from "@open-workspace/core/chat-platform";
import { assertionLife, chatApi, chatBotScope, privateSpaceScopes, tokenUrl } from "./hosts.ts";
import { entered, id, parsed, record, serviceAccount, spaceName, userName, within } from "./json.ts";
import { googleChatPlatform } from "./receive.ts";

type Sendable = Extract<PlatformRequest, { kind: "request" }>;
const json = { "content-type": "application/json; charset=utf-8" };
/** Google's alias for the calling app's own user ("users/app can be used as an alias for the calling app bot user"). */
export const appUser = "users/app";

/**
 * Google Chat reads a message's text as its own markup and documents no way to escape it: `<users/all>` mentions
 * everyone in the space and `<url|label>` makes a link. A zero-width space after each `<` keeps the text looking as
 * written while none of those forms is made. The emphasis markers (`*`, `_`, `~`, backquotes) still format.
 */
export const plain = (text: string) => text.replaceAll("<", "<\u200b");

/**
 * New Chat apps read a message's text as Markdown unless their configuration says otherwise, where `[label](address)`
 * would make a link that shows another address than it opens. Every message says it is written in Chat's own syntax,
 * whatever the app's setting ("Format messages": `markupSyntax` on a request overrides the app's default).
 */
export const chatSyntax = { markupSyntax: "MARKUP_SYNTAX_CHAT" } as const;

/** Each link is a button of its own under the text, whose label is plain text and whose action opens the address. */
function linkCards(links: PlatformAnswer["links"] = []) {
  if (!links.length) return [];
  // A button's label is one line.
  const buttons = links.map(link => ({ text: link.text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " "), onClick: { openLink: { url: link.url } } }));
  return [{ cardId: "links", card: { sections: [{ widgets: [{ buttonList: { buttons } }] }] } }];
}

function authorCard(agent: PlatformReplyTarget["personalAgent"], aiDisclosure?: PlatformReplyTarget["aiDisclosure"]) {
  const aiBadge = aiDisclosure ? (aiDisclosure.label?.trim() || defaultAiBadgeLabel(aiDisclosure.locale)) : undefined;
  const title = agent?.name ?? (aiDisclosure ? (aiDisclosure.agentName?.trim() || aiBadge) : undefined);
  if (!title) return [];
  return [{
    cardId: "agent",
    card: {
      header: {
        title,
        ...(aiBadge ? { subtitle: aiBadge } : {}),
        ...(agent?.image && { imageUrl: agent.image, imageAltText: agent.name }),
      },
    },
  }];
}

/** `spaces.messages.create` in the space, replying in the thread where there is one: the thread's name and the option to start one when it is gone. */
function create(space: string, thread: string | undefined, body: Record<string, unknown>): Sendable {
  const query = thread === undefined ? "" : "?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD";
  return { kind: "request", method: "POST", url: `${chatApi}/v1/${space}/messages${query}`, authorization: "bearer", headers: json,
    body: JSON.stringify({ ...body, ...(thread === undefined ? {} : { thread: { name: thread } }) }) };
}

/** A conversation is a space's name, and a thread is one of its threads. Anything else names no address of Google's. */
function placed(target: PlatformReplyTarget): { space: string; thread?: string } | undefined {
  if (typeof target?.conversation !== "string" || !spaceName.test(target.conversation)) return undefined;
  if (target.thread !== undefined && !within(target.conversation, "threads", target.thread)) return undefined;
  return { space: target.conversation, thread: target.thread };
}

function message(target: PlatformReplyTarget, text: string, links: PlatformAnswer["links"], messageId?: string): PlatformRequest {
  const at = placed(target);
  if (!at) return { kind: "unsupported", feature: target?.thread === undefined ? "states" : "threads" };
  const cardsV2 = [...authorCard(target.personalAgent, target.aiDisclosure), ...linkCards(links)];
  if (messageId !== undefined) {
    // `spaces.messages.patch` changes a message the app made: its text, and its buttons, which an earlier state did not have.
    if (!within(at.space, "messages", messageId)) return { kind: "unsupported", feature: "editAnswer" };
    // The syntax goes with the text, and not into the mask, which Google refuses.
    return { kind: "request", method: "PATCH", url: `${chatApi}/v1/${messageId}?updateMask=text,cardsV2`, authorization: "bearer", headers: json,
      body: JSON.stringify({ text: plain(text), ...chatSyntax, cardsV2 }) };
  }
  return create(at.space, at.thread, { text: plain(text), ...chatSyntax, ...(cardsV2.length ? { cardsV2 } : {}) });
}

/** The service account's private key, from the PEM Google writes into its JSON key file or from that file itself, whose address must be the one entered. */
function signingKey(credentials: PlatformCredentials): { email: string; key: KeyObject } | undefined {
  const email = entered(credentials, "serviceAccountEmail"), value = entered(credentials, "privateKey");
  if (!email || !serviceAccount.test(email) || !value) return undefined;
  let pem = value;
  if (value.startsWith("{")) {
    const file = parsed(value);
    if (!file || file.type !== "service_account" || file.client_email !== email || typeof file.private_key !== "string") return undefined;
    pem = file.private_key;
  }
  // A field of one line takes a PEM without its line breaks, and a JSON key file pasted into it keeps its own escapes.
  const body = pem.match(/-----BEGIN PRIVATE KEY-----([A-Za-z0-9+/=\s\\n]+)-----END PRIVATE KEY-----/)?.[1].replace(/\\n|\s/g, "");
  if (!body) return undefined;
  try {
    const key = createPrivateKey(`-----BEGIN PRIVATE KEY-----\n${body.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`);
    return key.asymmetricKeyType === "rsa" ? { email, key } : undefined;
  } catch {
    // A key that does not parse is not said back: its text is the secret.
    return undefined;
  }
}

export function googleChatRequests(now: () => number = Date.now) {
  return {
    /** Google Chat has no lookup of the app's own user. The app is `users/app` (`bot`), and the exchange proves the key. */
    identify: (): PlatformRequest => ({ kind: "unsupported", feature: "identify" }),

    /**
     * The service account's bearer for the Chat API, by the JWT bearer grant: an assertion of the account's address,
     * the normal app scope or the explicitly enabled event scopes, the token endpoint as its audience and an hour of life, signed with RS256 by its private
     * key, sent to Google's token endpoint. The key itself is never sent.
     */
    authorize(credentials: PlatformCredentials, profile?: "privateChannel"): PlatformCredentialRequest | PlatformFailure {
      const signer = signingKey(credentials);
      if (!signer) return { failed: "unknown" };
      const issued = Math.floor(now() / 1000);
      const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const unsigned = encode({ alg: "RS256", typ: "JWT" }) + "." + encode({ iss: signer.email, scope: profile ? privateSpaceScopes.join(" ") : chatBotScope, aud: tokenUrl, iat: issued, exp: issued + assertionLife });
      let assertion: string;
      try {
        assertion = unsigned + "." + createSign("RSA-SHA256").update(unsigned).sign(signer.key).toString("base64url");
      } catch {
        return { failed: "unknown" };
      }
      return { method: "POST", url: tokenUrl, headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString() };
    },

    /**
     * A message only the speaker sees, in the space and thread where they asked: `privateMessageViewer` names them, and
     * only the app may send one (app authentication). Google Chat delivers it there and nowhere else.
     */
    private(target: PlatformReplyTarget, speaker: PlatformSpeaker, text: string): PlatformRequest {
      const at = placed(target);
      if (!at || speaker?.platform !== googleChatPlatform || !userName.test(speaker.user)) return { kind: "unsupported", feature: "privateReplies" };
      const cardsV2 = authorCard(target.personalAgent, target.aiDisclosure);
      return create(at.space, at.thread, { text: plain(text), ...chatSyntax, privateMessageViewer: { name: speaker.user },
        ...(cardsV2.length ? { cardsV2 } : {}) });
    },

    /** `spaces.members.get` for the speaker in the space, as the app. */
    membership(mention: PlatformMention): PlatformRequest {
      if (!spaceName.test(mention.conversation) || mention.speaker.platform !== googleChatPlatform || !userName.test(mention.speaker.user)) {
        return { kind: "unsupported", feature: "threads" };
      }
      const member = mention.speaker.user.slice("users/".length);
      return { kind: "request", method: "GET", url: `${chatApi}/v1/${mention.conversation}/members/${member}`, authorization: "bearer",
        headers: { accept: "application/json" }, body: "" };
    },

    answer(reply: PlatformAnswer, messageId?: string): PlatformRequest {
      if (reply.files?.length) return { kind: "unsupported", feature: "files" };
      if (reply.links?.some(link => URL.parse(link.url)?.protocol !== "https:")) return { kind: "unsupported", feature: "links" };
      return message(reply, reply.text, reply.links, messageId);
    },

    state: (target: PlatformReplyTarget, shown: PlatformState, messageId?: string): PlatformRequest => message(target, shown.text, [], messageId),
  };
}

/** The app's own user, once the account it sends as is entered. */
export function googleChatBot(credentials: PlatformCredentials): string | undefined {
  return entered(credentials, "serviceAccountEmail") ? appUser : undefined;
}

/** Nothing is looked up, so there is no answer to read. */
export const googleChatIdentified = (_response: PlatformResponse): PlatformIdentified => ({ failed: "unknown" });

/** Google's OAuth 2.0 server answers a refused assertion with these: the account, its key or the client is no longer usable. */
const refusedGrants = ["invalid_grant", "invalid_client", "unauthorized_client", "disabled_client", "deleted_client"];

export function googleChatAuthorized({ status, body }: PlatformResponse, profile?: "privateChannel"): PlatformBearer {
  if (status === 429) return { failed: "rate_limited" };
  if (status >= 500) return { failed: "unavailable" };
  const result = typeof body === "string" ? parsed(body) : undefined;
  if (!result) return { failed: "unknown" };
  if (status >= 200 && status < 300) {
    const { access_token: bearer, expires_in: expires } = result;
    return id(bearer) && typeof expires === "number" && Number.isSafeInteger(expires) && expires > 0 ? { bearer, expiresIn: expires } : { failed: "unknown" };
  }
  // An assertion refused for its times says the workspace's clock is wrong, not that the key is: "Invalid JWT: Token
  // must be a short-lived token (60 minutes) and in a reasonable timeframe. Check your iat and exp values".
  if (profile && ["invalid_scope", "unauthorized_client", "access_denied"].includes(String(result.error))) return { failed: "missing_permission" };
  const described = typeof result.error_description === "string" ? result.error_description : "";
  if (result.error === "invalid_grant" && /invalid jwt/i.test(described) && /\b(iat|exp)\b|timeframe/i.test(described)) return { failed: "unknown" };
  return { failed: typeof result.error === "string" && refusedGrants.includes(result.error) ? "revoked" : "unknown" };
}

/**
 * The answer of a call to the Chat API: its JSON body on success, or the reason it was refused. Google's errors carry
 * the canonical code in `error.status`; the app no longer in the space is `PERMISSION_DENIED`, a space or message
 * that is gone `NOT_FOUND`.
 */
function answered({ status, body }: PlatformResponse): Record<string, unknown> | PlatformFailure {
  if (status === 429) return { failed: "rate_limited" };
  if (status === 500 || status === 503 || status === 504) return { failed: "unavailable" };
  const result = typeof body === "string" ? parsed(body) : undefined;
  if (status < 200 || status >= 300) {
    const code = record(result?.error) ? result.error.status : undefined;
    if ((status === 403 && code === "PERMISSION_DENIED") || (status === 404 && code === "NOT_FOUND")) return { failed: "not_in_conversation" };
    return { failed: "unknown" };
  }
  return result ?? { failed: "unknown" };
}

/** A message's resource name: `spaces.messages.create` and `.patch` answer the message. */
export function googleChatSent(response: PlatformResponse): PlatformSent {
  const result = answered(response);
  if ("failed" in result) return result as PlatformFailure;
  return id(result.name) && /^spaces\/[A-Za-z0-9_-]+\/messages\/[A-Za-z0-9_.-]+$/.test(result.name) ? { message: result.name } : { failed: "unknown" };
}

/**
 * A membership of the space is the person's while it is `JOINED`, and it must be the speaker's own by their user
 * resource name: another member's, or one that names nobody, proves nothing. 404 is someone who is not in it.
 */
export function googleChatMember(response: PlatformResponse, mention: PlatformMention): boolean | PlatformFailure {
  if (response.status === 404) return false;
  const result = answered(response);
  if ("failed" in result) return result as PlatformFailure;
  if (!id(result.name)) return { failed: "unknown" };
  const member = result.member as { name?: unknown } | undefined;
  return result.state === "JOINED" && typeof member?.name === "string" && member.name === mention.speaker.user;
}
