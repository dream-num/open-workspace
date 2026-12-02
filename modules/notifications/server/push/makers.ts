import { createHash } from "node:crypto";
import type { StoredDevice } from "../repository.ts";
import { byStatus, isResult, request, tokenCache, unconfigured, type PushMessage, type PushProvider, type PushResult, type PushSettings } from "./provider.ts";

/*
 * The phone makers' own push services, for Android phones without Google's messaging, as those sold in mainland China
 * (decision 0015, RTC-056): Huawei's Push Kit, Honor's push, Xiaomi's Mi Push, OPPO's push and vivo's push, each by its
 * maker's published server API. Each is a provider of a few lines: where its credentials come from, its request, and
 * which of its answers mean the device is gone.
 *
 * All of them show the title and text themselves while the app is closed, and hand the app the payload when the
 * notification is opened. A call is sent at each service's highest urgency, with a life as long as it rings.
 */

const digest = (algorithm: "sha256" | "md5", text: string) => createHash(algorithm).update(text).digest("hex");
const id = (...parts: string[]) => digest("sha256", parts.join("\n"));
const failedToken = (answerStatus: number, what: string, retryAfter: string | null): PushResult => byStatus(answerStatus, `${what} did not accept the credentials.`, retryAfter);

/** An OAuth client-credentials token, as Huawei and Honor give one. */
async function clientToken(tokens: ReturnType<typeof tokenCache>, url: string, clientId: string, clientSecret: string, what: string) {
  return tokens.get(id(url, clientId, clientSecret), async () => {
    const answer = await request(url, { form: { grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret } });
    if (isResult(answer)) return answer;
    const body = answer.body as { access_token?: string; expires_in?: number } | undefined;
    if (answer.status !== 200 || !body?.access_token) return failedToken(answer.status === 200 ? 401 : answer.status, what, answer.retryAfter);
    return { token: body.access_token, seconds: Number(body.expires_in ?? 3600) };
  });
}

const payload = (message: PushMessage) => JSON.stringify(message.payload);
const ringing = (message: PushMessage) => message.payload.kind === "call";

async function manufacturerRequest(settings: PushSettings, body: object, key?: string): Promise<PushResult> {
  const [endpoint, token] = await read(settings, ["notifications.oemCalls.endpoint"], "notifications.oemCalls.token");
  if (!endpoint || !token) return unconfigured("the dedicated manufacturer call gateway");
  if (!/^[A-Za-z0-9._~+/-]+=*$/.test(token)) return { state: "failed", detail: "The call gateway credential is not a valid bearer token." };
  const url = URL.parse(endpoint);
  if (!url || url.username || url.password || (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)))) {
    return { state: "failed", detail: "The manufacturer call gateway requires HTTPS or a local loopback address." };
  }
  const answer = await request(endpoint, {
    headers: { authorization: `Bearer ${token}`, ...(key && { "idempotency-key": key }) }, json: body,
  });
  if (isResult(answer)) return { ...answer, detail: "The manufacturer call gateway could not be reached." };
  if (answer.status >= 200 && answer.status < 300) {
    if (key || (answer.body as { protocol?: string } | undefined)?.protocol === "ows.native-calls.v1") return { state: "sent" };
    return { state: "failed", detail: "The gateway did not acknowledge the native call protocol." };
  }
  if (key && answer.status === 410) return { state: "gone", detail: "The call gateway no longer recognizes this device." };
  return byStatus(answer.status, `The manufacturer call gateway answered ${answer.status}.`, answer.retryAfter);
}

/** A deployment's adapter can use its approved manufacturer-specific native call channels. */
export function sendManufacturerCall(device: StoredDevice, message: PushMessage, settings: PushSettings): Promise<PushResult> {
  const call = message.payload.call!;
  const key = id(message.payload.workspace, device.service, device.appId, device.token, call.id, call.state);
  return manufacturerRequest(settings, { service: device.service, appId: device.appId, token: device.token, payload: message.payload }, key);
}

export async function checkManufacturerGateway(settings: PushSettings, workspace: string): Promise<"ready" | "incomplete" | "unavailable" | "rejected"> {
  const result = await manufacturerRequest(settings, { check: "ows.native-calls.v1", workspace });
  if (result.state === "sent") return "ready";
  if (result.state === "unconfigured") return "incomplete";
  return result.state === "retry" ? "unavailable" : "rejected";
}

/** Huawei Push Kit: POST /v1/<appId>/messages:send with a bearer token of the app; `code` 80000000 is success. */
export function createHuawei(now?: () => number): PushProvider {
  const tokens = tokenCache(now);
  return {
    service: "huawei", needs: ["notifications.huawei.appId", "notifications.huawei.appSecret"],
    async send(device, message, settings) {
      const [appId, endpoint, tokenEndpoint, secret] = await read(settings, ["notifications.huawei.appId", "notifications.huawei.endpoint", "notifications.huawei.tokenEndpoint"], "notifications.huawei.appSecret");
      if (!appId || !secret || !endpoint || !tokenEndpoint) return unconfigured("Huawei's push service");
      const access = await clientToken(tokens, tokenEndpoint, appId, secret, "Huawei");
      if (typeof access !== "string") return access;
      const high = message.urgency === "high" || ringing(message);
      const answer = await request(`${endpoint}/v1/${encodeURIComponent(appId)}/messages:send`, {
        headers: { authorization: `Bearer ${access}` },
        json: {
          validate_only: false,
          message: {
            token: [device.token], data: payload(message),
            ...(message.silent ? {} : { notification: { title: message.title, body: message.body ?? "" } }),
            android: {
              urgency: high ? "HIGH" : "NORMAL", ttl: `${message.ttlSeconds}s`, ...(ringing(message) ? { category: "VOIP" } : {}),
              ...(message.silent ? {} : { notification: { click_action: { type: 3 }, tag: message.collapse, badge: { set_num: message.badge } } }),
            },
          },
        },
      });
      if (isResult(answer)) return answer;
      const body = answer.body as { code?: string; msg?: string } | undefined;
      if (answer.status === 200 && body?.code === "80000000") return { state: "sent" };
      // Every token of the request was invalid, or the one of this request is among the illegal ones.
      if (body?.code === "80300007" || (body?.code === "80100000" && body.msg?.includes(device.token))) return { state: "gone", detail: body.code };
      if (body?.code === "80200001" || body?.code === "80200003") { tokens.forget(id(tokenEndpoint, appId, secret)); return { state: "retry", detail: body.code, afterMs: 1000 }; }
      return byStatus(answer.status === 200 ? 400 : answer.status, `Huawei answered ${body?.code ?? answer.status}: ${body?.msg ?? answer.text}`, answer.retryAfter);
    },
  };
}

/** Honor's push: POST /api/v1/<appId>/sendMessage with a bearer token of the client and a `timestamp` header; `code` 200 is success. */
export function createHonor(now: () => number = Date.now): PushProvider {
  const tokens = tokenCache(now);
  return {
    service: "honor", needs: ["notifications.honor.appId", "notifications.honor.clientId", "notifications.honor.clientSecret"],
    async send(device, message, settings) {
      const [appId, clientId, endpoint, tokenEndpoint, secret] = await read(settings,
        ["notifications.honor.appId", "notifications.honor.clientId", "notifications.honor.endpoint", "notifications.honor.tokenEndpoint"], "notifications.honor.clientSecret");
      if (!appId || !clientId || !secret || !endpoint || !tokenEndpoint) return unconfigured("Honor's push service");
      const access = await clientToken(tokens, tokenEndpoint, clientId, secret, "Honor");
      if (typeof access !== "string") return access;
      const high = message.urgency === "high" || ringing(message);
      const answer = await request(`${endpoint}/api/v1/${encodeURIComponent(appId)}/sendMessage`, {
        headers: { authorization: `Bearer ${access}`, timestamp: String(now()) },
        json: {
          token: [device.token], data: payload(message),
          ...(message.silent ? {} : { notification: { title: message.title, body: message.body ?? "" } }),
          android: {
            ttl: `${message.ttlSeconds}s`,
            ...(message.silent ? {} : { notification: { title: message.title, body: message.body ?? "", clickAction: { type: 3 }, importance: high ? "NORMAL" : "LOW", tag: message.collapse, badge: { setNum: message.badge } } }),
          },
        },
      });
      if (isResult(answer)) return answer;
      const body = answer.body as { code?: number; message?: string; data?: { failTokens?: string[]; expireTokens?: string[] } } | undefined;
      if ([...body?.data?.failTokens ?? [], ...body?.data?.expireTokens ?? []].includes(device.token)) return { state: "gone", detail: "The token is no longer registered." };
      if (answer.status === 200 && body?.code === 200) return { state: "sent" };
      if (answer.status === 401 || body?.code === 80200003) { tokens.forget(id(tokenEndpoint, clientId, secret)); return { state: "retry", detail: "The access token expired.", afterMs: 1000 }; }
      return byStatus(answer.status === 200 ? 400 : answer.status, `Honor answered ${body?.code ?? answer.status}: ${body?.message ?? answer.text}`, answer.retryAfter);
    },
  };
}

/** Xiaomi's Mi Push: POST /v3/message/regid as a form, authorized by `key=<app secret>`; `code` 0 is success. */
export function createXiaomi(): PushProvider {
  return {
    service: "xiaomi", needs: ["notifications.xiaomi.appSecret"],
    async send(device, message, settings) {
      const [endpoint, secret] = await read(settings, ["notifications.xiaomi.endpoint"], "notifications.xiaomi.appSecret");
      if (!secret || !endpoint) return unconfigured("Xiaomi's push service");
      const answer = await request(`${endpoint}/v3/message/regid`, {
        headers: { authorization: `key=${secret}` },
        form: {
          registration_id: device.token, restricted_package_name: device.appId, payload: payload(message),
          title: message.title, description: message.body ?? "", pass_through: message.silent ? "1" : "0",
          // Sound, vibration and lights for what should be noticed now; none for the rest.
          notify_type: message.urgency === "high" || ringing(message) ? "-1" : "0",
          time_to_live: String(message.ttlSeconds * 1000), notify_id: String(parseInt(digest("md5", message.collapse).slice(0, 7), 16)),
          // Opening the notification opens the app, which reads the payload.
          "extra.notify_effect": "1", "extra.notify_foreground": "1", "extra.badge": String(message.badge),
        },
      });
      if (isResult(answer)) return answer;
      const body = answer.body as { result?: string; code?: number; description?: string; reason?: string; data?: { bad_regids?: string } } | undefined;
      if (body?.data?.bad_regids?.split(",").includes(device.token)) return { state: "gone", detail: "The registration id is no longer valid." };
      if (answer.status === 200 && body?.code === 0) return { state: "sent" };
      // 20301: the registration id is not one of the app's.
      if (body?.code === 20301) return { state: "gone", detail: body.reason ?? body.description ?? "20301" };
      return byStatus(answer.status === 200 ? 400 : answer.status, `Xiaomi answered ${body?.code ?? answer.status}: ${body?.reason ?? body?.description ?? answer.text}`, answer.retryAfter);
    },
  };
}

/**
 * OPPO's push: a token from /server/v1/auth for the SHA-256 of the app key, the time and the master secret, then
 * POST /server/v1/message/notification/unicast with the token in the `auth_token` header; `code` 0 is success.
 */
export function createOppo(now: () => number = Date.now): PushProvider {
  const tokens = tokenCache(now);
  return {
    service: "oppo", needs: ["notifications.oppo.appKey", "notifications.oppo.masterSecret"],
    async send(device, message, settings) {
      if (message.silent) return { state: "failed", detail: "The OPPO notification API cannot deliver a silent withdrawal. The call client reconciles with RTC." };
      const [appKey, endpoint, secret] = await read(settings, ["notifications.oppo.appKey", "notifications.oppo.endpoint"], "notifications.oppo.masterSecret");
      if (!appKey || !secret || !endpoint) return unconfigured("OPPO's push service");
      const cacheKey = id(endpoint, appKey, secret);
      const access = await tokens.get(cacheKey, async () => {
        const timestamp = String(now());
        const answer = await request(`${endpoint}/server/v1/auth`, { form: { app_key: appKey, timestamp, sign: digest("sha256", `${appKey}${timestamp}${secret}`) } });
        if (isResult(answer)) return answer;
        const body = answer.body as { code?: number; data?: { auth_token?: string } } | undefined;
        if (answer.status !== 200 || body?.code !== 0 || !body.data?.auth_token) return failedToken(answer.status === 200 ? 401 : answer.status, "OPPO", answer.retryAfter);
        // OPPO's tokens last 24 hours.
        return { token: body.data.auth_token, seconds: 23 * 3600 };
      });
      if (typeof access !== "string") return access;
      const answer = await request(`${endpoint}/server/v1/message/notification/unicast`, {
        headers: { auth_token: access },
        form: {
          message: JSON.stringify({
            target_type: 2, target_value: device.token,
            notification: {
              app_message_id: message.collapse.slice(0, 64), title: message.title, content: message.body ?? message.title,
              // 0 opens the app, which is handed the parameters.
              click_action_type: 0, action_parameters: JSON.stringify({ ow: payload(message) }), off_line: true, off_line_ttl: message.ttlSeconds,
            },
          }),
        },
      });
      if (isResult(answer)) return answer;
      const body = answer.body as { code?: number; message?: string } | undefined;
      if (answer.status === 200 && body?.code === 0) return { state: "sent" };
      // 10000: the registration id is not valid for the app.
      if (body?.code === 10000) return { state: "gone", detail: body.message ?? "10000" };
      // 11: the token is not valid any more.
      if (body?.code === 11) { tokens.forget(cacheKey); return { state: "retry", detail: "The auth token expired.", afterMs: 1000 }; }
      return byStatus(answer.status === 200 ? 400 : answer.status, `OPPO answered ${body?.code ?? answer.status}: ${body?.message ?? answer.text}`, answer.retryAfter);
    },
  };
}

/**
 * vivo's push: a token from /message/auth for the MD5 of the app id, the app key, the time and the app secret, then
 * POST /message/send with the token in the `authToken` header; `result` 0 is success.
 */
export function createVivo(now: () => number = Date.now): PushProvider {
  const tokens = tokenCache(now);
  return {
    service: "vivo", needs: ["notifications.vivo.appId", "notifications.vivo.appKey", "notifications.vivo.appSecret"],
    async send(device, message, settings) {
      if (message.silent) return { state: "failed", detail: "The vivo notification API cannot deliver a silent withdrawal. The call client reconciles with RTC." };
      const [appId, appKey, endpoint, secret] = await read(settings, ["notifications.vivo.appId", "notifications.vivo.appKey", "notifications.vivo.endpoint"], "notifications.vivo.appSecret");
      if (!appId || !appKey || !secret || !endpoint) return unconfigured("vivo's push service");
      const cacheKey = id(endpoint, appId, appKey, secret);
      const access = await tokens.get(cacheKey, async () => {
        const timestamp = String(now());
        const answer = await request(`${endpoint}/message/auth`, { json: { appId, appKey, timestamp, sign: digest("md5", `${appId}${appKey}${timestamp}${secret}`) } });
        if (isResult(answer)) return answer;
        const body = answer.body as { result?: number; authToken?: string } | undefined;
        if (answer.status !== 200 || body?.result !== 0 || !body.authToken) return failedToken(answer.status === 200 ? 401 : answer.status, "vivo", answer.retryAfter);
        // vivo's tokens last a day.
        return { token: body.authToken, seconds: 23 * 3600 };
      });
      if (typeof access !== "string") return access;
      const high = message.urgency === "high" || ringing(message);
      const answer = await request(`${endpoint}/message/send`, {
        headers: { authToken: access },
        json: {
          appId: Number(appId) || appId, regId: device.token, notifyType: high ? 4 : 1, title: message.title.slice(0, 40), content: (message.body ?? message.title).slice(0, 100),
          // vivo keeps a message a day at most, and a minute at least.
          timeToLive: Math.min(86_400, Math.max(60, message.ttlSeconds)), skipType: 1, classification: high ? 1 : 0,
          clientCustomMap: { ow: payload(message) }, requestId: digest("md5", `${message.collapse}\n${device.id}\n${message.payload.call?.state ?? ""}`),
        },
      });
      if (isResult(answer)) return answer;
      const body = answer.body as { result?: number; desc?: string; invalidUser?: { userid?: string; status?: number } } | undefined;
      // The registration id does not exist for the app, or its person removed the app.
      if (body?.invalidUser || body?.result === 10302 || body?.result === 10303) return { state: "gone", detail: body.desc ?? "The registration id is no longer valid." };
      if (answer.status === 200 && body?.result === 0) return { state: "sent" };
      if (body?.result === 10000) { tokens.forget(cacheKey); return { state: "retry", detail: "The auth token expired.", afterMs: 1000 }; }
      return byStatus(answer.status === 200 ? 400 : answer.status, `vivo answered ${body?.result ?? answer.status}: ${body?.desc ?? answer.text}`, answer.retryAfter);
    },
  };
}

/** Values in the order asked, then the secret. */
async function read(settings: PushSettings, values: string[], secret: string): Promise<(string | undefined)[]> {
  return Promise.all([...values.map((key) => settings.value(key)), settings.secret(secret)]);
}
