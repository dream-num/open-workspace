import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import {
  INCOMING_WEBHOOK_ROUTE,
  INCOMING_WEBHOOK_STARTER_KEY,
  INCOMING_WEBHOOKS_ENABLED_SETTING,
  flowDslVersion,
  type FlowDocument,
  type FlowRunView,
  type FlowView,
  type IncomingWebhookListView,
  type IncomingWebhookView,
  type IncomingWebhookWithSecret,
} from "@open-workspace/automation-server/flows";
import { SECRET_PREFIX } from "@open-workspace/core/subscription";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP52 Step C — Incoming-Webhook Flow Starter (2026-12-06 supplement section C.5, Issue #1201):
 * End-to-end dual-DB (SQLite + PostgreSQL) acceptance suite over HTTP and MCP covering:
 * - Secret shown ONCE on create & rotate; sealed at rest; never returned on get/list/update or leaked in audit.
 * - Standard Webhooks (default) constant-time HMAC-SHA256 verification, ±5-min timestamp freshness, and webhook-id replay rejection.
 * - Provider HMAC mode (custom signature header, prefix, hex/base64, optional timestamp & replay-id headers).
 * - Secret rotation immediately invalidating previous secret and accepting the new secret.
 * - JSON Schema payload validation rejecting missing fields, wrong types, and non-JSON with 400 + structured errors before run creation.
 * - Streaming body size cap (413 Payload Too Large, including real HTTP chunked transfer) and per-webhook + per-IP rate limits (429 + Retry-After).
 * - Strict execution identity: flow runs strictly as owner or administrator-bound active service account — NEVER as caller, no escalation, payload fields never override actor/workspace/role.
 * - Org-wide and per-department enable/disable policy (`automation.incomingWebhooks.enabled`) immediately blocking creation & triggers (403) with audit trails.
 * - Full HTTP & MCP capability parity (`automation.webhook.{create,get,list,update,rotatesecret,delete}`) and flow deletion cleanup.
 */

const MODULES = "files,drive,admin,organization,authorization,localization,notifications,automation";
const engines = ["sqlite", "postgres"] as const;
const needsPostgres = (engine: (typeof engines)[number]) =>
  engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL ? "requires the PostgreSQL test service" : false;

function signStandard(secret: string, id: string, timestamp: number, body: string) {
  const key = Buffer.from(secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret, "base64");
  const signed = Buffer.concat([Buffer.from(`${id}.${timestamp}.`, "utf8"), Buffer.from(body, "utf8")]);
  return {
    "content-type": "application/json",
    "webhook-id": id,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": `v1,${createHmac("sha256", key).update(signed).digest("base64")}`,
  };
}

function signProviderHex(secret: string, body: string, headerName: string, prefix = "") {
  const digest = createHmac("sha256", Buffer.from(secret, "utf8")).update(Buffer.from(body, "utf8")).digest("hex");
  return {
    "content-type": "application/json",
    [headerName]: `${prefix}${digest}`,
  };
}

function signProviderBase64WithTimestamp(secret: string, timestamp: number, body: string, sigHeader: string, tsHeader: string) {
  const signed = Buffer.concat([Buffer.from(`${timestamp}.`, "utf8"), Buffer.from(body, "utf8")]);
  const digest = createHmac("sha256", Buffer.from(secret, "utf8")).update(signed).digest("base64");
  return {
    "content-type": "application/json",
    [sigHeader]: digest,
    [tsHeader]: String(timestamp),
  };
}

function webhookPathOf(url: string): string {
  return new URL(url).pathname;
}

function webhookFlowDefinition(
  title: string,
  payloadSchema: Record<string, unknown>,
  steps: Record<string, unknown>[],
): FlowDocument {
  return {
    document: {
      dsl: flowDslVersion,
      namespace: "default",
      name: "incoming-webhook-flow",
      version: "1.0.0",
      title,
      metadata: {
        [INCOMING_WEBHOOK_STARTER_KEY]: { enabled: true },
      },
    },
    input: {
      schema: { format: "json", document: payloadSchema },
    },
    do: steps,
  } as FlowDocument;
}

async function waitForRun(
  ok: <T = Record<string, unknown>>(id: string, input: object, who: Headers) => Promise<T>,
  runId: string,
  who: Headers,
  timeoutMs = 15_000,
): Promise<FlowRunView> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const view = await ok<FlowRunView>("automation.run.get", { id: runId }, who);
    if (["done", "failed", "cancelled"].includes(view.state)) return view;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for flow run ${runId}`);
}

async function startWorld(context: TestContext, engine: (typeof engines)[number]) {
  const pgServer = engine === "postgres" ? await startTestPostgres() : undefined;
  const pgUrl = pgServer ? await pgServer.database() : undefined;
  if (pgServer) context.after(() => pgServer.stop());

  const world = await accountsServer(
    context,
    {
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      WORKSPACE_MODULES: MODULES,
      ...(pgUrl ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: pgUrl } : {}),
    },
    installed,
  );

  const { capability, database, mcp, server } = world;
  await database.accounts.addAdministrator("admin@example.com", Date.now());
  const admin = await world.person("admin", "owner");
  await database.accounts.claimAdministrator("admin@example.com", "admin");
  const ada = await world.person("ada", "member");
  const bob = await world.person("bob", "member");
  const cara = await world.person("cara", "member");

  const ok = async <T = Record<string, unknown>>(id: string, input: object, who: Headers): Promise<T> => {
    const result = await capability(id, input, who);
    assert.equal(result.status, 200, `${id}: ${JSON.stringify(result.body)}`);
    return result.body as T;
  };
  const fail = async (id: string, input: object, expectedStatus: number, who: Headers) => {
    const result = await capability(id, input, who);
    assert.equal(result.status, expectedStatus, `${id} expected ${expectedStatus}, got ${result.status}: ${JSON.stringify(result.body)}`);
    return result.body as { code?: string; message?: string; detail?: Record<string, unknown> };
  };
  const postWebhook = async (
    path: string,
    body: string,
    headers: Record<string, string>,
    remoteAddress?: string,
  ) => {
    const response = await server.app.inject({
      method: "POST",
      url: path,
      payload: body,
      headers,
      ...(remoteAddress ? { remoteAddress } : {}),
    });
    return {
      status: response.statusCode,
      headers: response.headers,
      body: response.body.startsWith("{") ? JSON.parse(response.body) : response.body,
    };
  };
  const tool = async <T = Record<string, unknown>>(name: string, args: object, who: Headers) => {
    const res = await mcp("tools/call", { name, arguments: args }, who);
    assert.equal(res.status, 200, `${name}: ${JSON.stringify(res.body)}`);
    const result = res.body.result as { isError?: boolean; structuredContent?: unknown; content: { text: string }[] };
    let value: unknown = result.structuredContent;
    if (value === undefined) {
      try { value = JSON.parse(result.content[0].text); } catch { value = result.content[0].text; }
    }
    return { isError: Boolean(result.isError), value: value as T, text: result.content[0].text };
  };
  const setSetting = async (
    key: string,
    value: unknown,
    scope: "organization" | "department" = "organization",
    departmentId?: string,
  ) => {
    const query = scope === "organization" ? { scope } : { scope, departmentId };
    const listed = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", query, admin);
    const version = listed.find((entry) => entry.key === key)?.own?.version ?? 0;
    await ok("admin.setting.change", {
      key,
      ...(value === undefined ? {} : { value }),
      expectedVersion: version,
      ...(scope === "department" ? { departmentId } : {}),
    }, admin);
  };

  return { world, server, database, admin, ada, bob, cara, ok, fail, postWebhook, tool, setSetting };
}

for (const engine of engines) {
  test(`${engine}: incoming-webhook starter — one-time secret, Standard Webhooks & Provider HMAC, rotation, schema, 413/429, execution identity, org/dept policy & MCP parity`,
    { skip: needsPostgres(engine), timeout: 120_000 },
    async (context) => {
      const { server, database, admin, ada, bob, cara, ok, fail, postWebhook, tool, setSetting } = await startWorld(context, engine);

      // Setup departments: Engineering (ada) and Sales (cara).
      const engDept = await ok<{ id: string }>("organization.department.create", { name: "Engineering", code: "ENG" }, admin);
      const salesDept = await ok<{ id: string }>("organization.department.create", { name: "Sales", code: "SLS" }, admin);
      await ok("organization.member.departments.set", { userId: "ada", primaryDepartmentId: engDept.id }, admin);
      await ok("organization.member.departments.set", { userId: "cara", primaryDepartmentId: salesDept.id }, admin);

      // 1. Create an incoming-webhook flow owned by Ada that creates a folder using validated `$workflow.input` fields.
      const orderSchema = {
        type: "object",
        additionalProperties: false,
        required: ["orderId", "customer", "amount"],
        properties: {
          orderId: { type: "string", pattern: "^ORD-[0-9]+$" },
          customer: { type: "string", minLength: 1, maxLength: 64 },
          amount: { type: "number", minimum: 1, maximum: 1_000_000 },
          actor: { type: "string" },
          userId: { type: "string" },
          role: { type: "string" },
          workspace: { type: "string" },
        },
      };
      const adaFlow = await ok<FlowView>("automation.flow.create", {
        name: "Order Intake Webhook",
        definition: webhookFlowDefinition("Order Intake Webhook", orderSchema, [
          {
            createFolder: {
              call: "drive.folder.create:1@default",
              with: { name: '${ "Order \\($workflow.input.orderId) - \\($workflow.input.customer)" }' },
              export: { as: "${ . }" },
            },
          },
        ]),
      }, ada);

      // Verify flow starter list filter includes `incoming_webhook`.
      const listedIncoming = await ok<FlowView[]>("automation.flow.list", { format: "document", starter: "incoming_webhook" }, ada);
      assert.ok(listedIncoming.some((entry) => entry.id === adaFlow.id));

      // Create webhook endpoint -> plaintext secret returned ONCE.
      const created = await ok<IncomingWebhookWithSecret>("automation.webhook.create", {
        flowId: adaFlow.id,
        hmacMode: "standard_webhooks",
        payloadSchema: orderSchema,
        maxBodyBytes: 4096,
        rateLimitPerMinute: 30,
      }, ada);
      assert.ok(created.secret.startsWith(SECRET_PREFIX));
      assert.ok(created.url.includes(`${INCOMING_WEBHOOK_ROUTE}/`));
      assert.equal(created.runAsKind, "owner");
      assert.equal(created.runAsId, "ada");
      assert.equal(created.secretConfigured, true);

      // Subsequent get/list/update NEVER return the secret!
      const got = await ok<IncomingWebhookView>("automation.webhook.get", { id: created.id }, ada);
      assert.equal("secret" in got, false);
      assert.equal(got.secretConfigured, true);

      const listed = await ok<IncomingWebhookListView>("automation.webhook.list", { flowId: adaFlow.id }, ada);
      assert.equal(listed.policyAllowed, true);
      assert.equal(listed.webhooks.length, 1);
      assert.equal("secret" in listed.webhooks[0], false);

      // Database row holds only sealed `secretRef`, never the plaintext secret.
      const storedRow = await database.automation.incomingWebhook("default", created.id);
      assert.ok(storedRow);
      assert.notEqual(storedRow.secretRef, created.secret);
      assert.equal(JSON.stringify(storedRow).includes(created.secret), false);

      // Turn Ada's flow ON.
      await ok("automation.flow.turnon", { id: adaFlow.id, revision: adaFlow.draftRevision }, ada);
      const hookPath = webhookPathOf(created.url);

      // 2. Standard Webhooks verification — unauthenticated external POST.
      const nowSec = Math.floor(Date.now() / 1000);
      const validPayload = JSON.stringify({
        orderId: "ORD-1001",
        customer: "Acme Corp",
        amount: 2500,
        // Spoofed identity fields must NEVER escalate or override actor/workspace/role!
        actor: "admin",
        userId: "admin",
        role: "owner",
        workspace: "other",
      });

      // Missing signature headers -> 401.
      const missingRes = await postWebhook(hookPath, validPayload, { "content-type": "application/json" });
      assert.equal(missingRes.status, 401);

      // Invalid signature -> 401.
      const badSigRes = await postWebhook(hookPath, validPayload, {
        "content-type": "application/json",
        "webhook-id": "msg_bad_sig",
        "webhook-timestamp": String(nowSec),
        "webhook-signature": "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      });
      assert.equal(badSigRes.status, 401);

      // Tampered body bytes -> 401.
      const tamperedHeaders = signStandard(created.secret, "msg_tampered", nowSec, validPayload);
      const tamperedRes = await postWebhook(hookPath, validPayload.replace("2500", "9999"), tamperedHeaders);
      assert.equal(tamperedRes.status, 401);

      // Expired timestamp (>5 min old) -> 401.
      const expiredHeaders = signStandard(created.secret, "msg_expired", nowSec - 360, validPayload);
      const expiredRes = await postWebhook(hookPath, validPayload, expiredHeaders);
      assert.equal(expiredRes.status, 401);

      // None of the rejected attempts created a run!
      assert.equal((await ok<unknown[]>("automation.run.list", { format: "document", flow: adaFlow.id }, ada)).length, 0);

      // Valid signed Standard Webhooks POST -> 202 and completes strictly as Ada!
      const validHeaders = signStandard(created.secret, "msg_valid_1", nowSec, validPayload);
      const accepted = await postWebhook(hookPath, validPayload, validHeaders);
      assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
      assert.equal(accepted.body.accepted, true);
      const run1 = await waitForRun(ok, accepted.body.runId as string, ada);
      assert.equal(run1.state, "done", JSON.stringify(run1));
      assert.equal(run1.actor?.id, "ada");
      assert.equal((await database.automation.documentRun("default", run1.id))?.actor.kind, "person");

      // Folder was created in Ada's Drive with validated payload data, NOT Bob's!
      const adaFiles = await ok<{ name: string }[]>("drive.file.list", {}, ada);
      assert.ok(adaFiles.some((f) => f.name === "Order ORD-1001 - Acme Corp"));
      const bobFiles = await ok<{ name: string }[]>("drive.file.list", {}, bob);
      assert.equal(bobFiles.some((f) => f.name === "Order ORD-1001 - Acme Corp"), false);

      // Replay of the exact same `webhook-id` is rejected with 401 (no second run created)!
      const replayRes = await postWebhook(hookPath, validPayload, validHeaders);
      assert.equal(replayRes.status, 401);
      assert.equal((await ok<unknown[]>("automation.run.list", { format: "document", flow: adaFlow.id }, ada)).length, 1);

      // 3. JSON Schema validation rejects missing fields, wrong types, and non-JSON with 400 + structured errors!
      const missingFieldBody = JSON.stringify({ orderId: "ORD-1002" });
      const schemaFail1 = await postWebhook(hookPath, missingFieldBody, signStandard(created.secret, "msg_schema_1", nowSec, missingFieldBody));
      assert.equal(schemaFail1.status, 400);
      assert.ok(Array.isArray(schemaFail1.body.detail?.errors) && schemaFail1.body.detail.errors.length >= 1);

      const wrongTypeBody = JSON.stringify({ orderId: "BAD-FORMAT", customer: "Acme", amount: "not-a-number" });
      const schemaFail2 = await postWebhook(hookPath, wrongTypeBody, signStandard(created.secret, "msg_schema_2", nowSec, wrongTypeBody));
      assert.equal(schemaFail2.status, 400);
      assert.ok(Array.isArray(schemaFail2.body.detail?.errors) && schemaFail2.body.detail.errors.length >= 2);

      const nonJsonBody = "not json at all";
      const nonJsonRes = await postWebhook(hookPath, nonJsonBody, signStandard(created.secret, "msg_non_json", nowSec, nonJsonBody));
      assert.equal(nonJsonRes.status, 400);
      assert.equal((await ok<unknown[]>("automation.run.list", { format: "document", flow: adaFlow.id }, ada)).length, 1);

      // 4. Secret rotation immediately invalidates old secret and accepts new secret!
      const rotated = await ok<IncomingWebhookWithSecret>("automation.webhook.rotatesecret", { id: created.id }, ada);
      assert.ok(rotated.secret.startsWith(SECRET_PREFIX));
      assert.notEqual(rotated.secret, created.secret);
      assert.ok(typeof rotated.rotatedAt === "number");
      assert.equal("secret" in (await ok<IncomingWebhookView>("automation.webhook.get", { id: created.id }, ada)), false);

      const bodyAfterRotate = JSON.stringify({ orderId: "ORD-1003", customer: "Beta LLC", amount: 500 });
      const oldSecretRes = await postWebhook(hookPath, bodyAfterRotate, signStandard(created.secret, "msg_old_secret", nowSec, bodyAfterRotate));
      assert.equal(oldSecretRes.status, 401);

      const newSecretRes = await postWebhook(hookPath, bodyAfterRotate, signStandard(rotated.secret, "msg_new_secret", nowSec, bodyAfterRotate));
      assert.equal(newSecretRes.status, 202, JSON.stringify(newSecretRes.body));
      const run2 = await waitForRun(ok, newSecretRes.body.runId as string, ada);
      assert.equal(run2.state, "done");

      // 5. Provider HMAC mode (hex with prefix + replay header, and base64 with timestamp.raw).
      const updatedProvider = await ok<IncomingWebhookView>("automation.webhook.update", {
        id: created.id,
        hmacMode: "provider_hmac",
        hmacConfig: {
          signatureHeader: "X-Hub-Signature-256",
          signaturePrefix: "sha256=",
          encoding: "hex",
          replayIdHeader: "X-Delivery-Id",
        },
      }, ada);
      assert.equal(updatedProvider.hmacMode, "provider_hmac");
      assert.equal("secret" in updatedProvider, false);

      const providerBody = JSON.stringify({ orderId: "ORD-2001", customer: "GitHub Co", amount: 88 });
      const badProviderRes = await postWebhook(hookPath, providerBody, {
        "content-type": "application/json",
        "x-hub-signature-256": "sha256=" + "0".repeat(64),
        "x-delivery-id": "gh-1",
      });
      assert.equal(badProviderRes.status, 401);

      const providerHeaders = {
        ...signProviderHex(rotated.secret, providerBody, "X-Hub-Signature-256", "sha256="),
        "X-Delivery-Id": "gh-2",
      };
      const goodProviderRes = await postWebhook(hookPath, providerBody, providerHeaders);
      assert.equal(goodProviderRes.status, 202, JSON.stringify(goodProviderRes.body));
      assert.equal((await waitForRun(ok, goodProviderRes.body.runId as string, ada)).state, "done");

      // Replay of provider delivery ID is rejected (401).
      assert.equal((await postWebhook(hookPath, providerBody, providerHeaders)).status, 401);

      // Base64 + timestampHeader (`timestamp.raw`) freshness check.
      await ok("automation.webhook.update", {
        id: created.id,
        hmacMode: "provider_hmac",
        hmacConfig: {
          signatureHeader: "X-Custom-Sig",
          encoding: "base64",
          timestampHeader: "X-Custom-Ts",
          timestampPayloadFormat: "timestamp.raw",
          toleranceSeconds: 120,
        },
      }, ada);
      const b64Body = JSON.stringify({ orderId: "ORD-2002", customer: "B64 Inc", amount: 99 });
      const staleB64 = await postWebhook(hookPath, b64Body, signProviderBase64WithTimestamp(rotated.secret, nowSec - 200, b64Body, "X-Custom-Sig", "X-Custom-Ts"));
      assert.equal(staleB64.status, 401);
      const freshB64 = await postWebhook(hookPath, b64Body, signProviderBase64WithTimestamp(rotated.secret, nowSec, b64Body, "X-Custom-Sig", "X-Custom-Ts"));
      assert.equal(freshB64.status, 202, JSON.stringify(freshB64.body));
      assert.equal((await waitForRun(ok, freshB64.body.runId as string, ada)).state, "done");

      // Switch back to Standard Webhooks with tiny `maxBodyBytes` (256) while keeping generous rate limit for 413 tests.
      await ok("automation.webhook.update", {
        id: created.id,
        hmacMode: "standard_webhooks",
        maxBodyBytes: 256,
        rateLimitPerMinute: 60,
      }, ada);

      // 6. Body size limit (413) — both via app.inject AND live HTTP chunked stream without Content-Length!
      const hugePayload = JSON.stringify({ orderId: "ORD-3000", customer: "A".repeat(400), amount: 10 });
      const tooBigInject = await postWebhook(hookPath, hugePayload, signStandard(rotated.secret, "msg_huge_1", nowSec, hugePayload));
      assert.equal(tooBigInject.status, 413);

      // Verify real chunked HTTP streaming enforces 413 on a live socket without buffering unbounded chunks.
      await server.app.listen({ host: "127.0.0.1", port: 0 });
      const port = (server.app.server.address() as AddressInfo).port;
      const chunkedStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            method: "POST",
            path: hookPath,
            headers: {
              "content-type": "application/json",
              "transfer-encoding": "chunked",
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", () => {
          // Server closing connection early on 413 after sending response is also acceptable once response arrives.
        });
        req.write(Buffer.alloc(200, 97));
        req.write(Buffer.alloc(200, 98));
        req.end();
        setTimeout(() => reject(new Error("Timed out waiting for chunked 413")), 5000).unref();
      });
      assert.equal(chunkedStatus, 413);

      // Per-webhook rate limit: fresh webhook with limit=2/min accepts 2 requests and rejects 3rd with 429 + Retry-After!
      const rlHook = await ok<IncomingWebhookWithSecret>("automation.webhook.create", {
        flowId: adaFlow.id,
        payloadSchema: orderSchema,
        rateLimitPerMinute: 2,
      }, ada);
      const rlPath = webhookPathOf(rlHook.url);
      const rlBody = JSON.stringify({ orderId: "ORD-4001", customer: "RL", amount: 5 });
      const rl1 = await postWebhook(rlPath, rlBody, signStandard(rlHook.secret, "msg_rl_1", nowSec, rlBody));
      assert.equal(rl1.status, 202);
      const rl2 = await postWebhook(rlPath, rlBody, signStandard(rlHook.secret, "msg_rl_2", nowSec, rlBody));
      assert.equal(rl2.status, 202);
      const rl3 = await postWebhook(rlPath, rlBody, signStandard(rlHook.secret, "msg_rl_3", nowSec, rlBody));
      assert.equal(rl3.status, 429);
      assert.ok(Number(rl3.headers["retry-after"]) >= 1);
      await waitForRun(ok, rl1.body.runId as string, ada);
      await waitForRun(ok, rl2.body.runId as string, ada);
      await ok("automation.webhook.delete", { id: rlHook.id }, ada);

      // Restore generous body size limit on Ada's primary webhook for policy tests.
      await ok("automation.webhook.update", { id: created.id, maxBodyBytes: 65536, rateLimitPerMinute: 60 }, ada);

      // 7. Execution identity security invariants (owner isolation, no escalation, service account).
      // Bob (even when granted editor on Ada's flow) CANNOT create an owner-bound webhook on Ada's flow or rotate Ada's secret!
      await ok("drive.access.grant", { id: adaFlow.id, subject: { kind: "user", id: "bob" }, role: "editor" }, ada);
      await fail("automation.webhook.create", { flowId: adaFlow.id, runAsKind: "owner" }, 403, bob);
      await fail("automation.webhook.rotatesecret", { id: created.id }, 403, bob);
      // Ada cannot escalate by binding another user or admin, nor bind a service account as non-admin.
      await fail("automation.webhook.create", { flowId: adaFlow.id, runAsKind: "owner", runAsId: "admin" }, 403, ada);
      await fail("automation.webhook.create", { flowId: adaFlow.id, runAsKind: "service_account", runAsId: "sa-any" }, 403, ada);

      // Owner-bound flow attempting to write inside Bob's private folder fails (cannot escalate beyond Ada's permissions!).
      const bobSecretFolder = await ok<{ id: string }>("drive.folder.create", { name: "Bob Private Vault" }, bob);
      const readBobFlow = await ok<FlowView>("automation.flow.create", {
        name: "Attempt Write Bob Folder",
        definition: webhookFlowDefinition("Attempt Write Bob Folder", { type: "object" }, [
          {
            peek: {
              call: "drive.folder.create:1@default",
              with: { folder: bobSecretFolder.id, name: "Intrusion" },
              export: { as: "${ . }" },
            },
          },
        ]),
      }, ada);
      const peekHook = await ok<IncomingWebhookWithSecret>("automation.webhook.create", { flowId: readBobFlow.id }, ada);
      await ok("automation.flow.turnon", { id: readBobFlow.id, revision: readBobFlow.draftRevision }, ada);
      const peekTrigger = await postWebhook(webhookPathOf(peekHook.url), "{}", signStandard(peekHook.secret, "msg_peek_1", nowSec, "{}"));
      assert.equal(peekTrigger.status, 202);
      const peekRun = await waitForRun(ok, peekTrigger.body.runId as string, ada);
      assert.equal(peekRun.state, "failed", "owner-bound webhook must NOT access another user's private folder");
      assert.equal(peekRun.actor?.id, "ada");

      // Service-account bound webhook (admin only): runs strictly as service account with guest standing!
      const sa = await ok<{ account: { id: string; name: string; version: number } }>("identity.serviceaccount.create", {
        name: "Webhook Intake Bot",
        purpose: "Processes verified incoming webhooks into a shared intake folder",
        responsible: "admin",
      }, admin);
      const saFolder = await ok<{ id: string }>("drive.folder.create", { name: "SA Shared Intake" }, admin);
      await ok("drive.access.grant", { id: saFolder.id, subject: { kind: "user", id: sa.account.id }, role: "editor" }, admin);

      const saFlow = await ok<FlowView>("automation.flow.create", {
        name: "SA Webhook Flow",
        definition: webhookFlowDefinition("SA Webhook Flow", {
          type: "object",
          required: ["tag"],
          properties: { tag: { type: "string" } },
        }, [
          {
            makeSubfolder: {
              call: "drive.folder.create:1@default",
              with: { folder: saFolder.id, name: '${ "SA \\($workflow.input.tag)" }' },
              export: { as: "${ . }" },
            },
          },
        ]),
      }, admin);
      const saHook = await ok<IncomingWebhookWithSecret>("automation.webhook.create", {
        flowId: saFlow.id,
        runAsKind: "service_account",
        runAsId: sa.account.id,
        payloadSchema: { type: "object", required: ["tag"], properties: { tag: { type: "string" } } },
      }, admin);
      assert.equal(saHook.runAsKind, "service_account");
      assert.equal(saHook.runAsId, sa.account.id);
      await ok("automation.flow.turnon", { id: saFlow.id, revision: saFlow.draftRevision, serviceAccount: sa.account.id }, admin);

      const saBody = JSON.stringify({ tag: "TICKET-77" });
      const saResp = await postWebhook(webhookPathOf(saHook.url), saBody, signStandard(saHook.secret, "msg_sa_1", nowSec, saBody));
      assert.equal(saResp.status, 202, JSON.stringify(saResp.body));
      const saRun = await waitForRun(ok, saResp.body.runId as string, admin);
      assert.equal(saRun.state, "done", JSON.stringify(saRun));
      assert.equal(saRun.actor?.id, sa.account.id);
      assert.equal((await database.automation.documentRun("default", saRun.id))?.actor.kind, "service");

      // Disabling the service account immediately blocks incoming webhook triggers with 403!
      await ok("identity.serviceaccount.update", { id: sa.account.id, expectedVersion: sa.account.version, state: "disabled" }, admin);
      const saDisabledResp = await postWebhook(webhookPathOf(saHook.url), saBody, signStandard(saHook.secret, "msg_sa_2", nowSec, saBody));
      assert.equal(saDisabledResp.status, 403);

      // 8. Org-wide and per-department enable/disable policy (`automation.incomingWebhooks.enabled`).
      const caraFlow = await ok<FlowView>("automation.flow.create", {
        name: "Sales Webhook Flow",
        definition: webhookFlowDefinition("Sales Webhook Flow", { type: "object" }, [
          {
            logFolder: {
              call: "drive.folder.create:1@default",
              with: { name: "Sales Lead" },
              export: { as: "${ . }" },
            },
          },
        ]),
      }, cara);
      const caraHook = await ok<IncomingWebhookWithSecret>("automation.webhook.create", { flowId: caraFlow.id }, cara);
      await ok("automation.flow.turnon", { id: caraFlow.id, revision: caraFlow.draftRevision }, cara);

      // Disable for Engineering department ONLY: blocks Ada (creation + firing), while Cara (Sales) still works!
      await setSetting(INCOMING_WEBHOOKS_ENABLED_SETTING, false, "department", engDept.id);
      await fail("automation.webhook.create", { flowId: adaFlow.id }, 403, ada);
      const adaDeptBlocked = await postWebhook(hookPath, validPayload, signStandard(rotated.secret, "msg_dept_blocked", nowSec, validPayload));
      assert.equal(adaDeptBlocked.status, 403);

      const caraStillWorks = await postWebhook(webhookPathOf(caraHook.url), "{}", signStandard(caraHook.secret, "msg_sales_ok", nowSec, "{}"));
      assert.equal(caraStillWorks.status, 202, JSON.stringify(caraStillWorks.body));
      assert.equal((await waitForRun(ok, caraStillWorks.body.runId as string, cara)).state, "done");

      // Clear department override, then disable at organization scope: blocks BOTH Ada and Cara!
      await setSetting(INCOMING_WEBHOOKS_ENABLED_SETTING, undefined, "department", engDept.id);
      await setSetting(INCOMING_WEBHOOKS_ENABLED_SETTING, false, "organization");
      await fail("automation.webhook.create", { flowId: adaFlow.id }, 403, ada);
      await fail("automation.webhook.create", { flowId: caraFlow.id }, 403, cara);
      assert.equal((await postWebhook(hookPath, validPayload, signStandard(rotated.secret, "msg_org_blocked_1", nowSec, validPayload))).status, 403);
      assert.equal((await postWebhook(webhookPathOf(caraHook.url), "{}", signStandard(caraHook.secret, "msg_org_blocked_2", nowSec, "{}"))).status, 403);

      // Re-enable at organization scope -> triggers work again!
      await setSetting(INCOMING_WEBHOOKS_ENABLED_SETTING, true, "organization");
      const caraResumed = await postWebhook(webhookPathOf(caraHook.url), "{}", signStandard(caraHook.secret, "msg_sales_resumed", nowSec, "{}"));
      assert.equal(caraResumed.status, 202);
      assert.equal((await waitForRun(ok, caraResumed.body.runId as string, cara)).state, "done");

      // 9. Per-IP rate limit (default 120/min) returns 429 + Retry-After from an isolated client IP!
      let ipLimitedStatus = 0;
      let ipRetryAfter = "";
      for (let i = 0; i < 125; i++) {
        const res = await postWebhook(`${INCOMING_WEBHOOK_ROUTE}/nonexistent_token_0123456789`, "{}", {}, "203.0.113.77");
        if (res.status === 429) {
          ipLimitedStatus = res.status;
          ipRetryAfter = String(res.headers["retry-after"] ?? "");
          break;
        }
      }
      assert.equal(ipLimitedStatus, 429);
      assert.ok(Number(ipRetryAfter) >= 1);

      // 10. Full MCP capability parity for all 6 webhook operations (secret shown ONCE on create & rotate, NEVER on get/list/update).
      const mcpFlow = await ok<FlowView>("automation.flow.create", {
        name: "MCP Webhook Flow",
        definition: webhookFlowDefinition("MCP Webhook Flow", { type: "object" }, [
          {
            note: {
              call: "drive.folder.create:1@default",
              with: { name: "From MCP Webhook" },
              export: { as: "${ . }" },
            },
          },
        ]),
      }, ada);
      const mcpCreate = await tool<IncomingWebhookWithSecret>("automation_webhook_create", { flowId: mcpFlow.id }, ada);
      assert.equal(mcpCreate.isError, false, mcpCreate.text);
      assert.ok(mcpCreate.value.secret.startsWith(SECRET_PREFIX));

      const mcpGet = await tool<IncomingWebhookView>("automation_webhook_get", { id: mcpCreate.value.id }, ada);
      assert.equal(mcpGet.isError, false, mcpGet.text);
      assert.equal("secret" in mcpGet.value, false);

      const mcpList = await tool<IncomingWebhookListView>("automation_webhook_list", { flowId: mcpFlow.id }, ada);
      assert.equal(mcpList.isError, false, mcpList.text);
      assert.equal(mcpList.value.webhooks.length, 1);
      assert.equal("secret" in mcpList.value.webhooks[0], false);

      const mcpUpdate = await tool<IncomingWebhookView>("automation_webhook_update", { id: mcpCreate.value.id, rateLimitPerMinute: 45 }, ada);
      assert.equal(mcpUpdate.isError, false, mcpUpdate.text);
      assert.equal(mcpUpdate.value.rateLimitPerMinute, 45);
      assert.equal("secret" in mcpUpdate.value, false);

      const mcpRotate = await tool<IncomingWebhookWithSecret>("automation_webhook_rotatesecret", { id: mcpCreate.value.id }, ada);
      assert.equal(mcpRotate.isError, false, mcpRotate.text);
      assert.ok(mcpRotate.value.secret.startsWith(SECRET_PREFIX));
      assert.notEqual(mcpRotate.value.secret, mcpCreate.value.secret);

      const mcpDelete = await tool<{ deleted: string }>("automation_webhook_delete", { id: mcpCreate.value.id }, ada);
      assert.equal(mcpDelete.isError, false, mcpDelete.text);
      assert.equal(mcpDelete.value.deleted, mcpCreate.value.id);
      assert.equal((await postWebhook(webhookPathOf(mcpCreate.value.url), "{}", {})).status, 404);

      // 11. Flow deletion removes bound incoming webhooks & forgets secrets -> 404!
      await ok("automation.flow.delete", { id: caraFlow.id }, cara);
      assert.equal((await postWebhook(webhookPathOf(caraHook.url), "{}", signStandard(caraHook.secret, "msg_after_delete", nowSec, "{}"))).status, 404);

      // 12. Audit trail verification: policy change, rotation, accept & reject audited, and NO plaintext secrets leaked!
      const auditEntries = await ok<{ capability: string; outcome: string }[]>("admin.audit.list", { limit: 200 }, admin);
      const serializedAudit = JSON.stringify(auditEntries);
      assert.equal(serializedAudit.includes(created.secret), false, "original secret must NEVER appear in audit logs");
      assert.equal(serializedAudit.includes(rotated.secret), false, "rotated secret must NEVER appear in audit logs");
      assert.equal(serializedAudit.includes(saHook.secret), false, "SA secret must NEVER appear in audit logs");
      const capabilitiesAudited = new Set(auditEntries.map((entry) => entry.capability));
      assert.ok(capabilitiesAudited.has("automation.webhook.policy.changed"));
      assert.ok(capabilitiesAudited.has("automation.webhook.rotatesecret"));
      assert.ok(capabilitiesAudited.has("automation.webhook.receive"));
    });
}
