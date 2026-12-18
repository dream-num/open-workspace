import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { after, type TestContext } from "node:test";
import { authorizationDetailType, type AuthorizationDetail } from "@open-workspace/core/grant";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import { openWorkspaceDatabase, type WorkspaceDatabase } from "@open-workspace/database/open";
import { readConfig } from "@open-workspace/server-core/config";
import { compose } from "./server.ts";

/*
 * What the server's tests with accounts share: a server that signs people in with OpenID Connect at a page address,
 * people with sessions in organizations, and apps signed in for them with the device flow, as a program would be.
 */

export const PAGE = "http://127.0.0.1:4999";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

export type Headers = Record<string, string>;
export const bearer = (value: string): Headers => ({ authorization: `Bearer ${value}` });

/** Supply a real Redis endpoint for an isolated qualification run, or use the RESP fixture. */
export async function clusterBus(context: TestContext) {
  if (process.env.WORKSPACE_TEST_REDIS_URL) return process.env.WORKSPACE_TEST_REDIS_URL;
  const { startRespServer } = await import(new URL("../../../tests/support/resp-server.mjs", import.meta.url).href);
  const bus = await startRespServer();
  context.after(() => bus.close());
  return bus.url as string;
}

/** Call at file scope when tests open several servers that must close before their data is removed. */
export function suiteDirectories(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  after(() => removeTestDirectory(root));
  return (name: string) => mkdtempSync(join(root, name));
}

export function kindGrant(kind: string, ...actions: string[]): AuthorizationDetail {
  return { type: authorizationDetailType, actions, resource: { kind } };
}

/**
 * For `app`: an app whose person ticked one item that lets it do nothing a test calls. An app that asks for scopes
 * alone is given everything those scopes cover, so a test of what an app may not do without an item asks this way.
 */
export const almostNothing: { items: AuthorizationDetail[] } = { items: [kindGrant("identity.grant.item", "read")] };

export async function accountsServerOn(context: TestContext, engine: "sqlite" | "postgres", variables: Record<string, string> = {}, available?: Parameters<typeof compose>[1]) {
  if (engine === "sqlite") return accountsServer(context, variables, available);
  const pg = await startTestPostgres();
  try {
    return await accountsServer(context, {
      WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database(), ...variables,
    }, available);
  } finally {
    // Cleanup hooks run in registration order. Closing the server and its
    // pools still needs the primary, including after a failed assertion.
    context.after(() => pg.stop());
  }
}

export async function accountsServer(context: TestContext, variables: Record<string, string> = {}, available?: Parameters<typeof compose>[1], machine?: Parameters<typeof compose>[3]) {
  const temporary = variables.WORKSPACE_DATA === undefined;
  const data = variables.WORKSPACE_DATA ?? mkdtempSync(join(tmpdir(), "workspace-accounts-"));
  let config: ReturnType<typeof readConfig>;
  let server: Awaited<ReturnType<typeof compose>>;
  let database: WorkspaceDatabase;
  try {
    config = readConfig({
      WORKSPACE_DATA: data, WORKSPACE_AUTH: "oidc", WORKSPACE_URL: PAGE, WORKSPACE_OIDC_ISSUER: "http://127.0.0.1:9", WORKSPACE_OIDC_CLIENT_ID: "workspace",
      WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process", WORKSPACE_WORKER: "off", ...variables,
    });
    server = await compose(config, available, undefined, {
      outsideTransport: async () => { throw new Error("No outside transport was provided for this test."); }, ...machine,
    });
    context.after(() => server.close());
    database = await openWorkspaceDatabase(config.database === "postgres" ? "postgres" : "sqlite", {
      directory: config.data, url: config.databaseUrl,
    });
    context.after(() => database.close());
  } finally {
    if (temporary) context.after(() => removeTestDirectory(data));
  }
  /** Someone who signed in, with a session kept as its hash, as signing in leaves it. */
  async function person(id: string, role: WorkspaceRole, workspace = "default", sessionDurationMs = 600_000) {
    const now = Date.now();
    await database.accounts.putUser({ id, name: id, email: `${id}@example.com` }, now, true);
    await database.organization.putMember(workspace, id, role, "active", "test", now);
    const token = randomBytes(16).toString("hex");
    await database.accounts.putSession(hash(token), id, now, now + sessionDurationMs);
    const page = new URL(config.url!);
    return { cookie: `${page.protocol === "https:" ? "__Host-ow_session" : "ow_session"}=${token}`, origin: page.origin };
  }
  async function organization(id: string, name: string) {
    await database.organization.putOrganization({ id, name, joinPolicy: "invitation", createdAt: Date.now(), createdBy: "test" });
  }
  const call = async (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: object | string, headers: Headers = {}) => {
    const response = await server.app.inject({ method, url, payload, headers: { host: new URL(config.url!).host, ...headers } });
    return { status: response.statusCode, headers: response.headers, body: response.body.startsWith("{") || response.body.startsWith("[") ? JSON.parse(response.body) : response.body };
  };
  const form = (values: Record<string, string>) => new URLSearchParams(values).toString();
  const token = (values: Record<string, string>) => call("POST", "/workspace-api/oauth/token", form(values), { "content-type": "application/x-www-form-urlencoded" });
  const capability = (id: string, input: object, headers: Headers) => call("POST", `/workspace-api/capabilities/${id}`, input, headers);
  // Every toolset, so that a test sees each tool its caller may use; `path` asks for the endpoint as a client gives it.
  const mcp = (method: string, params: object, headers: Headers, path = "/workspace-api/mcp?toolsets=all") =>
    call("POST", path, { jsonrpc: "2.0", id: 1, method, params }, { ...headers, accept: "application/json, text/event-stream" });

  /**
   * The person's approval of what the page asks them, as the page sends it: with the account it showed as signed in
   * and the organization the grant is for (AGF-030), the one named or else the one their session works in.
   */
  async function approval(request: object, who: Headers, workspace?: string) {
    const asked = (await call("POST", "/workspace-api/oauth/request", { ...request, ...(workspace ? { workspace } : {}) }, who)).body;
    return { ...request, approve: true, account: asked.person?.id as string, workspace: asked.workspace?.id as string };
  }
  /** An app signed in for someone with the device flow, approved by them on the page, in one of their organizations. */
  /** `answer` adds to the person's answer, such as `{ trust: "PT8H" }` to trust the terminal (K1). */
  async function app(name: string, who: Headers, access: string | { scope?: string; items: AuthorizationDetail[] } = "read write", workspace?: string, client?: string, answer: object = {}) {
    const scope = typeof access === "string" ? access : access.scope ?? "read write";
    const items = typeof access === "string" ? [] : access.items;
    client ??= (await call("POST", "/workspace-api/oauth/register", { client_name: name, grant_types: [DEVICE_GRANT, "refresh_token"] })).body.client_id as string;
    const started = (await call("POST", "/workspace-api/oauth/device", form({ client_id: client, scope,
      ...(items.length && { authorization_details: JSON.stringify(items) }) }), { "content-type": "application/x-www-form-urlencoded" })).body;
    if (!started.user_code) throw new Error(started.error_description ?? "No device code was issued.");
    const consent = await approval({ userCode: started.user_code }, who, workspace);
    const result = await call("POST", "/workspace-api/oauth/consent", { ...consent,
      ...(items.length && { selected: items.map((_item, index) => ({ index, duration: "P7D" })) }), ...answer }, who);
    if (result.status !== 200) throw new Error(result.body.message ?? "Device consent failed.");
    const tokens = (await token({ grant_type: DEVICE_GRANT, client_id: client, device_code: started.device_code })).body;
    return { client, tokens, headers: bearer(tokens.access_token) };
  }
  /**
   * The person's yes to what their app was asked about first (AGP-031): by default an act of an app that leaves the
   * workspace or cannot be undone is refused with a request for its confirmation. This approves the request a refusal
   * carries, signed in as the person, and answers whether there was one waiting: the same call may then be made again.
   */
  async function confirm(refusal: unknown, who: Headers) {
    const request = (refusal as { detail?: { request?: { id?: string; state?: string } } } | undefined)?.detail?.request;
    if (!request?.id || request.state !== "waiting") return false;
    // Mirror the real `#/requests/<id>` page: open the request details before deciding (BP60 Part N.4).
    await capability("workspace.request.get", { id: request.id }, who);
    const decided = await capability("workspace.request.decide", { id: request.id, decision: "approve" }, who);
    if (decided.status !== 200) throw new Error(`The confirmation was not approved: ${JSON.stringify(decided.body)}`);
    return true;
  }
  return { server, database, config, data, call, token, form, capability, mcp, person, organization, app, approval, confirm };
}

type Call = (id: string, input: object) => Promise<{ status: number; body: any }>;
interface ListedFeature { id: string; version: number; uses: { id: string; kind: string; enabled: boolean }[] }

/**
 * Turns on, for the caller's organization, every AI feature each of whose uses has a default of its kind, with those
 * defaults: what the defaults by kind did by themselves before features (decision 0054), for tests about something
 * else that need models to answer. A feature already on is confirmed again with the defaults, so a server that starts
 * on a database another left behind does not keep models of a connection whose key it cannot open.
 */
export async function turnOnWithDefaults(call: Call, only?: string[]) {
  const listed = await call("models.feature.list", {});
  if (listed.status !== 200) throw new Error(`models.feature.list: ${JSON.stringify(listed.body)}`);
  const { defaults, features } = listed.body as { defaults: { kind: string; model?: object }[]; features: ListedFeature[] };
  const of = (kind: string) => defaults.find((entry) => entry.kind === kind)?.model;
  const turned: string[] = [];
  for (const feature of features) {
    if (only && !only.includes(feature.id)) continue;
    const uses = feature.uses.filter((use) => use.enabled);
    if (!uses.length || !uses.every((use) => of(use.kind))) continue;
    const answer = await call("models.feature.enable", { feature: feature.id, expectedVersion: feature.version, uses: uses.map((use) => ({ use: use.id, model: of(use.kind) })) });
    if (answer.status !== 200) throw new Error(`models.feature.enable ${feature.id}: ${JSON.stringify(answer.body)}`);
    turned.push(feature.id);
  }
  return turned;
}
