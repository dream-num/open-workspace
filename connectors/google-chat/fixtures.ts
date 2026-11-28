import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import type { PlatformDelivery, PlatformResponse } from "@open-workspace/core/chat-platform";
import { chatCertificates, chatIssuer } from "./hosts.ts";

// Every value here is made for the tests. The keys are generated on each run and stand in for Google's.
export const projectNumber = "123456789012";
export const serviceAccountEmail = "workspace-chat@example-project.iam.gserviceaccount.com";
export const customerId = "C0test123";
export const domainId = "test-domain";
const pair = () => generateKeyPairSync("rsa", { modulusLength: 2048 });
/** The service account's own key: what the administrator pastes, and what the stand-in for Google's token endpoint checks. */
export const accountKey = pair();
export const privateKey = accountKey.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
/** A value for each credential the connector declares, as an administrator enters them. */
export const testCredentials = { projectNumber, serviceAccountEmail, privateKey, customerId, domainId };
export const botUserId = "users/app";
export const bearer = "test-google-chat-bearer";
export const now = 1_800_000_000_000;
export const kid = "test-signing-key";
export { chatCertificates };

export const signingKey = pair();
/** Another key under the same id: what it signs does not verify. */
export const otherKey = pair();

/** DER, just enough of it for a self-signed certificate around a key: Google publishes certificates, and Node makes none. */
function der(tag: number, ...parts: Buffer[]) {
  const content = Buffer.concat(parts);
  const length = content.length < 0x80 ? Buffer.from([content.length])
    : (bytes => Buffer.from([0x80 | bytes.length, ...bytes]))([...Buffer.from(content.length.toString(16).padStart(content.length > 0xff ? 4 : 2, "0"), "hex")]);
  return Buffer.concat([Buffer.from([tag]), length, content]);
}
const sha256WithRsa = der(0x30, Buffer.from("06092a864886f70d01010b", "hex"), Buffer.from("0500", "hex"));
const name = (common: string) => der(0x30, der(0x31, der(0x30, Buffer.from("0603550403", "hex"), der(0x0c, Buffer.from(common)))));
const utc = (at: Date) => der(0x17, Buffer.from(at.toISOString().replace(/[-:T]/g, "").slice(2, 14) + "Z"));

export function certificate(pairOf: { publicKey: KeyObject; privateKey: KeyObject } = signingKey) {
  const tbs = der(0x30, der(0x02, Buffer.from([0x01])), sha256WithRsa, name(chatIssuer),
    der(0x30, utc(new Date("2026-01-01T00:00:00Z")), utc(new Date("2030-01-01T00:00:00Z"))), name(chatIssuer),
    pairOf.publicKey.export({ type: "spki", format: "der" }));
  const signature = createSign("RSA-SHA256").update(tbs).sign(pairOf.privateKey);
  const body = der(0x30, tbs, sha256WithRsa, der(0x03, Buffer.from([0]), signature)).toString("base64");
  return `-----BEGIN CERTIFICATE-----\n${body.match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n`;
}

/** The certificates Google Chat's issuer publishes, as the verification page's samples read them, around the test key. */
export function published(certificates: Record<string, string> = { [kid]: certificate() }): PlatformResponse[] {
  return [{ status: 200, body: JSON.stringify(certificates) }];
}

/** A token as Google Chat signs it for a project number: RS256 over the encoded header and claims. */
export function token(claims: Record<string, unknown>, key: KeyObject = signingKey.privateKey, header: Record<string, unknown> = { alg: "RS256", kid, typ: "JWT" }) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signed = encode(header) + "." + encode(claims);
  return signed + "." + createSign("RSA-SHA256").update(signed).sign(key).toString("base64url");
}

export const claims = (at = now, extra: Record<string, unknown> = {}) => ({
  iss: chatIssuer, aud: projectNumber, iat: Math.floor(at / 1000) - 60, exp: Math.floor(at / 1000) + 3600, ...extra,
});

/** An event delivered with its token, at the time it is signed unless the event names its own. */
export function signed(event: object | string, at = now, extra: Record<string, unknown> = {}, key?: KeyObject): PlatformDelivery {
  const rawBody = typeof event === "string" ? event : JSON.stringify({ eventTime: new Date(at).toISOString(), ...event });
  return { headers: { Authorization: "Bearer " + token(claims(at, extra), key) }, rawBody };
}

export const speaker = "users/112233445566778899000";
export const space = "spaces/AAAAtestspace";
export const thread = space + "/threads/test-thread";
/** A mention of the app in a space, shaped as the Chat API's Event, Message, User and Space resources are documented. */
export const mention = {
  type: "MESSAGE",
  space: { name: space, spaceType: "SPACE", displayName: "Sales", externalUserAllowed: false, customer: "customers/" + customerId },
  user: { name: speaker, displayName: "Test Speaker", type: "HUMAN", domainId },
  message: {
    name: space + "/messages/test-message.test-message", createTime: "2027-01-15T08:00:00.123456Z",
    sender: { name: speaker, displayName: "Test Speaker", type: "HUMAN", domainId },
    text: "@Workspace hello", argumentText: " hello",
    annotations: [{ type: "USER_MENTION", startIndex: 0, length: 10, userMention: { user: { name: "users/987654321", displayName: "Workspace", type: "BOT" }, type: "MENTION" } }],
    thread: { name: thread }, space: { name: space },
  },
};
/** The same message's time in Unix milliseconds. */
export const sentAt = Date.parse(mention.message.createTime);
