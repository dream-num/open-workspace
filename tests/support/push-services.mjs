// A stand-in for the push services a phone is reached through, for the tests of the notifications module (K3). It is
// never a real service and its keys are no real keys: it makes them when it starts, the tests set them as the
// workspace's credentials, and it checks each request the way the real service would before it keeps it as "the phone".
//
//   APNs       HTTP/2 on a port of its own: POST /3/device/<token>, the provider token (ES256) checked
//   FCM        POST /fcm/token (the service account's RS256 assertion), POST /fcm/v1/projects/<project>/messages:send
//   Huawei     POST /huawei/oauth2/v3/token, POST /huawei/v1/<appId>/messages:send
//   Honor      POST /honor/auth/token, POST /honor/api/v1/<appId>/sendMessage
//   Xiaomi     POST /xiaomi/v3/message/regid (Authorization: key=<secret>)
//   OPPO       POST /oppo/server/v1/auth (SHA-256 sign), POST /oppo/server/v1/message/notification/unicast
//   vivo       POST /vivo/message/auth (MD5 sign), POST /vivo/message/send
//
//   GET  /stub/pushes        what the phones received, in order: { service, token, title, body, payload, silent, voip, … }
//   GET  /stub/refused       requests whose credentials were wrong
//   GET  /stub/setup         the settings, secrets and addresses that point a workspace at this stand-in
//   POST /stub/script        { token, responses: [{ gone: true } | { busy: true, retryAfter: 1 }] }: what the next pushes
//                            to a token are answered instead, in order
//   POST /stub/reset         forgets the pushes and the scripts
//
// `node tests/support/push-services.mjs` starts one on free ports and prints {"port":…,"apnsPort":…} on its first line;
// the tests import `startPushServices`.
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { createServer } from "node:http";
import { createServer as createHttp2Server } from "node:http2";
import { fileURLToPath } from "node:url";

const digest = (algorithm, text) => createHash(algorithm).update(text).digest("hex");
const json = (response, status, body, headers = {}) => {
  response.writeHead(status, { "Content-Type": "application/json", ...headers });
  response.end(JSON.stringify(body));
};
const text = (request) => new Promise((resolve, reject) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  request.on("error", reject);
});
const form = (body) => Object.fromEntries(new URLSearchParams(body));
const parsed = (value) => { try { return JSON.parse(value); } catch { return undefined; } };
/** The parts of a JWT, and whether `key` signed it with the algorithm its header names. */
function jwt(token, key, algorithm) {
  const [head, claims, signature] = String(token ?? "").split(".");
  if (!head || !claims || !signature) return undefined;
  const header = parsed(Buffer.from(head, "base64url").toString("utf8"));
  const body = parsed(Buffer.from(claims, "base64url").toString("utf8"));
  if (!header || !body || header.alg !== algorithm) return undefined;
  const signed = Buffer.from(`${head}.${claims}`);
  const ok = algorithm === "ES256"
    ? verify("sha256", signed, { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"))
    : verify("sha256", signed, key, Buffer.from(signature, "base64url"));
  return ok ? { header, claims: body } : undefined;
}

export async function startPushServices({ port = 0, apnsPort = 0 } = {}) {
  // The credentials a workspace is given, made anew at each start.
  const apnsKey = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const fcmKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const secret = () => randomBytes(12).toString("hex");
  const credentials = {
    manufacturerCalls: secret(),
    apns: { keyId: "STANDIN123", teamId: "TEAM456789", key: apnsKey.privateKey.export({ type: "pkcs8", format: "pem" }) },
    fcm: { project: "stand-in-project", email: "push@stand-in-project.iam.gserviceaccount.com", key: fcmKey.privateKey.export({ type: "pkcs8", format: "pem" }) },
    huawei: { appId: "100200300", secret: secret() },
    honor: { appId: "104400500", clientId: "honor-client", secret: secret() },
    xiaomi: { secret: secret() },
    oppo: { appKey: "oppo-app-key", secret: secret() },
    vivo: { appId: "10500", appKey: "vivo-app-key", secret: secret() },
  };
  const apnsPublic = createPublicKey(apnsKey.privateKey);
  const fcmPublic = createPublicKey(fcmKey.privateKey);
  const tokens = new Map();
  const grant = (service) => { const token = `${service}-${secret()}`; tokens.set(token, service); return token; };
  const granted = (token, service) => tokens.get(token) === service;

  let pushes = [];
  let refused = [];
  const scripts = new Map();
  const waiting = new Map();
  const scripted = (token) => {
    const waiting = scripts.get(token);
    return waiting?.length ? waiting.shift() : undefined;
  };
  const received = (entry) => { pushes.push({ ...entry, at: Date.now() }); };
  const refuse = (service, why) => { refused.push({ service, why, at: Date.now() }); };

  // Apple's service speaks HTTP/2 only.
  const apns = createHttp2Server();
  apns.on("stream", async (stream, headers) => {
    const answer = (status, body) => { stream.respond({ ":status": status, "content-type": "application/json" }); stream.end(body ? JSON.stringify(body) : ""); };
    try {
      const path = String(headers[":path"] ?? "");
      const body = parsed(await text(stream)) ?? {};
      const match = /^\/3\/device\/([^/]+)$/.exec(path);
      if (headers[":method"] !== "POST" || !match) return answer(404, { reason: "BadPath" });
      const token = decodeURIComponent(match[1]);
      const provider = jwt(String(headers.authorization ?? "").replace(/^bearer /i, ""), apnsPublic, "ES256");
      if (!provider || provider.header.kid !== credentials.apns.keyId || provider.claims.iss !== credentials.apns.teamId) {
        refuse("apns", "The provider token was not signed by the team's key.");
        return answer(403, { reason: "InvalidProviderToken" });
      }
      if (!headers["apns-topic"]) return answer(400, { reason: "MissingTopic" });
      const type = String(headers["apns-push-type"] ?? "alert");
      // PushKit tokens take VoIP pushes on the `.voip` topic and nothing else, as Apple refuses the rest.
      if ((type === "voip") !== String(headers["apns-topic"]).endsWith(".voip")) return answer(400, { reason: "DeviceTokenNotForTopic" });
      const next = scripted(token);
      if (next?.hold) await new Promise((release) => waiting.set(token, release));
      if (next?.gone) return answer(410, { reason: "Unregistered", timestamp: Date.now() });
      if (next?.busy) { stream.respond({ ":status": 503, "content-type": "application/json", ...(next.retryAfter ? { "retry-after": String(next.retryAfter) } : {}) }); return stream.end(JSON.stringify({ reason: "ServiceUnavailable" })); }
      received({
        service: "apns", token, title: body.aps?.alert?.title ?? "", body: body.aps?.alert?.body, payload: body.ow, voip: type === "voip", silent: type === "background",
        topic: headers["apns-topic"], type, priority: Number(headers["apns-priority"]), collapse: headers["apns-collapse-id"], expiration: Number(headers["apns-expiration"]), aps: body.aps,
      });
      answer(200);
    } catch (error) {
      answer(500, { reason: error instanceof Error ? error.message : String(error) });
    }
  });

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://stand-in");
      const path = url.pathname;
      if (path === "/stub/waiting") return json(response, 200, [...waiting.keys()]);
      if (path === "/stub/release" && request.method === "POST") {
        for (const release of waiting.values()) release();
        waiting.clear();
        return json(response, 200, {});
      }
      if (path === "/stub/pushes") return json(response, 200, pushes);
      if (path === "/stub/refused") return json(response, 200, refused);
      if (path === "/stub/setup") return json(response, 200, setup());
      const raw = await text(request);
      if (path === "/manufacturer-calls" && request.method === "POST") {
        if (request.headers.authorization !== `Bearer ${credentials.manufacturerCalls}`) return json(response, 401, {});
        const { service, token, appId, payload, check, workspace } = JSON.parse(raw);
        if (check === "ows.native-calls.v1" && workspace && !token) return json(response, 200, { protocol: check });
        if (!/^[0-9a-f]{64}$/.test(request.headers["idempotency-key"] ?? "") || !appId || !payload?.call) return json(response, 400, {});
        received({ service, token, payload, type: "manufacturer-call", key: request.headers["idempotency-key"] });
        return json(response, 202, {});
      }
      if (path === "/stub/reset" && request.method === "POST") { pushes = []; refused = []; scripts.clear(); return json(response, 200, {}); }
      if (path === "/stub/script" && request.method === "POST") {
        const { token, responses } = parsed(raw) ?? {};
        scripts.set(token, [...(scripts.get(token) ?? []), ...(responses ?? [])]);
        return json(response, 200, {});
      }
      if (request.method !== "POST") return json(response, 404, {});
      const bearer = String(request.headers.authorization ?? "").replace(/^Bearer /i, "");
      const busy = (next) => json(response, 503, { error: "busy" }, next.retryAfter ? { "Retry-After": String(next.retryAfter) } : {});

      // Google: the service account's assertion for an access token, then the HTTP v1 API.
      if (path === "/fcm/token") {
        const input = form(raw);
        const assertion = jwt(input.assertion, fcmPublic, "RS256");
        if (input.grant_type !== "urn:ietf:params:oauth:grant-type:jwt-bearer" || !assertion || assertion.claims.iss !== credentials.fcm.email
          || assertion.claims.scope !== "https://www.googleapis.com/auth/firebase.messaging") {
          refuse("fcm", "The assertion was not the service account's.");
          return json(response, 400, { error: "invalid_grant" });
        }
        return json(response, 200, { access_token: grant("fcm"), expires_in: 3600, token_type: "Bearer" });
      }
      const fcm = /^\/fcm\/v1\/projects\/([^/]+)\/messages:send$/.exec(path);
      if (fcm) {
        if (!granted(bearer, "fcm")) { refuse("fcm", "No access token."); return json(response, 401, { error: { status: "UNAUTHENTICATED" } }); }
        if (decodeURIComponent(fcm[1]) !== credentials.fcm.project) return json(response, 403, { error: { status: "PERMISSION_DENIED" } });
        const { message } = parsed(raw) ?? {};
        if (!message?.token) return json(response, 400, { error: { status: "INVALID_ARGUMENT" } });
        const next = scripted(message.token);
        if (next?.gone) return json(response, 404, { error: { status: "NOT_FOUND", details: [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "UNREGISTERED" }] } });
        if (next?.busy) return busy(next);
        received({
          service: "fcm", token: message.token, title: message.notification?.title ?? "", body: message.notification?.body, image: message.notification?.image, payload: parsed(message.data?.ow),
          silent: !message.notification, priority: message.android?.priority, ttl: message.android?.ttl, collapse: message.android?.collapse_key,
        });
        return json(response, 200, { name: `projects/${credentials.fcm.project}/messages/${secret()}` });
      }

      // Huawei and Honor: an OAuth client's token, then a message with its tokens in a list.
      if (path === "/huawei/oauth2/v3/token" || path === "/honor/auth/token") {
        const service = path.startsWith("/huawei") ? "huawei" : "honor";
        const input = form(raw);
        const client = service === "huawei" ? credentials.huawei.appId : credentials.honor.clientId;
        if (input.grant_type !== "client_credentials" || input.client_id !== client || input.client_secret !== credentials[service].secret) {
          refuse(service, "The client's secret was wrong.");
          return json(response, 400, { error: 1101, error_description: "invalid client" });
        }
        return json(response, 200, { access_token: grant(service), expires_in: 3600, token_type: "Bearer" });
      }
      const huawei = /^\/huawei\/v1\/([^/]+)\/messages:send$/.exec(path);
      if (huawei) {
        if (!granted(bearer, "huawei") || huawei[1] !== credentials.huawei.appId) { refuse("huawei", "No access token."); return json(response, 401, { code: "80200001", msg: "Oauth authentication error" }); }
        const { message } = parsed(raw) ?? {};
        const token = message?.token?.[0];
        if (!token) return json(response, 400, { code: "80100001", msg: "Invalid parameters" });
        const next = scripted(token);
        if (next?.gone) return json(response, 200, { code: "80300007", msg: "All the tokens are invalid", requestId: secret() });
        if (next?.busy) return busy(next);
        received({
          service: "huawei", token, title: message.notification?.title ?? "", body: message.notification?.body, payload: parsed(message.data), silent: !message.notification,
          priority: message.android?.urgency, ttl: message.android?.ttl, category: message.android?.category,
        });
        return json(response, 200, { code: "80000000", msg: "Success", requestId: secret() });
      }
      const honor = /^\/honor\/api\/v1\/([^/]+)\/sendMessage$/.exec(path);
      if (honor) {
        if (!granted(bearer, "honor") || honor[1] !== credentials.honor.appId || !request.headers.timestamp) { refuse("honor", "No access token."); return json(response, 401, { code: 80200001, message: "authentication failed" }); }
        const message = parsed(raw) ?? {};
        const token = message.token?.[0];
        if (!token) return json(response, 400, { code: 80100001, message: "invalid parameters" });
        const next = scripted(token);
        if (next?.gone) return json(response, 200, { code: 80100000, message: "some tokens are invalid", data: { sendResult: false, failTokens: [token], expireTokens: [] } });
        if (next?.busy) return busy(next);
        received({ service: "honor", token, title: message.notification?.title ?? "", body: message.notification?.body, payload: parsed(message.data), silent: !message.notification, ttl: message.android?.ttl });
        return json(response, 200, { code: 200, message: "success", data: { sendResult: true, requestId: secret(), failTokens: [], expireTokens: [] } });
      }

      // Xiaomi: the app's secret on every request, the message as a form.
      if (path === "/xiaomi/v3/message/regid") {
        if (request.headers.authorization !== `key=${credentials.xiaomi.secret}`) { refuse("xiaomi", "The app secret was wrong."); return json(response, 401, { result: "error", code: 21301, reason: "authentication failed" }); }
        const input = form(raw);
        const next = scripted(input.registration_id);
        if (next?.gone) return json(response, 200, { result: "ok", code: 0, data: { bad_regids: input.registration_id }, description: "success" });
        if (next?.busy) return busy(next);
        received({
          service: "xiaomi", token: input.registration_id, title: input.title ?? "", body: input.description || undefined, payload: parsed(input.payload), silent: input.pass_through === "1",
          package: input.restricted_package_name, ttl: input.time_to_live,
        });
        return json(response, 200, { result: "ok", code: 0, data: { id: secret() }, description: "success", info: "Received push messages for 1 regid" });
      }

      // OPPO: a token for a signature over the time, then the message as JSON inside a form.
      if (path === "/oppo/server/v1/auth") {
        const input = form(raw);
        if (input.app_key !== credentials.oppo.appKey || input.sign !== digest("sha256", `${input.app_key}${input.timestamp}${credentials.oppo.secret}`)) {
          refuse("oppo", "The signature was wrong.");
          return json(response, 200, { code: 15, message: "signature error" });
        }
        return json(response, 200, { code: 0, message: "Success", data: { auth_token: grant("oppo"), create_time: Date.now() } });
      }
      if (path === "/oppo/server/v1/message/notification/unicast") {
        if (!granted(request.headers.auth_token, "oppo")) { refuse("oppo", "No auth token."); return json(response, 200, { code: 11, message: "Invalid AuthToken" }); }
        const message = parsed(form(raw).message) ?? {};
        const next = scripted(message.target_value);
        if (next?.gone) return json(response, 200, { code: 10000, message: "Invalid RegistrationId" });
        if (next?.busy) return busy(next);
        received({
          service: "oppo", token: message.target_value, title: message.notification?.title ?? "", body: message.notification?.content,
          payload: parsed(parsed(message.notification?.action_parameters)?.ow), ttl: message.notification?.off_line_ttl,
        });
        return json(response, 200, { code: 0, message: "Success", data: { messageId: secret() } });
      }

      // vivo: a token for a signature over the time, then the message as JSON.
      if (path === "/vivo/message/auth") {
        const input = parsed(raw) ?? {};
        if (String(input.appId) !== credentials.vivo.appId || input.sign !== digest("md5", `${input.appId}${input.appKey}${input.timestamp}${credentials.vivo.secret}`)) {
          refuse("vivo", "The signature was wrong.");
          return json(response, 200, { result: 10202, desc: "sign error" });
        }
        return json(response, 200, { result: 0, desc: "success", authToken: grant("vivo") });
      }
      if (path === "/vivo/message/send") {
        if (!granted(request.headers.authtoken, "vivo")) { refuse("vivo", "No auth token."); return json(response, 200, { result: 10000, desc: "authToken invalid" }); }
        const message = parsed(raw) ?? {};
        const next = scripted(message.regId);
        if (next?.gone) return json(response, 200, { result: 10302, desc: "regId invalid" });
        if (next?.busy) return busy(next);
        received({ service: "vivo", token: message.regId, title: message.title ?? "", body: message.content, payload: parsed(message.clientCustomMap?.ow), ttl: message.timeToLive, classification: message.classification });
        return json(response, 200, { result: 0, desc: "success", taskId: secret() });
      }
      json(response, 404, {});
    } catch (error) {
      json(response, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });

  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  await new Promise((resolve) => apns.listen(apnsPort, "127.0.0.1", resolve));
  const actual = server.address().port;
  const actualApns = apns.address().port;
  const base = `http://127.0.0.1:${actual}`;
  const sessions = new Set();
  apns.on("session", (session) => { sessions.add(session); session.on("close", () => sessions.delete(session)); });

  /** What points a workspace at this stand-in: the addresses its providers call, and the credentials they present. */
  function setup() {
    return {
      endpoints: {
        "notifications.oemCalls.endpoint": `${base}/manufacturer-calls`,
        "notifications.apns.endpoint": `http://127.0.0.1:${actualApns}`, "notifications.apns.sandboxEndpoint": `http://127.0.0.1:${actualApns}`,
        "notifications.fcm.endpoint": `${base}/fcm`, "notifications.fcm.tokenEndpoint": `${base}/fcm/token`,
        "notifications.huawei.endpoint": `${base}/huawei`, "notifications.huawei.tokenEndpoint": `${base}/huawei/oauth2/v3/token`,
        "notifications.honor.endpoint": `${base}/honor`, "notifications.honor.tokenEndpoint": `${base}/honor/auth/token`,
        "notifications.xiaomi.endpoint": `${base}/xiaomi`, "notifications.oppo.endpoint": `${base}/oppo`, "notifications.vivo.endpoint": `${base}/vivo`,
      },
      values: {
        "notifications.apns.keyId": credentials.apns.keyId, "notifications.apns.teamId": credentials.apns.teamId,
        "notifications.huawei.appId": credentials.huawei.appId, "notifications.honor.appId": credentials.honor.appId, "notifications.honor.clientId": credentials.honor.clientId,
        "notifications.oppo.appKey": credentials.oppo.appKey, "notifications.vivo.appId": credentials.vivo.appId, "notifications.vivo.appKey": credentials.vivo.appKey,
      },
      secrets: {
        "notifications.oemCalls.token": credentials.manufacturerCalls,
        "notifications.apns.key": credentials.apns.key,
        "notifications.fcm.serviceAccount": JSON.stringify({ type: "service_account", project_id: credentials.fcm.project, client_email: credentials.fcm.email, private_key: credentials.fcm.key }),
        "notifications.huawei.appSecret": credentials.huawei.secret, "notifications.honor.clientSecret": credentials.honor.secret, "notifications.xiaomi.appSecret": credentials.xiaomi.secret,
        "notifications.oppo.masterSecret": credentials.oppo.secret, "notifications.vivo.appSecret": credentials.vivo.secret,
      },
    };
  }

  return {
    port: actual,
    apnsPort: actualApns,
    url: base,
    setup,
    pushes: () => pushes,
    refused: () => refused,
    script: (token, responses) => { scripts.set(token, [...(scripts.get(token) ?? []), ...responses]); },
    reset: () => { pushes = []; refused = []; scripts.clear(); },
    close: () => new Promise((resolve) => {
      for (const session of sessions) session.destroy();
      server.closeAllConnections?.();
      apns.close(() => server.close(() => resolve()));
    }),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const services = await startPushServices({ port: Number(process.env.PORT ?? 0), apnsPort: Number(process.env.APNS_PORT ?? 0) });
  console.log(JSON.stringify({ port: services.port, apnsPort: services.apnsPort }));
}
