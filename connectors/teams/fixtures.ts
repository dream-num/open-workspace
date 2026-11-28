import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import type { PlatformDelivery, PlatformResponse } from "@open-workspace/core/chat-platform";
import { botFrameworkIssuer, botFrameworkMetadata } from "./hosts.ts";

// Every value here is made for the tests. The keys are generated on each run and stand in for the Bot Framework's.
export const appId = "00000000-0000-4000-8000-0000000000a1";
export const appSecret = "test-client-secret";
export const tenantId = "00000000-0000-4000-8000-0000000000b2";
/** A value for each credential the connector declares, as an administrator enters them. */
export const testCredentials = { appId, appSecret, tenantId };
export const botUserId = "28:" + appId;
export const bearer = "test-bot-framework-bearer";
export const now = 1_800_000_000_000;
export const serviceUrl = "https://smba.trafficmanager.net/amer/";
export const keysUrl = "https://login.botframework.com/v1/.well-known/keys";
export const kid = "test-signing-key";

const pair = () => generateKeyPairSync("rsa", { modulusLength: 2048 });
export const signingKey = pair();
/** Another key under the same id: what it signs does not verify. */
export const otherKey = pair();

function jwk(key: KeyObject, id = kid, endorsements = ["msteams"]) {
  const { n, e } = key.export({ format: "jwk" });
  return { kty: "RSA", use: "sig", kid: id, x5t: id, n, e, x5c: ["not-read"], endorsements };
}

/** The two documents the Bot Framework publishes, as its pages show them, around the test key. */
export function published(endorsements = ["msteams"], keys = [jwk(signingKey.publicKey, kid, endorsements)]): PlatformResponse[] {
  return [
    { status: 200, body: JSON.stringify({ issuer: botFrameworkIssuer, authorization_endpoint: "https://invalid.botframework.com", jwks_uri: keysUrl,
      id_token_signing_alg_values_supported: ["RS256"], token_endpoint_auth_methods_supported: ["private_key_jwt"] }) },
    { status: 200, body: JSON.stringify({ keys }) },
  ];
}
export { botFrameworkMetadata };

/** A token as the Bot Connector service signs it: RS256 over the encoded header and claims. */
export function token(claims: Record<string, unknown>, key: KeyObject = signingKey.privateKey, header: Record<string, unknown> = { typ: "JWT", alg: "RS256", kid, x5t: kid }) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signed = encode(header) + "." + encode(claims);
  return signed + "." + createSign("RSA-SHA256").update(signed).sign(key).toString("base64url");
}

export const claims = (at = now, extra: Record<string, unknown> = {}) => ({
  iss: botFrameworkIssuer, aud: appId, serviceUrl, nbf: Math.floor(at / 1000) - 60, exp: Math.floor(at / 1000) + 3600, ...extra,
});

/** An activity delivered with its token. */
export function signed(activity: object | string, at = now, extra: Record<string, unknown> = {}, key?: KeyObject): PlatformDelivery {
  const rawBody = typeof activity === "string" ? activity : JSON.stringify(activity);
  return { headers: { Authorization: "Bearer " + token(claims(at, extra), key) }, rawBody };
}

export const speaker = "00000000-0000-4000-8000-0000000000c3";
export const channelConversation = "19:test-channel@thread.tacv2;messageid=1800000000100";
/** A mention of the bot in a channel, shaped as Teams' pages show an activity. */
export const mention = {
  type: "message", id: "1800000000123", timestamp: "2027-01-15T08:00:00.123Z", serviceUrl, channelId: "msteams",
  from: { id: "29:test-speaker", name: "Test Speaker", aadObjectId: speaker },
  conversation: { conversationType: "channel", tenantId, id: channelConversation, isGroup: true },
  recipient: { id: botUserId, name: "Workspace" },
  textFormat: "plain", text: "<at>Workspace</at> hello",
  entities: [{ type: "mention", text: "<at>Workspace</at>", mentioned: { id: botUserId, name: "Workspace" } },
    { type: "clientInfo", locale: "en-US", country: "US", platform: "Web" }],
  channelData: { tenant: { id: tenantId }, team: { id: "19:test-team@thread.tacv2" }, channel: { id: "19:test-channel@thread.tacv2" } },
  locale: "en-US",
};
/** The same activity's time in Unix milliseconds. */
export const sentAt = Date.parse(mention.timestamp);
