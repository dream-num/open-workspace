import { createHash, createPrivateKey, sign } from "node:crypto";
import { byStatus, dataOf, isResult, request, tokenCache, unconfigured, type PushMessage, type PushProvider, type PushResult } from "./provider.ts";

/*
 * Google's messaging (FCM), by its HTTP v1 API: an access token from the project's service account (a JWT signed with
 * RS256, exchanged at Google's token endpoint for the scope firebase.messaging), then one POST to
 * /v1/projects/<project>/messages:send per device.
 *
 * - A notification carries `notification`, which Android shows while the app is closed, and `data` with the payload.
 * - A call is a data message at high priority that lives only while it rings, so that the app opens the system's call
 *   screen itself (RTC-056); stopping the ringing is a data message too.
 */

const b64 = (value: Buffer | string) => Buffer.from(value).toString("base64url");
const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";

interface ServiceAccount { client_email: string; private_key: string; project_id: string }

export function createFcm(now: () => number = Date.now): PushProvider {
  const tokens = tokenCache(now);
  return {
    service: "fcm",
    needs: ["notifications.fcm.serviceAccount"],
    async send(device, message, settings): Promise<PushResult> {
      const [raw, endpoint, tokenEndpoint] = await Promise.all([
        settings.secret("notifications.fcm.serviceAccount"), settings.value("notifications.fcm.endpoint"), settings.value("notifications.fcm.tokenEndpoint")]);
      if (!raw || !endpoint || !tokenEndpoint) return unconfigured("Google's messaging");
      let account: ServiceAccount;
      try {
        account = JSON.parse(raw) as ServiceAccount;
        if (!account.client_email || !account.private_key || !account.project_id) throw new Error("incomplete");
      } catch {
        return { state: "failed", detail: "The FCM service account is not the JSON key file of a Google service account." };
      }
      const cacheKey = createHash("sha256").update(`${raw}\n${tokenEndpoint}`).digest("hex");
      const access = await tokens.get(cacheKey, async () => {
        const at = Math.floor(now() / 1000);
        const head = `${b64(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64(JSON.stringify({ iss: account.client_email, scope: SCOPE, aud: tokenEndpoint, iat: at, exp: at + 3600 }))}`;
        let assertion: string;
        try {
          assertion = `${head}.${b64(sign("sha256", Buffer.from(head), createPrivateKey(account.private_key)))}`;
        } catch {
          return { state: "failed" as const, detail: "The FCM service account's private key cannot be read." };
        }
        const answer = await request(tokenEndpoint, { form: { grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion } });
        if (isResult(answer)) return answer;
        const body = answer.body as { access_token?: string; expires_in?: number } | undefined;
        if (answer.status !== 200 || !body?.access_token) return byStatus(answer.status, "Google did not accept the FCM service account.", answer.retryAfter);
        return { token: body.access_token, seconds: body.expires_in ?? 3600 };
      });
      if (typeof access !== "string") return access;

      const call = message.payload.kind === "call";
      const dataOnly = call || message.silent;
      const body = {
        message: {
          token: device.token,
          data: dataOf(message),
          ...(dataOnly ? {} : { notification: { title: message.title, ...(message.body ? { body: message.body } : {}),
            ...(message.payload.personalAgent?.image && { image: message.payload.personalAgent.image }) } }),
          android: {
            priority: message.urgency === "high" || call ? "HIGH" : "NORMAL", ttl: `${message.ttlSeconds}s`, collapse_key: message.collapse,
            ...(dataOnly ? {} : { notification: { tag: message.collapse, notification_count: message.badge } }),
          },
        },
      };
      const answer = await request(`${endpoint}/v1/projects/${encodeURIComponent(account.project_id)}/messages:send`, { headers: { authorization: `Bearer ${access}` }, json: body });
      if (isResult(answer)) return answer;
      if (answer.status === 200) return { state: "sent" };
      const error = (answer.body as { error?: { status?: string; message?: string; details?: { errorCode?: string }[] } } | undefined)?.error;
      const code = error?.details?.find((detail) => detail.errorCode)?.errorCode ?? error?.status ?? `status ${answer.status}`;
      // The token is no longer registered, or was never this project's.
      if (code === "UNREGISTERED" || answer.status === 404 || code === "SENDER_ID_MISMATCH") return { state: "gone", detail: code };
      if (answer.status === 401) { tokens.forget(cacheKey); return { state: "retry", detail: code, afterMs: 1000 }; }
      return byStatus(answer.status, `Google answered ${code}.`, answer.retryAfter);
    },
  };
}
