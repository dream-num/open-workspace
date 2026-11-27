import { createCipheriv, createHash, randomBytes } from "node:crypto";
import type { PlatformDelivery } from "@open-workspace/core/chat-platform";

export const verificationToken = "test-verification-token";
export const encryptKey = "test encrypt key";
/** The installation's signing secret as an administrator enters it. */
export const testSecret = `${verificationToken}:${encryptKey}`;
export const appId = "cli_test_app";
/** The installation's bot credential as an administrator enters it. */
export const testCredential = `${appId}:test-app-secret`;
export const tenantToken = "t-test-tenant-access";
export const now = 1_800_000_000_000;

const keyOf = (secret: string) => secret.slice(secret.indexOf(":") + 1);

/** `{"encrypt": …}` as Feishu sends it: base64 of a random IV and the AES-256-CBC text under the SHA-256 of the key. */
export function encrypted(plain: string, secret = testSecret): string {
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-cbc", createHash("sha256").update(keyOf(secret)).digest(), iv);
  return JSON.stringify({ encrypt: Buffer.concat([iv, cipher.update(plain, "utf8"), cipher.final()]).toString("base64") });
}

export function signature(rawBody: string, timestamp: string, nonce: string, secret = testSecret): string {
  return createHash("sha256").update(timestamp + nonce + keyOf(secret)).update(rawBody).digest("hex");
}

/** An event: encrypted, then signed over the encrypted body. Each call has its own IV and nonce, as a retry has. */
export function signed(plain: string, timestamp = String(now / 1000), secret = testSecret): PlatformDelivery {
  const rawBody = encrypted(plain, secret), nonce = randomBytes(8).toString("hex");
  return { headers: { "X-Lark-Request-Timestamp": timestamp, "X-Lark-Request-Nonce": nonce, "X-Lark-Signature": signature(rawBody, timestamp, nonce, secret) }, rawBody };
}

/** The request that checks the address: encrypted, with the Verification Token inside, and not signed. */
export function challenge(value: string, secret = testSecret, token = secret.slice(0, secret.indexOf(":"))): PlatformDelivery {
  return { headers: {}, rawBody: encrypted(JSON.stringify({ challenge: value, token, type: "url_verification" }), secret) };
}

export const botUserId = "ou_test_bot";
export const tenant = "test-tenant";
export const mention = {
  schema: "2.0",
  header: { event_id: "test-event", event_type: "im.message.receive_v1", create_time: "1800000000200", token: verificationToken, app_id: appId, tenant_key: tenant },
  event: {
    sender: { sender_id: { union_id: "on_test_speaker", open_id: "ou_test_speaker" }, sender_type: "user", tenant_key: tenant },
    message: {
      message_id: "om_test_message", create_time: "1800000000123", update_time: "1800000000123", chat_id: "oc_test_chat", chat_type: "group",
      message_type: "text", content: JSON.stringify({ text: "@_user_1 hello" }),
      mentions: [{ key: "@_user_1", id: { union_id: "on_test_bot", open_id: botUserId }, mentioned_type: "bot", name: "Workspace", tenant_key: tenant }],
    },
  },
};

/** Reads a link's label back from the card's rich text, as Feishu shows it. */
export function shownLabel(content: string): string {
  return content.replace(/^\[/, "").replace(/\]\(\$urlVal\)$/, "").replace(/&#(\d+);/g, (_entity, code: string) => String.fromCharCode(Number(code)));
}
