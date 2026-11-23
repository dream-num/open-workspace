import { createHash, createPrivateKey, sign } from "node:crypto";
import { connect, constants, type ClientHttp2Session } from "node:http2";
import { byStatus, PUSH_TIMEOUT_MS, unconfigured, type PushMessage, type PushProvider, type PushResult } from "./provider.ts";

/*
 * Apple's push service (APNs), spoken as Apple documents it: HTTP/2, one POST to /3/device/<token> per device, a
 * provider token (a JWT signed with ES256 by the team's .p8 key) as the bearer, and the headers apns-topic,
 * apns-push-type, apns-priority, apns-expiration and apns-collapse-id.
 *
 * - A notification is an `alert` push to the app's bundle id.
 * - A call rings through a `voip` push to the device's PushKit token, on the topic `<bundle id>.voip`, which iOS hands
 *   to the app to report to CallKit at once (RTC-056). Where the app may not use CallKit, as in mainland China, the
 *   device registers no PushKit token, and the call arrives as a time-sensitive alert instead.
 * - What the app needs is under `ow` in the payload (platform/core/src/notification.ts).
 */

const b64 = (value: Buffer | string) => Buffer.from(value).toString("base64url");

/** Apple refuses a provider token older than an hour and one renewed more often than every 20 minutes. */
const TOKEN_MS = 45 * 60_000;

export function createApns(now: () => number = Date.now): PushProvider {
  const sessions = new Map<string, ClientHttp2Session>();
  const tokens = new Map<string, { jwt: string; at: number }>();

  function providerToken(keyId: string, teamId: string, key: string): string {
    const id = createHash("sha256").update(`${keyId}\n${teamId}\n${key}`).digest("hex");
    const known = tokens.get(id);
    if (known && now() - known.at < TOKEN_MS) return known.jwt;
    const head = `${b64(JSON.stringify({ alg: "ES256", kid: keyId }))}.${b64(JSON.stringify({ iss: teamId, iat: Math.floor(now() / 1000) }))}`;
    const jwt = `${head}.${b64(sign("sha256", Buffer.from(head), { key: createPrivateKey(key), dsaEncoding: "ieee-p1363" }))}`;
    tokens.set(id, { jwt, at: now() });
    return jwt;
  }

  function session(origin: string): ClientHttp2Session {
    const open = sessions.get(origin);
    if (open && !open.closed && !open.destroyed) return open;
    const made = connect(origin);
    // An idle connection does not keep the server alive, and one that broke is made again at the next push.
    made.unref();
    made.on("error", () => { sessions.delete(origin); });
    made.on("close", () => { if (sessions.get(origin) === made) sessions.delete(origin); });
    sessions.set(origin, made);
    return made;
  }

  function post(origin: string, path: string, headers: Record<string, string>, body: string): Promise<{ status: number; body: { reason?: string }; retryAfter?: string }> {
    return new Promise((resolve, reject) => {
      const stream = session(origin).request({ [constants.HTTP2_HEADER_METHOD]: "POST", [constants.HTTP2_HEADER_PATH]: path, ...headers });
      let status = 0;
      let retryAfter: string | undefined;
      let text = "";
      stream.setTimeout(PUSH_TIMEOUT_MS, () => stream.close(constants.NGHTTP2_CANCEL));
      stream.on("response", (answer) => { status = Number(answer[constants.HTTP2_HEADER_STATUS]); retryAfter = answer["retry-after"] as string | undefined; });
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => { text += chunk; });
      stream.on("error", reject);
      stream.on("close", () => {
        if (!status) return reject(new Error("The connection closed before Apple answered."));
        let parsed: { reason?: string } = {};
        try { parsed = text ? JSON.parse(text) : {}; } catch { /* no reason given */ }
        resolve({ status, body: parsed, ...(retryAfter ? { retryAfter } : {}) });
      });
      stream.end(body);
    });
  }

  return {
    service: "apns",
    needs: ["notifications.apns.keyId", "notifications.apns.teamId", "notifications.apns.key"],
    async send(device, message, settings): Promise<PushResult> {
      const [keyId, teamId, key] = await Promise.all([settings.value("notifications.apns.keyId"), settings.value("notifications.apns.teamId"), settings.secret("notifications.apns.key")]);
      if (!keyId || !teamId || !key) return unconfigured("Apple's push service");
      const origin = await settings.value(device.environment === "development" ? "notifications.apns.sandboxEndpoint" : "notifications.apns.endpoint");
      if (!origin) return unconfigured("Apple's push service");
      const call = message.payload.kind === "call";
      // A call goes to the PushKit token when the device has one; a device without it is told with an alert.
      const voip = call && Boolean(device.voipToken);
      const type = voip ? "voip" : message.silent ? "background" : "alert";
      const aps = voip ? {} : message.silent ? { "content-available": 1 } : {
        alert: { title: message.title, ...(message.body ? { body: message.body } : {}) },
        sound: "default", badge: message.badge, "thread-id": message.thread, "mutable-content": 1,
        "interruption-level": message.urgency === "high" ? "time-sensitive" : "active",
      };
      let authorization: string;
      try {
        authorization = `bearer ${providerToken(keyId, teamId, key)}`;
      } catch {
        return { state: "failed", detail: "The APNs key is not a private key Apple's .p8 file holds." };
      }
      const headers: Record<string, string> = {
        authorization, "apns-topic": voip ? `${device.appId}.voip` : device.appId, "apns-push-type": type,
        // A background push may only be sent at priority 5; what a person should see now goes at 10.
        "apns-priority": type === "background" ? "5" : message.urgency === "high" || voip ? "10" : "5",
        "apns-expiration": String(Math.floor(now() / 1000) + message.ttlSeconds),
        ...(voip ? {} : { "apns-collapse-id": message.collapse.slice(0, 64) }),
        "content-type": "application/json",
      };
      try {
        const answer = await post(origin, `/3/device/${voip ? device.voipToken : device.token}`, headers, JSON.stringify({ aps, ow: message.payload }));
        if (answer.status === 200) return { state: "sent" };
        const reason = answer.body.reason ?? `status ${answer.status}`;
        // Apple's answers for a token that is no longer this app's on that device.
        if (answer.status === 410 || reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic" || reason === "Unregistered") return { state: "gone", detail: reason };
        if (reason === "ExpiredProviderToken") { tokens.clear(); return { state: "retry", detail: reason, afterMs: 1000 }; }
        return byStatus(answer.status, `Apple answered ${reason}.`, answer.retryAfter);
      } catch (error) {
        return { state: "retry", detail: `Apple's push service could not be reached: ${(error as Error).message}` };
      }
    },
    close() {
      for (const open of sessions.values()) open.close();
      sessions.clear();
    },
  };
}
