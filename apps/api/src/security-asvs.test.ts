import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { LIVE_PROTOCOL, LIVE_ROUTE, type LiveServerMessage } from "@open-workspace/core/live";
import { transportSettingKeys } from "@open-workspace/core/transport";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { readConfig } from "@open-workspace/server-core/config";
import type { ServerModule } from "@open-workspace/server-core/module";
import { checkedKey } from "@open-workspace/server-core/storage/memory";
import { createLogger, mask } from "./logs.ts";
import { compose, installed } from "./server.ts";
import { accountsServer, PAGE, type Headers } from "./testing.ts";

/*
 * OWASP ASVS Level 2 security regression suite (BP49; SEC-001, SEC-002, SEC-AT-01).
 *
 * Verifies security response headers, uploaded active-markup sandboxing, cross-origin state-changing
 * request and WebSocket CSWSH rejection, unauthenticated refusal across HTTP and MCP, cross-organization
 * isolation and non-admin refusal, sanitized internal error responses and secret masking, and path-traversal
 * plus prototype-pollution payload rejection on both SQLite and PostgreSQL.
 */

type Engine = "sqlite" | "postgres";
const TRUSTED_PROXY = "10.0.0.1";
const UNTRUSTED_PEER = "203.0.113.5";

/** Test-only module that throws raw internal errors containing sensitive strings to prove sanitization. */
const faultModule: ServerModule = {
  manifest: { id: "asvsfault", version: "0.1.0", platform: 1, testing: true },
  start(context) {
    context.app.get("/workspace-api/testing/asvs-fault", { preHandler: context.allow("read"), schema: { hide: true } }, async () => {
      throw new Error("SELECT password_hash FROM accounts WHERE url='postgres://workspace:SuperSecretDbPass@db:5432/ow' at /etc/workspace/secret.key");
    });
    return {
      capabilities: [{
        definition: {
          id: "asvsfault.boom.run", version: 1, module: "asvsfault", kind: "query", effect: "none",
          idempotent: true, openWorld: false, channels: ["http", "mcp"], execution: "inline",
          requires: { scopes: ["read"] }, description: "Test-only fault capability for error sanitization.",
          acts: [{ act: "read", resource: "workspace.deployment" }],
          input: { type: "object", properties: {}, additionalProperties: false },
          output: { type: "object", properties: {} },
        },
        async run() {
          throw new Error("SELECT secret_value FROM workspace_secrets -- Bearer leakToken123 -- /var/lib/ow/secret.key");
        },
      }],
    };
  },
};

async function startWorkspace(context: TestContext, engine: Engine) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());
  const webRoot = mkdtempSync(join(tmpdir(), "ow-asvs-web-"));
  context.after(() => removeTestDirectory(webRoot));
  writeFileSync(join(webRoot, "index.html"), "<!doctype html><html><body>Workspace</body></html>");
  mkdirSync(join(webRoot, "embed", "picker"), { recursive: true });
  writeFileSync(join(webRoot, "embed", "picker", "index.html"), "<!doctype html><html><body>Picker</body></html>");

  const workspace = await accountsServer(context, {
    WORKSPACE_TRUSTED_PROXIES: TRUSTED_PROXY,
    WORKSPACE_WEB_ROOT: webRoot,
    WORKSPACE_TESTING: "1",
    ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }, [...installed, faultModule]);

  const host = new URL(workspace.config.url!).host;
  const inject = async (
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    payload?: object | string | Buffer,
    headers: Headers = {},
    remoteAddress = "127.0.0.1",
  ) => {
    const response = await workspace.server.app.inject({
      method, url, payload, remoteAddress, headers: { host, ...headers },
    });
    const text = response.body;
    let body: unknown = text;
    if (text.startsWith("{") || text.startsWith("[")) {
      try { body = JSON.parse(text); } catch { body = text; }
    }
    return { status: response.statusCode, headers: response.headers, body, text };
  };
  const cap = (id: string, input: object, headers: Headers = {}, remoteAddress = "127.0.0.1") =>
    inject("POST", `/workspace-api/capabilities/${id}`, input, headers, remoteAddress);
  const mcpCall = (name: string, args: object, headers: Headers = {}, remoteAddress = "127.0.0.1") =>
    inject("POST", "/workspace-api/mcp?toolsets=all", {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: name.replaceAll(".", "_"), arguments: args },
    }, { ...headers, accept: "application/json, text/event-stream" }, remoteAddress);

  const ada = await workspace.person("ada", "owner", "default");
  const bob = await workspace.person("bob", "member", "default");
  await workspace.organization("org-b", "Organization B");
  const carol = await workspace.person("carol", "owner", "org-b");

  // Open administration over MCP in Org A so admin-refusal checks exercise the full MCP admin path too.
  assert.equal((await cap("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada)).status, 200);
  const adaApp = await workspace.app("Ada CLI", ada, "read write administer");
  const bobApp = await workspace.app("Bob CLI", bob, "read write");
  const carolApp = await workspace.app("Carol CLI", carol, "read write");

  return { workspace, ada, bob, carol, adaApp, bobApp, carolApp, inject, cap, mcpCall };
}

for (const engine of ["sqlite", "postgres"] as const) {
  const label = engine === "sqlite" ? "SQLite" : "PostgreSQL";

  test(`SEC-AT-01 on ${label}: baseline security headers, active-markup sandboxing, HSTS, and embed framing compatibility`, async (context) => {
    const { ada, adaApp, inject, cap, mcpCall } = await startWorkspace(context, engine);

    // Authenticated session, Drive list, HTTP capability, and MCP responses carry full API security headers.
    const sessionRes = await inject("GET", "/workspace-api/session", undefined, ada);
    assert.equal(sessionRes.status, 200);
    assert.equal(sessionRes.headers["x-content-type-options"], "nosniff");
    assert.equal(sessionRes.headers["referrer-policy"], "no-referrer");
    assert.equal(sessionRes.headers["x-frame-options"], "DENY");
    assert.equal(sessionRes.headers["content-security-policy"], "frame-ancestors 'none'");
    assert.equal(sessionRes.headers["cache-control"], "no-store");
    assert.match(String(sessionRes.headers["permissions-policy"]), /geolocation=\(\)/);
    assert.equal(sessionRes.headers["strict-transport-security"], undefined);

    const capRes = await cap("drive.file.list", {}, ada);
    assert.equal(capRes.status, 200);
    assert.equal(capRes.headers["x-content-type-options"], "nosniff");
    assert.equal(capRes.headers["referrer-policy"], "no-referrer");
    assert.equal(capRes.headers["x-frame-options"], "DENY");
    assert.equal(capRes.headers["content-security-policy"], "frame-ancestors 'none'");
    assert.equal(capRes.headers["cache-control"], "no-store");

    const mcpRes = await mcpCall("drive.file.list", {}, adaApp.headers);
    assert.equal(mcpRes.status, 200);
    assert.equal(mcpRes.headers["x-content-type-options"], "nosniff");
    assert.equal(mcpRes.headers["referrer-policy"], "no-referrer");
    assert.equal(mcpRes.headers["x-frame-options"], "DENY");
    assert.equal(mcpRes.headers["content-security-policy"], "frame-ancestors 'none'");
    assert.equal(mcpRes.headers["cache-control"], "no-store");

    // Main web entry is protected against clickjacking; /embed/* remains frameable by approved portals.
    const rootPage = await inject("GET", "/");
    assert.equal(rootPage.status, 200);
    assert.equal(rootPage.headers["x-content-type-options"], "nosniff");
    assert.equal(rootPage.headers["x-frame-options"], "SAMEORIGIN");
    assert.equal(rootPage.headers["referrer-policy"], "strict-origin-when-cross-origin");

    const embedPage = await inject("GET", "/embed/picker/index.html");
    assert.equal(embedPage.status, 200);
    assert.equal(embedPage.headers["x-content-type-options"], "nosniff");
    assert.equal(embedPage.headers["x-frame-options"], undefined);
    assert.equal(embedPage.headers["content-security-policy"], undefined);

    // Uploaded active markup (HTML / SVG) served from Drive is sandboxed and forced as attachment.
    for (const sample of [
      { name: "xss.html", mediaType: "text/html", bytes: "<html><script>alert(1)</script></html>" },
      { name: "xss.svg", mediaType: "image/svg+xml", bytes: '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>' },
    ]) {
      const created = await inject("POST", "/workspace-api/files", { kind: "upload", name: sample.name, parentId: null, mediaType: sample.mediaType }, ada);
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const id = (created.body as { id: string }).id;
      const uploaded = await inject("PUT", `/workspace-api/files/${id}/bytes`, Buffer.from(sample.bytes), { ...ada, "content-type": "application/octet-stream" });
      assert.equal(uploaded.status, 200, JSON.stringify(uploaded.body));
      const fetched = await inject("GET", `/workspace-api/files/${id}/content`, undefined, ada);
      assert.equal(fetched.status, 200);
      assert.equal(fetched.headers["x-content-type-options"], "nosniff");
      assert.equal(fetched.headers["content-security-policy"], "default-src 'none'; sandbox");
      assert.equal(fetched.headers["cross-origin-resource-policy"], "same-origin");
      assert.equal(fetched.headers["content-disposition"], "attachment");
      assert.match(String(fetched.headers["cache-control"]), /no-store/);
    }

    // HSTS emitted strictly over verified TLS when identity.requireEncryptedConnections is enabled.
    const httpsHeaders = (base: Headers): Headers => ({ ...base, "x-forwarded-proto": "https" });
    assert.equal((await cap("admin.setting.change", { key: transportSettingKeys.requireEncrypted, value: true, expectedVersion: 0 }, httpsHeaders(ada), TRUSTED_PROXY)).status, 200);

    const hstsHttp = await cap("drive.file.list", {}, httpsHeaders(ada), TRUSTED_PROXY);
    assert.equal(hstsHttp.status, 200);
    assert.equal(hstsHttp.headers["strict-transport-security"], "max-age=31536000; includeSubDomains");

    const hstsMcp = await mcpCall("drive.file.list", {}, httpsHeaders(adaApp.headers), TRUSTED_PROXY);
    assert.equal(hstsMcp.status, 200);
    assert.equal(hstsMcp.headers["strict-transport-security"], "max-age=31536000; includeSubDomains");

    // Spoofed X-Forwarded-Proto from an untrusted peer is refused and never emits HSTS.
    const spoofed = await cap("drive.file.list", {}, httpsHeaders(ada), UNTRUSTED_PEER);
    assert.equal(spoofed.status, 403);
    assert.equal(spoofed.headers["strict-transport-security"], undefined);
  });

  test(`SEC-AT-01 on ${label}: cross-origin Origin rejection, unauthenticated refusal, cross-org isolation, and admin enforcement`, async (context) => {
    const { workspace, ada, bob, carol, adaApp, bobApp, carolApp, inject, cap, mcpCall } = await startWorkspace(context, engine);

    // Cross-origin Origin header rejected (403) on state-changing HTTP and MCP requests.
    const evilOrigins = ["https://evil.example", "null", "http://127.0.0.1:9999"];
    for (const origin of evilOrigins) {
      const capCross = await cap("drive.file.list", {}, { ...ada, origin });
      assert.equal(capCross.status, 403, `capability with Origin ${origin}`);
      assert.equal(capCross.headers["cache-control"], "no-store");

      const fileCross = await inject("POST", "/workspace-api/files", { kind: "doc", name: "CSRF", parentId: null }, { ...ada, origin });
      assert.equal(fileCross.status, 403, `POST /files with Origin ${origin}`);

      const switchCross = await inject("PUT", "/workspace-api/session/workspace", { workspace: "default" }, { ...ada, origin });
      assert.equal(switchCross.status, 403, `PUT /session/workspace with Origin ${origin}`);

      const mcpCross = await mcpCall("drive.file.list", {}, { ...adaApp.headers, origin });
      assert.equal(mcpCross.status, 403, `MCP with Origin ${origin}`);
    }

    // Protocol-exempt cross-origin form POST endpoints (SAML 2.0 ACS and OIDC RP-Initiated Logout)
    // must bypass the global Origin guard so their own protocol handlers validate the request.
    for (const origin of ["https://idp.example", "null"]) {
      const samlAcs = await inject(
        "POST",
        "/workspace-api/auth/saml/nonexistent-provider/acs",
        "SAMLResponse=invalid",
        { origin, "content-type": "application/x-www-form-urlencoded" },
      );
      assert.notEqual(samlAcs.status, 403, `SAML ACS with Origin ${origin} should reach route handler, not global 403`);

      const oidcLogout = await inject(
        "POST",
        "/workspace-api/oauth/logout",
        { client_id: "unknown", confirm: true },
        { ...ada, origin },
      );
      assert.notEqual(oidcLogout.status, 403, `OIDC logout with Origin ${origin} should reach route handler, not global 403`);
    }

    // Unauthenticated requests are refused (401) across protected HTTP routes and MCP.
    for (const [method, url, payload] of [
      ["GET", "/workspace-api/files", undefined],
      ["POST", "/workspace-api/files", { kind: "doc", name: "Anon", parentId: null }],
      ["GET", "/workspace-api/capabilities", undefined],
      ["POST", "/workspace-api/capabilities/drive.file.list", {}],
      ["POST", "/workspace-api/capabilities/admin.setting.list", { scope: "organization" }],
      ["PUT", "/workspace-api/session/workspace", { workspace: "default" }],
      ["GET", "/workspace-api/embed/session", undefined],
    ] as const) {
      const res = await inject(method, url, payload);
      assert.equal(res.status, 401, `${method} ${url} must require authentication`);
    }
    const anonMcp = await mcpCall("drive.file.list", {});
    assert.equal(anonMcp.status, 401);
    assert.match(String(anonMcp.headers["www-authenticate"]), /^Bearer resource_metadata=/);

    // Cross-organization isolation: Org A file is invisible and untouchable to Org B's owner over HTTP and MCP.
    const created = await inject("POST", "/workspace-api/files", { kind: "doc", name: "Org A Confidential", parentId: null }, ada);
    assert.equal(created.status, 201);
    const orgAFileId = (created.body as { id: string }).id;

    assert.equal((await inject("GET", `/workspace-api/files/${orgAFileId}`, undefined, carol)).status, 404);
    assert.equal((await inject("PATCH", `/workspace-api/files/${orgAFileId}`, { name: "Tampered" }, carol)).status, 404);
    assert.equal((await inject("DELETE", `/workspace-api/files/${orgAFileId}`, undefined, carol)).status, 404);
    assert.equal((await cap("drive.file.read", { id: orgAFileId }, carol)).status, 404);
    assert.equal((await cap("drive.access.grant", { id: orgAFileId, subject: { kind: "user", id: "carol" }, role: "editor" }, carol)).status, 404);
    const carolMcpRead = await mcpCall("drive.file.read", { id: orgAFileId }, carolApp.headers);
    assert.equal(carolMcpRead.status, 200);
    assert.equal((carolMcpRead.body as { result?: { isError?: boolean } }).result?.isError, true);

    // Non-admin member Bob is refused administrative capabilities over HTTP and MCP.
    for (const [id, input] of [
      ["admin.setting.list", { scope: "organization" }],
      ["admin.setting.change", { key: "workspace.mcpAdministration", value: false, expectedVersion: 1 }],
      ["workspace.module.turn", { module: "sites", on: false }],
    ] as const) {
      assert.equal((await cap(id, input, bob)).status, 403, `non-admin HTTP ${id}`);
      const bobMcp = await mcpCall(id, input, bobApp.headers);
      assert.ok(
        bobMcp.status === 403 || (bobMcp.body as { result?: { isError?: boolean }; error?: unknown }).result?.isError === true || Boolean((bobMcp.body as { error?: unknown }).error),
        `non-admin MCP ${id} must be refused`,
      );
    }

    // Sign-out invalidates the session immediately on subsequent requests.
    const transient = await workspace.person("temp", "member", "default");
    assert.equal((await inject("GET", "/workspace-api/files", undefined, transient)).status, 200);
    const signedOut = await inject("POST", "/workspace-api/sign-out", undefined, transient);
    assert.equal(signedOut.status, 204);
    assert.equal((await inject("GET", "/workspace-api/files", undefined, transient)).status, 401);
  });

  test(`SEC-AT-01 on ${label}: error sanitization, path traversal, and prototype pollution rejection`, async (context) => {
    const { ada, adaApp, inject, cap, mcpCall } = await startWorkspace(context, engine);

    // Unhandled HTTP 500 error never leaks SQL, DB credentials, file paths, or stack traces.
    const httpFault = await inject("GET", "/workspace-api/testing/asvs-fault", undefined, ada);
    assert.equal(httpFault.status, 500);
    assert.equal(httpFault.headers["cache-control"], "no-store");
    assert.deepEqual(httpFault.body, { code: "internal", message: "An internal error occurred." });
    assert.doesNotMatch(httpFault.text, /SELECT|SuperSecretDbPass|secret\.key|password_hash|at\s+\//i);

    // Unhandled HTTP capability 500 error never leaks SQL, tokens, file paths, or stack traces.
    const capFault = await cap("asvsfault.boom.run", {}, ada);
    assert.equal(capFault.status, 500);
    assert.equal(capFault.headers["cache-control"], "no-store");
    assert.equal((capFault.body as { code?: string; message?: string }).code, "internal");
    assert.equal((capFault.body as { code?: string; message?: string }).message, "An internal error occurred.");
    assert.doesNotMatch(capFault.text, /SELECT|leakToken123|secret\.key|workspace_secrets|at\s+\//i);

    // Unhandled MCP internal error never leaks SQL, tokens, file paths, or stack traces.
    const mcpFault = await mcpCall("asvsfault.boom.run", {}, adaApp.headers);
    assert.equal(mcpFault.status, 200);
    assert.equal((mcpFault.body as { result?: { isError?: boolean } }).result?.isError, true);
    assert.doesNotMatch(mcpFault.text, /SELECT|leakToken123|secret\.key|workspace_secrets|at\s+\//i);

    // Path traversal attempts on blob keys, file links, and Drive routes are rejected.
    for (const badKey of ["../secret.key", "..", ".env", "a/b", "a\\b", ""]) {
      assert.throws(() => checkedKey(badKey), /not a key a store keeps/);
    }
    assert.equal((await inject("GET", "/d/..%2F..%2Fetc%2Fpasswd")).status, 400);
    const badFileContent = await inject("GET", "/workspace-api/files/..%2F..%2Fsecret.key/content", undefined, ada);
    assert.ok(badFileContent.status === 400 || badFileContent.status === 404, `unexpected status ${badFileContent.status}`);

    // Prototype pollution JSON payloads are rejected (400) without mutating Object.prototype.
    for (const payload of [
      '{"__proto__":{"asvsPolluted":true}}',
      '{"constructor":{"prototype":{"asvsPolluted":true}}}',
    ]) {
      const capProto = await inject("POST", "/workspace-api/capabilities/drive.file.list", payload, { ...ada, "content-type": "application/json" });
      assert.equal(capProto.status, 400, `capability proto payload rejected: ${payload}`);
      assert.equal(({} as { asvsPolluted?: unknown }).asvsPolluted, undefined);

      const mcpProto = await inject("POST", "/workspace-api/mcp?toolsets=all", payload, {
        ...adaApp.headers, "content-type": "application/json", accept: "application/json, text/event-stream",
      });
      assert.equal(mcpProto.status, 400, `MCP proto payload rejected: ${payload}`);
      assert.equal(({} as { asvsPolluted?: unknown }).asvsPolluted, undefined);
    }
  });
}

test("SEC-AT-01: local mode rejects cross-origin state-changing requests and live WebSocket rejects spoofed X-Forwarded-Host", async (context) => {
  // 1. Local mode CSRF/Origin defense.
  const data = mkdtempSync(join(tmpdir(), "ow-asvs-local-"));
  context.after(() => removeTestDirectory(data));
  const localConfig = readConfig({
    WORKSPACE_DATA: data, WORKSPACE_AUTH: "local", WORKSPACE_URL: PAGE,
    WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process", WORKSPACE_WORKER: "off",
  });
  const localServer = await compose(localConfig);
  context.after(() => localServer.close());
  const host = new URL(PAGE).host;

  const evilLocal = await localServer.app.inject({
    method: "POST", url: "/workspace-api/files",
    headers: { host, origin: "https://evil.example", "content-type": "application/json" },
    payload: { kind: "doc", name: "Local CSRF", parentId: null },
  });
  assert.equal(evilLocal.statusCode, 403);

  const okLocal = await localServer.app.inject({
    method: "POST", url: "/workspace-api/files",
    headers: { host, origin: PAGE, "content-type": "application/json" },
    payload: { kind: "doc", name: "Local Same Origin", parentId: null },
  });
  assert.equal(okLocal.statusCode, 201);

  // 1b. Local mode without WORKSPACE_URL canonicalizes Host (default port / mixed case allowed, authority injection rejected).
  const dataNoUrl = mkdtempSync(join(tmpdir(), "ow-asvs-local-nourl-"));
  context.after(() => removeTestDirectory(dataNoUrl));
  const localNoUrl = await compose(readConfig({
    WORKSPACE_DATA: dataNoUrl, WORKSPACE_AUTH: "local",
    WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process", WORKSPACE_WORKER: "off",
  }));
  context.after(() => localNoUrl.close());

  for (const hostHeader of ["localhost:80", "LOCALHOST:80", "LocalHost"]) {
    const canon = await localNoUrl.app.inject({
      method: "POST", url: "/workspace-api/files",
      headers: { host: hostHeader, origin: "http://localhost", "content-type": "application/json" },
      payload: { kind: "doc", name: `Canon ${hostHeader}`, parentId: null },
    });
    assert.equal(canon.statusCode, 201, `canonical Host ${hostHeader} with http://localhost should succeed`);
  }
  const injectedHost = await localNoUrl.app.inject({
    method: "POST", url: "/workspace-api/files",
    headers: { host: "evil.example@localhost:3010", origin: "http://localhost:3010", "content-type": "application/json" },
    payload: { kind: "doc", name: "Authority Injection", parentId: null },
  });
  assert.equal(injectedHost.statusCode, 403, "Host header with authority injection (@) must be rejected");

  // 2. Live WebSocket CSWSH: spoofed X-Forwarded-Host must NOT bypass Origin validation.
  const workspace = await accountsServer(context);
  await workspace.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = workspace.server.app.server.address() as AddressInfo;
  const ada = await workspace.person("ada", "member");
  const ws = new WebSocket(`ws://127.0.0.1:${port}${LIVE_ROUTE}`, {
    protocols: [LIVE_PROTOCOL],
    headers: { cookie: ada.cookie, origin: "https://evil.example", "x-forwarded-host": "evil.example" },
  });
  context.after(() => ws.close());
  const received: LiveServerMessage[] = [];
  ws.onmessage = (event) => received.push(JSON.parse(String(event.data)));
  const closed = await new Promise<{ code: number }>((resolve, reject) => {
    ws.onclose = (event) => resolve({ code: event.code });
    ws.onerror = () => reject(new Error("WebSocket error"));
  });
  assert.equal(closed.code, 1008);
  assert.equal(received[0]?.type, "error");
  assert.equal((received[0] as { code?: string }).code, "forbidden");
});

test("SEC-AT-01: log masking redacts __Host- session cookies, embed tokens, webhook secrets, and sensitive keys", () => {
  assert.equal(mask("Cookie: __Host-ow_session=abc123def; __Host-ow_sign_in=xyz789"), "Cookie: ow_session=***; ow_sign_in=***");
  assert.equal(mask("embed token owe_abcDEF123456_xyz and webhook whsec_aGVsbG8td29ybGQ="), "embed token owe_*** and webhook whsec_***");

  const lines: string[] = [];
  const logger = createLogger({ format: "json", level: "info", write: (line) => lines.push(line) });
  logger.info("auth check", {
    password: "MySuperPassword123",
    clientSecret: "cs_live_999",
    access_token: "tok_abc",
    cookie: "__Host-ow_session=secretvalue",
    safe: "visible",
  });
  const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
  assert.equal(parsed.password, "***");
  assert.equal(parsed.clientSecret, "***");
  assert.equal(parsed.access_token, "***");
  assert.equal(parsed.cookie, "***");
  assert.equal(parsed.safe, "visible");
  assert.doesNotMatch(lines[0], /MySuperPassword123|cs_live_999|tok_abc|secretvalue/);
});
