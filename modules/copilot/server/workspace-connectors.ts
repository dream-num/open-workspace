import { randomUUID } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import {
  codeConnectorSources,
  crmConnectorProtocols,
  isCodeConnectorSource,
  isCrmConnectorProtocol,
  isValidGithubRepository,
  isWorkspaceConnectorKind,
  isWorkspaceConnectorScope,
  MAX_CODE_FILE_BYTES,
  MAX_CODE_FILES,
  MAX_CODE_TOTAL_BYTES,
  MAX_CONNECTOR_DESCRIPTION,
  MAX_CONNECTOR_NAME,
  normalizeCodePath,
  workspaceConnectorKinds,
  workspaceConnectorScopes,
  type CodeContextResult,
  type CodeFileMatch,
  type CrmAccountRecord,
  type CrmActivityRecord,
  type CrmContactRecord,
  type CrmContextResult,
  type CrmOpportunityRecord,
  type WorkspaceConnectorKind,
  type WorkspaceConnectorQueryResult,
  type WorkspaceConnectorTestResult,
  type WorkspaceConnectorView,
} from "@open-workspace/core/workspace-connectors";
import { appendAgentUserAgent, auditActorAttribution, outboundAgentHeaders } from "@open-workspace/server-core/agents";
import { noteAudit, type AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type { Events } from "@open-workspace/server-core/events";
import { addressForm, checkAddress, guardedLookup, type AddressRules } from "@open-workspace/server-core/subscriptions/webhooks";
import type { WorkspaceConnectorService } from "@open-workspace/server-core/workspace-connectors";
import type { CopilotRepository, StoredConnector } from "./repository.ts";

/*
 * Workspace context connectors (BP29; COP-BP-001, COP-BP-002; decision 0055, decision 0073).
 *
 * One workspace-wide connector point (`WORKSPACE_CONNECTOR_PORT`) serving:
 * - Any CRM (`kind: "crm"` over generic REST, webhook, or MCP conventions — never Salesforce-only)
 * - Code context (`kind: "code"` for GitHub REST API or a locally uploaded code folder)
 *
 * Every outbound HTTP call enforces SSRF validation (`checkAddress` + `guardedLookup`) and refuses link-local,
 * metadata, or unauthorized private addresses. Credentials are sealed through `SECRETS` and never returned in API
 * responses, logs or events.
 */

const base = { version: 1, module: "copilot", execution: "inline" } as const;
const all = ["http", "mcp", "cli", "automation"] as const;
const MAX_RESPONSE_BYTES = 256 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const GITHUB_DEFAULT_BASE = "https://api.github.com";

export const workspaceConnectorEvents: EventDefinition[] = [
  {
    type: "copilot.connector.saved",
    version: 1,
    description: "A workspace context connector for CRM or code was created, updated, or populated with uploaded code files.",
    data: {
      type: "object",
      required: ["connectorId", "kind", "scope", "name"],
      properties: {
        connectorId: { type: "string", description: "Connector identifier." },
        kind: { type: "string", enum: [...workspaceConnectorKinds], description: "Connector kind: crm or code." },
        scope: { type: "string", enum: [...workspaceConnectorScopes], description: "Connector scope: personal or organization." },
        name: { type: "string", description: "Connector display name." },
      },
    },
  },
  {
    type: "copilot.connector.deleted",
    version: 1,
    description: "A workspace context connector for CRM or code was permanently deleted.",
    data: {
      type: "object",
      required: ["connectorId", "kind", "scope"],
      properties: {
        connectorId: { type: "string", description: "Deleted connector identifier." },
        kind: { type: "string", enum: [...workspaceConnectorKinds], description: "Deleted connector kind." },
        scope: { type: "string", enum: [...workspaceConnectorScopes], description: "Deleted connector scope." },
      },
    },
  },
];

const connectorViewSchema: JsonSchema = {
  type: "object",
  required: ["id", "workspace", "kind", "scope", "ownerId", "name", "enabled", "hasSecret", "createdAt", "updatedAt", "version"],
  properties: {
    id: { type: "string" },
    workspace: { type: "string" },
    kind: { type: "string", enum: [...workspaceConnectorKinds] },
    scope: { type: "string", enum: [...workspaceConnectorScopes] },
    ownerId: { type: "string" },
    name: { type: "string" },
    description: { type: "string" },
    enabled: { type: "boolean" },
    hasSecret: { type: "boolean" },
    crm: {
      type: "object",
      properties: {
        protocol: { type: "string", enum: [...crmConnectorProtocols] },
        baseUrl: { type: "string" },
        vendorLabel: { type: "string" },
        lookupPath: { type: "string" },
        authHeader: { type: "string" },
      },
    },
    code: {
      type: "object",
      properties: {
        sourceType: { type: "string", enum: [...codeConnectorSources] },
        baseUrl: { type: "string" },
        repository: { type: "string" },
        branch: { type: "string" },
        fileCount: { type: "integer" },
        totalBytes: { type: "integer" },
      },
    },
    createdAt: { type: "number" },
    updatedAt: { type: "number" },
    version: { type: "integer" },
  },
};

function isAdmin(context: ExecutionContext): boolean {
  return context.scopes.includes("admin");
}

function canReadConnector(connector: StoredConnector, context: ExecutionContext): boolean {
  if (connector.workspace !== context.workspace) return false;
  if (connector.scope === "organization") return true;
  return connector.ownerId === context.actor.id;
}

function canManageConnector(connector: StoredConnector, context: ExecutionContext): boolean {
  if (connector.workspace !== context.workspace) return false;
  if (connector.scope === "organization") return isAdmin(context);
  return connector.ownerId === context.actor.id;
}

function toView(stored: StoredConnector): WorkspaceConnectorView {
  return {
    id: stored.id,
    workspace: stored.workspace,
    kind: stored.kind,
    scope: stored.scope,
    ownerId: stored.ownerId,
    name: stored.name,
    ...(stored.description ? { description: stored.description } : {}),
    enabled: stored.enabled,
    hasSecret: Boolean(stored.secretRef),
    ...(stored.crm ? { crm: { ...stored.crm } } : {}),
    ...(stored.code ? { code: { ...stored.code } } : {}),
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
    version: stored.version,
  };
}

function trimClean(value: string | undefined, max: number): string {
  return (value ?? "").replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, max);
}

function normalizeLookupPath(path: string | undefined): string {
  const cleaned = trimClean(path, 200) || "/context/lookup";
  if (!cleaned.startsWith("/")) return `/${cleaned}`;
  if (cleaned.includes("..")) throw new WorkspaceError("invalid_input", "Connector lookupPath must not contain '..'.");
  return cleaned;
}

const RESERVED_AUTH_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "upgrade",
  "te",
  "proxy-authorization",
  "cookie",
]);

function validateAuthHeader(raw: string | undefined): string | undefined {
  const cleaned = trimClean(raw, 80);
  if (!cleaned) return undefined;
  if (!/^[A-Za-z0-9-]+$/.test(cleaned)) {
    throw new WorkspaceError("invalid_input", "Connector authHeader must contain only ASCII letters, digits, and hyphens.");
  }
  if (RESERVED_AUTH_HEADERS.has(cleaned.toLowerCase())) {
    throw new WorkspaceError("invalid_input", `Connector authHeader cannot override reserved HTTP header "${cleaned}".`);
  }
  return cleaned;
}

function parseJsonBody(raw: string, label: string): unknown {
  try {
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    throw new WorkspaceError("unavailable", `${label} returned invalid JSON.`);
  }
}

interface HttpResult {
  status: number;
  body: string;
}

async function guardedFetch(
  urlText: string,
  method: "GET" | "POST",
  headers: Record<string, string>,
  body: string | undefined,
  rules: AddressRules,
  context?: ExecutionContext,
): Promise<HttpResult> {
  const verified = await checkAddress(urlText, rules);
  const url = addressForm(verified, rules);
  const payload = body ?? "";
  return new Promise<HttpResult>((resolve, reject) => {
    let settled = false;
    const finishResolve = (result: HttpResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(wallClock);
      resolve(result);
    };
    const finishReject = (error: WorkspaceError) => {
      if (settled) return;
      settled = true;
      clearTimeout(wallClock);
      reject(error);
    };
    const reqHeaders: Record<string, string> = {
      accept: "application/json",
      "user-agent": context ? appendAgentUserAgent("OpenWorkspace-Connector/1.0", context) : "OpenWorkspace-Connector/1.0",
      ...(context ? outboundAgentHeaders(context) : {}),
      ...headers,
    };
    if (method === "POST") {
      reqHeaders["content-type"] = reqHeaders["content-type"] ?? "application/json";
      reqHeaders["content-length"] = String(Buffer.byteLength(payload));
    }
    const made = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      method,
      lookup: guardedLookup(rules),
      timeout: REQUEST_TIMEOUT_MS,
      agent: false,
      headers: reqHeaders,
    }, (response: IncomingMessage) => {
      const chunks: Buffer[] = [];
      let total = 0;
      response.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) {
          response.destroy();
          finishReject(new WorkspaceError("unavailable", "The connector response exceeded the 256 KB safety limit."));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        finishResolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
      });
      response.on("close", () => clearTimeout(wallClock));
      response.on("error", (err) => finishReject(new WorkspaceError("unavailable", `Connector network error: ${err.message}`)));
    });
    // Total wall-clock deadline so a slow-drip peer cannot hold a socket open indefinitely.
    const wallClock = setTimeout(() => {
      made.destroy();
      finishReject(new WorkspaceError("unavailable", "The connector endpoint timed out."));
    }, REQUEST_TIMEOUT_MS);
    made.on("timeout", () => {
      made.destroy();
      finishReject(new WorkspaceError("unavailable", "The connector endpoint timed out."));
    });
    made.on("error", (err) => finishReject(new WorkspaceError("unavailable", `Connector request failed: ${err.message}`)));
    if (method === "POST") made.write(payload);
    made.end();
  });
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function asArray(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object")) : [];
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeCrmResponse(connector: StoredConnector, raw: unknown, limit: number): CrmContextResult {
  const root = asObject(raw);
  const contacts: CrmContactRecord[] = asArray(root.contacts).slice(0, limit).map((item, idx) => ({
    id: str(item.id) ?? `contact-${idx + 1}`,
    name: str(item.name) ?? str(item.fullName) ?? str(item.email) ?? "Unnamed contact",
    ...(str(item.email) ? { email: str(item.email) } : {}),
    ...(str(item.title) ? { title: str(item.title) } : {}),
    ...(str(item.accountId) ? { accountId: str(item.accountId) } : {}),
    ...(str(item.accountName) ?? str(item.company) ? { accountName: str(item.accountName) ?? str(item.company) } : {}),
    ...(str(item.phone) ? { phone: str(item.phone) } : {}),
    ...(str(item.url) ? { url: str(item.url) } : {}),
  }));
  const accounts: CrmAccountRecord[] = asArray(root.accounts).slice(0, limit).map((item, idx) => ({
    id: str(item.id) ?? `account-${idx + 1}`,
    name: str(item.name) ?? "Unnamed account",
    ...(str(item.domain) ? { domain: str(item.domain) } : {}),
    ...(str(item.industry) ? { industry: str(item.industry) } : {}),
    ...(str(item.stage) ? { stage: str(item.stage) } : {}),
    ...(str(item.owner) ? { owner: str(item.owner) } : {}),
    ...(str(item.url) ? { url: str(item.url) } : {}),
  }));
  const opportunities: CrmOpportunityRecord[] = asArray(root.opportunities ?? root.deals).slice(0, limit).map((item, idx) => ({
    id: str(item.id) ?? `opp-${idx + 1}`,
    name: str(item.name) ?? str(item.title) ?? "Opportunity",
    ...(str(item.accountName) ? { accountName: str(item.accountName) } : {}),
    stage: str(item.stage) ?? "open",
    ...(num(item.amount) !== undefined ? { amount: num(item.amount) } : {}),
    ...(str(item.currency) ? { currency: str(item.currency) } : {}),
    ...(str(item.closeDate) ? { closeDate: str(item.closeDate) } : {}),
    ...(str(item.url) ? { url: str(item.url) } : {}),
  }));
  const activities: CrmActivityRecord[] = asArray(root.activities).slice(0, limit).map((item, idx) => ({
    id: str(item.id) ?? `act-${idx + 1}`,
    kind: str(item.kind) ?? str(item.type) ?? "note",
    summary: str(item.summary) ?? str(item.text) ?? "",
    ...(str(item.at) ? { at: str(item.at) } : {}),
    ...(str(item.actor) ? { actor: str(item.actor) } : {}),
  }));
  return {
    connectorId: connector.id,
    connectorName: connector.name,
    ...(connector.crm?.vendorLabel ? { vendorLabel: connector.crm.vendorLabel } : {}),
    contacts,
    accounts,
    opportunities,
    activities,
    fetchedAt: Date.now(),
  };
}

function searchUploadedCode(connector: StoredConnector, input: { query?: string; path?: string; limit: number }): CodeContextResult {
  const allFiles = connector.codeFiles ?? [];
  const matches: CodeFileMatch[] = [];
  const targetPath = input.path ? normalizeCodePath(input.path) : undefined;
  const query = input.query?.trim().toLowerCase() ?? "";

  if (targetPath) {
    const found = allFiles.find((file) => file.path === targetPath);
    if (found) {
      matches.push({ path: found.path, excerpt: found.content.slice(0, 4_000), line: 1, size: found.size });
    }
  } else if (query) {
    const terms = query.split(/\s+/).filter(Boolean);
    for (const file of allFiles) {
      const lines = file.content.split(/\r?\n/);
      const pathHit = terms.every((term) => file.path.toLowerCase().includes(term));
      let hitLine = -1;
      for (let i = 0; i < lines.length; i++) {
        const lower = lines[i].toLowerCase();
        if (terms.some((term) => lower.includes(term))) {
          hitLine = i + 1;
          break;
        }
      }
      if (hitLine > 0 || pathHit) {
        const start = Math.max(0, (hitLine > 0 ? hitLine - 1 : 0) - 2);
        const excerpt = lines.slice(start, start + 12).join("\n").slice(0, 1_500);
        matches.push({ path: file.path, excerpt, line: hitLine > 0 ? hitLine : 1, size: file.size });
        if (matches.length >= input.limit) break;
      }
    }
  } else {
    for (const file of allFiles.slice(0, input.limit)) {
      matches.push({ path: file.path, excerpt: file.content.slice(0, 500), line: 1, size: file.size });
    }
  }

  return {
    connectorId: connector.id,
    connectorName: connector.name,
    sourceType: "upload",
    files: matches,
    totalFiles: allFiles.length,
    fetchedAt: Date.now(),
  };
}

export interface WorkspaceConnectorsOptions {
  repository: CopilotRepository;
  secrets?: SecretStore;
  events?: Events;
  audit?: AuditRepository;
  testing: boolean;
}

export function createWorkspaceConnectors(options: WorkspaceConnectorsOptions): {
  port: WorkspaceConnectorService;
  capabilities: Capability[];
  events: EventDefinition[];
} {
  const { repository, events, audit, testing } = options;
  const fallbackSecrets = new Map<string, string>();
  const addressRules: AddressRules = { privateNetworks: false, loopback: testing };

  function externalServiceLabel(connector: StoredConnector): string {
    if (connector.kind === "crm") {
      return `crm:${connector.crm?.vendorLabel ?? connector.name}`;
    }
    return connector.code?.sourceType === "github"
      ? `github:${connector.code.repository ?? connector.name}`
      : `code:${connector.name}`;
  }

  async function recordConnectorAudit(
    context: ExecutionContext,
    connector: StoredConnector,
    outcome: "done" | "unavailable" | "invalid_input",
    ending?: string,
  ) {
    const attribution = auditActorAttribution(context);
    const externalService = externalServiceLabel(connector);
    await audit?.add({
      id: randomUUID(),
      workspace: context.workspace,
      at: Date.now(),
      actor: context.actor,
      channel: context.channel,
      capability: "copilot.connector.query",
      outcome,
      requestId: context.requestId,
      ...(context.correlationId ? { correlationId: context.correlationId } : {}),
      ...(context.taskId ? { taskId: context.taskId } : {}),
      ...attribution,
      externalService,
      operation: {
        connection: connector.id,
        externalService,
        onBehalfOf: attribution.onBehalfOfUserId ?? context.actor.id,
        service: `${connector.kind}:${connector.name}`,
        resource: { workspace: context.workspace, type: "copilot.context", id: connector.id },
        ...(ending ? { ending } : {}),
      },
    }).catch(() => undefined);
  }

  async function saveSecret(value: string, existingRef?: string): Promise<string> {
    if (options.secrets) return options.secrets.write(value, existingRef);
    const ref = existingRef ?? `secret:${randomUUID()}`;
    fallbackSecrets.set(ref, value);
    return ref;
  }

  async function readSecret(ref: string | undefined): Promise<string | undefined> {
    if (!ref) return undefined;
    if (options.secrets) return options.secrets.read(ref);
    return fallbackSecrets.get(ref);
  }

  async function clearSecret(ref: string | undefined): Promise<void> {
    if (!ref) return;
    if (options.secrets) {
      await options.secrets.write("", ref);
    } else {
      fallbackSecrets.delete(ref);
    }
  }

  async function authHeadersFor(connector: StoredConnector, defaultPrefix = "Bearer "): Promise<Record<string, string>> {
    const secret = await readSecret(connector.secretRef);
    if (!secret) return {};
    if (/[\r\n\u0000]/.test(secret)) {
      throw new WorkspaceError("invalid_input", "Connector secret contains disallowed control characters.");
    }
    const headerName = validateAuthHeader(connector.crm?.authHeader) || "Authorization";
    const value = headerName.toLowerCase() === "authorization" && !/^(Bearer|Basic|Token)\s+/i.test(secret)
      ? `${defaultPrefix}${secret}`
      : secret;
    return { [headerName]: value };
  }

  async function queryCrmConnector(
    connector: StoredConnector,
    input: { email?: string; domain?: string; query?: string; limit: number },
    context: ExecutionContext,
  ): Promise<CrmContextResult> {
    if (!connector.crm) throw new WorkspaceError("invalid_input", "Connector has no CRM configuration.");
    const headers = await authHeadersFor(connector);
    const baseUrl = connector.crm.baseUrl.replace(/\/+$/, "");
    const lookupPath = normalizeLookupPath(connector.crm.lookupPath);
    const fullUrl = new URL(`${baseUrl}${lookupPath}`);

    let response: HttpResult;
    if (connector.crm.protocol === "rest") {
      if (input.email) fullUrl.searchParams.set("email", input.email);
      if (input.domain) fullUrl.searchParams.set("domain", input.domain);
      if (input.query) fullUrl.searchParams.set("query", input.query);
      fullUrl.searchParams.set("limit", String(input.limit));
      response = await guardedFetch(fullUrl.toString(), "GET", headers, undefined, addressRules, context);
    } else {
      const attribution = auditActorAttribution(context);
      const agentHeaders = outboundAgentHeaders(context);
      const mcpMeta = attribution.actedBy === "agent"
        ? {
            openWorkspaceActedBy: "agent",
            openWorkspaceAgentKind: attribution.agentKind,
            ...(agentHeaders["X-Open-Workspace-On-Behalf-Of"]
              ? { openWorkspaceOnBehalfOf: agentHeaders["X-Open-Workspace-On-Behalf-Of"] }
              : {}),
          }
        : undefined;
      const payload = connector.crm.protocol === "mcp"
        ? JSON.stringify({
          jsonrpc: "2.0",
          id: randomUUID(),
          method: "tools/call",
          params: {
            name: "crm_context_lookup",
            arguments: { email: input.email, domain: input.domain, query: input.query, limit: input.limit },
            ...(mcpMeta ? { _meta: mcpMeta } : {}),
          },
        })
        : JSON.stringify({ email: input.email, domain: input.domain, query: input.query, limit: input.limit });
      response = await guardedFetch(fullUrl.toString(), "POST", headers, payload, addressRules, context);
    }

    if (response.status < 200 || response.status >= 300) {
      throw new WorkspaceError("unavailable", `CRM connector "${connector.name}" answered HTTP ${response.status}.`);
    }
    let parsed: unknown;
    try {
      parsed = response.body.trim() ? JSON.parse(response.body) : {};
    } catch {
      throw new WorkspaceError("unavailable", `CRM connector "${connector.name}" returned invalid JSON.`);
    }
    const unwrapped = connector.crm.protocol === "mcp" ? asObject(asObject(parsed).result ?? parsed) : parsed;
    return normalizeCrmResponse(connector, unwrapped, input.limit);
  }

  async function queryGithubConnector(
    connector: StoredConnector,
    input: { query?: string; path?: string; limit: number },
    context: ExecutionContext,
  ): Promise<CodeContextResult> {
    if (!connector.code || connector.code.sourceType !== "github" || !connector.code.repository) {
      throw new WorkspaceError("invalid_input", "Connector has no GitHub repository configured.");
    }
    const apiBase = (connector.code.baseUrl || GITHUB_DEFAULT_BASE).replace(/\/+$/, "");
    const repo = connector.code.repository;
    const branch = connector.code.branch || "main";
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      ...(await authHeadersFor(connector)),
    };

    const matches: CodeFileMatch[] = [];
    let totalFiles = 0;

    if (input.path) {
      const safePath = normalizeCodePath(input.path);
      if (!safePath) throw new WorkspaceError("invalid_input", "Code path must be a valid relative path.");
      const encoded = safePath.split("/").map(encodeURIComponent).join("/");
      const url = `${apiBase}/repos/${repo}/contents/${encoded}?ref=${encodeURIComponent(branch)}`;
      const response = await guardedFetch(url, "GET", headers, undefined, addressRules, context);
      if (response.status < 200 || response.status >= 300) {
        throw new WorkspaceError("unavailable", `GitHub connector "${connector.name}" answered HTTP ${response.status} for ${safePath}.`);
      }
      const data = asObject(parseJsonBody(response.body, `GitHub connector "${connector.name}"`));
      const rawContent = str(data.content) ?? "";
      const decoded = data.encoding === "base64"
        ? Buffer.from(rawContent.replace(/\s+/g, ""), "base64").toString("utf8")
        : rawContent;
      matches.push({
        path: str(data.path) ?? safePath,
        excerpt: decoded.slice(0, 4_000),
        line: 1,
        size: num(data.size) ?? Buffer.byteLength(decoded),
        ...(str(data.html_url) ? { url: str(data.html_url) } : {}),
      });
      totalFiles = 1;
    } else if (input.query?.trim()) {
      const q = `${input.query.trim()} repo:${repo}`;
      const url = `${apiBase}/search/code?q=${encodeURIComponent(q)}&per_page=${input.limit}`;
      const response = await guardedFetch(url, "GET", headers, undefined, addressRules, context);
      if (response.status < 200 || response.status >= 300) {
        throw new WorkspaceError("unavailable", `GitHub code search answered HTTP ${response.status}.`);
      }
      const data = asObject(parseJsonBody(response.body, `GitHub connector "${connector.name}"`));
      const items = asArray(data.items);
      totalFiles = num(data.total_count) ?? items.length;
      for (const item of items.slice(0, input.limit)) {
        const path = str(item.path) ?? str(item.name) ?? "file";
        const snippet = str(item.snippet) ?? str(item.text_match) ?? str(asArray(item.text_matches)[0]?.fragment) ?? `Matched in ${path}`;
        matches.push({
          path,
          excerpt: snippet.slice(0, 1_500),
          line: num(item.line) ?? 1,
          size: num(item.size) ?? snippet.length,
          ...(str(item.html_url) ? { url: str(item.html_url) } : {}),
        });
      }
    } else {
      const url = `${apiBase}/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`;
      const response = await guardedFetch(url, "GET", headers, undefined, addressRules, context);
      if (response.status < 200 || response.status >= 300) {
        throw new WorkspaceError("unavailable", `GitHub repository tree lookup answered HTTP ${response.status}.`);
      }
      const data = asObject(parseJsonBody(response.body, `GitHub connector "${connector.name}"`));
      const tree = asArray(data.tree).filter((entry) => entry.type !== "tree");
      totalFiles = tree.length;
      for (const entry of tree.slice(0, input.limit)) {
        const path = str(entry.path) ?? "file";
        matches.push({ path, excerpt: path, size: num(entry.size) ?? 0 });
      }
    }

    return {
      connectorId: connector.id,
      connectorName: connector.name,
      sourceType: "github",
      repository: repo,
      branch,
      files: matches,
      totalFiles,
      fetchedAt: Date.now(),
    };
  }

  async function querySingle(
    connector: StoredConnector,
    input: { email?: string; domain?: string; query?: string; path?: string; limit?: number },
    context: ExecutionContext,
    recordDirectly: boolean,
  ): Promise<WorkspaceConnectorQueryResult> {
    const limit = Math.min(Math.max(1, Math.floor(input.limit ?? 10)), 25);
    noteAudit(context, {
      connection: connector.id,
      externalService: externalServiceLabel(connector),
      service: `${connector.kind}:${connector.name}`,
      resource: { workspace: context.workspace, type: "copilot.context", id: connector.id },
    });
    try {
      let result: WorkspaceConnectorQueryResult;
      if (connector.kind === "crm") {
        result = { kind: "crm", crm: await queryCrmConnector(connector, { ...input, limit }, context) };
      } else if (connector.code?.sourceType === "upload") {
        result = { kind: "code", code: searchUploadedCode(connector, { query: input.query, path: input.path, limit }) };
      } else {
        result = { kind: "code", code: await queryGithubConnector(connector, { query: input.query, path: input.path, limit }, context) };
      }
      if (recordDirectly) await recordConnectorAudit(context, connector, "done", "answered");
      return result;
    } catch (error) {
      if (recordDirectly) {
        const outcome = error instanceof WorkspaceError && error.code === "invalid_input" ? "invalid_input" : "unavailable";
        await recordConnectorAudit(context, connector, outcome, outcome);
      }
      throw error;
    }
  }

  const port: WorkspaceConnectorService = {
    async list(context, filter) {
      const allStored = await repository.connectors(context.workspace, filter);
      return allStored.filter((entry) => entry.enabled && canReadConnector(entry, context)).map(toView);
    },
    async lookupCrm(context, input) {
      const candidates = (await repository.connectors(context.workspace, { kind: "crm" }))
        .filter((entry) => entry.enabled && canReadConnector(entry, context) && (!input.connectorId || entry.id === input.connectorId));
      const limit = Math.min(Math.max(1, Math.floor(input.limit ?? 10)), 25);
      const results: CrmContextResult[] = [];
      for (const connector of candidates) {
        try {
          results.push(await queryCrmConnector(connector, { email: input.email, domain: input.domain, query: input.query, limit }, context));
          await recordConnectorAudit(context, connector, "done", "answered");
        } catch (error) {
          const outcome = error instanceof WorkspaceError && error.code === "invalid_input" ? "invalid_input" : "unavailable";
          await recordConnectorAudit(context, connector, outcome, outcome);
          throw error;
        }
      }
      return results;
    },
    async queryCode(context, input) {
      const candidates = (await repository.connectors(context.workspace, { kind: "code" }))
        .filter((entry) => entry.enabled && canReadConnector(entry, context) && (!input.connectorId || entry.id === input.connectorId));
      const limit = Math.min(Math.max(1, Math.floor(input.limit ?? 10)), 25);
      const results: CodeContextResult[] = [];
      for (const connector of candidates) {
        if (connector.code?.sourceType === "upload") {
          results.push(searchUploadedCode(connector, { query: input.query, path: input.path, limit }));
        } else {
          try {
            results.push(await queryGithubConnector(connector, { query: input.query, path: input.path, limit }, context));
            await recordConnectorAudit(context, connector, "done", "answered");
          } catch (error) {
            const outcome = error instanceof WorkspaceError && error.code === "invalid_input" ? "invalid_input" : "unavailable";
            await recordConnectorAudit(context, connector, outcome, outcome);
            throw error;
          }
        }
      }
      return results;
    },
    async query(context, input) {
      const found = await repository.connector(context.workspace, input.connectorId);
      if (!found || !canReadConnector(found, context)) {
        throw new WorkspaceError("not_found", "There is no such workspace connector you can access.");
      }
      if (!found.enabled) {
        throw new WorkspaceError("not_enabled", `Workspace connector "${found.name}" is disabled.`);
      }
      return querySingle(found, input, context, true);
    },
  };

  const define = <Input>(definition: CapabilityDefinition, run: Capability<Input>["run"]) => ({ definition, run }) as Capability;
  const capabilities: Capability[] = [
    define<{ kind?: WorkspaceConnectorKind }>({
      ...base,
      id: "copilot.connector.list",
      acts: [{ act: "read", resource: "copilot.context" }],
      kind: "query",
      effect: "none",
      idempotent: true,
      openWorld: false,
      channels: all,
      requires: { scopes: ["read"] },
      description: "Lists workspace context connectors (any CRM and GitHub or uploaded code folders) visible to the caller in their organization, without exposing secrets.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: [...workspaceConnectorKinds], description: "Optional filter by connector kind: crm or code." },
        },
      },
      output: {
        type: "object",
        required: ["connectors"],
        properties: {
          connectors: { type: "array", items: connectorViewSchema, description: "Visible workspace connectors." },
        },
      },
    }, async (input, context) => {
      const entries = await repository.connectors(context.workspace, input.kind ? { kind: input.kind } : undefined);
      return { connectors: entries.filter((entry) => canReadConnector(entry, context)).map(toView) };
    }),
    define<{
      id?: string;
      kind: string;
      scope?: string;
      name: string;
      description?: string;
      enabled?: boolean;
      secret?: string;
      protocol?: string;
      baseUrl?: string;
      vendorLabel?: string;
      lookupPath?: string;
      authHeader?: string;
      sourceType?: string;
      repository?: string;
      branch?: string;
    }>({
      ...base,
      id: "copilot.connector.save",
      acts: [{ act: "connect", resource: "copilot.context" }],
      kind: "command",
      effect: "write",
      idempotent: false,
      openWorld: false,
      channels: all,
      requires: { scopes: ["write"] },
      description: "Creates or updates a workspace context connector for any CRM (REST, webhook or MCP) or code source (GitHub repository or uploaded local code folder), sealing any credential and enforcing SSRF checks on URLs.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "name"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 100, description: "Optional existing connector ID to update." },
          kind: { type: "string", enum: [...workspaceConnectorKinds], description: "Connector kind: crm or code." },
          scope: { type: "string", enum: [...workspaceConnectorScopes], description: "Visibility scope: personal (default) or organization (administrators only)." },
          name: { type: "string", minLength: 1, maxLength: MAX_CONNECTOR_NAME, description: "Display name for the connector." },
          description: { type: "string", maxLength: MAX_CONNECTOR_DESCRIPTION, description: "Optional description of what this connector provides." },
          enabled: { type: "boolean", description: "Whether the connector is active for queries (default true)." },
          secret: { type: "string", maxLength: 4000, description: "Optional bearer token or API key, stored sealed and never returned." },
          protocol: { type: "string", enum: [...crmConnectorProtocols], description: "For crm: rest (default), webhook, or mcp." },
          baseUrl: { type: "string", maxLength: 1000, description: "For crm or github code connectors: HTTPS endpoint URL (loopback HTTP allowed in testing)." },
          vendorLabel: { type: "string", maxLength: 80, description: "For crm: optional vendor display label such as HubSpot, Salesforce, or Pipedrive." },
          lookupPath: { type: "string", maxLength: 200, description: "For crm: relative path for context lookups (default /context/lookup)." },
          authHeader: { type: "string", maxLength: 80, description: "For crm: optional header name for the sealed credential (default Authorization)." },
          sourceType: { type: "string", enum: [...codeConnectorSources], description: "For code: github or upload (local code folder)." },
          repository: { type: "string", maxLength: 210, description: "For github code connectors: owner/repo identifier." },
          branch: { type: "string", maxLength: 120, description: "For github code connectors: branch name (default main)." },
        },
      },
      output: {
        type: "object",
        required: ["connector"],
        properties: {
          connector: connectorViewSchema,
        },
      },
    }, async (input, context) => {
        if (!isWorkspaceConnectorKind(input.kind)) throw new WorkspaceError("invalid_input", "Connector kind must be crm or code.");
        const scope = input.scope ?? "personal";
        if (!isWorkspaceConnectorScope(scope)) throw new WorkspaceError("invalid_input", "Connector scope must be personal or organization.");
        if (scope === "organization" && !isAdmin(context)) {
          throw new WorkspaceError("forbidden", "Only organization administrators can manage organization-wide connectors.");
        }
        const name = trimClean(input.name, MAX_CONNECTOR_NAME);
        if (!name) throw new WorkspaceError("invalid_input", "Give the workspace connector a name.");
        const description = trimClean(input.description, MAX_CONNECTOR_DESCRIPTION) || undefined;

        const existing = input.id ? await repository.connector(context.workspace, input.id) : undefined;
        if (input.id && !existing) throw new WorkspaceError("not_found", "There is no such workspace connector to update.");
        if (existing && !canManageConnector(existing, context)) {
          throw new WorkspaceError("forbidden", "You may not modify this workspace connector.");
        }
        if (existing && existing.kind !== input.kind) {
          throw new WorkspaceError("invalid_input", "A connector's kind cannot be changed after creation.");
        }

        const now = Date.now();
        let crm: StoredConnector["crm"];
        let code: StoredConnector["code"];
        let codeFiles = existing?.codeFiles;

        if (input.kind === "crm") {
          const protocol = input.protocol ?? existing?.crm?.protocol ?? "rest";
          if (!isCrmConnectorProtocol(protocol)) throw new WorkspaceError("invalid_input", "CRM protocol must be rest, webhook, or mcp.");
          const rawUrl = (input.baseUrl ?? existing?.crm?.baseUrl ?? "").trim();
          if (!rawUrl) throw new WorkspaceError("invalid_input", "A CRM connector requires a baseUrl.");
          const verifiedUrl = await checkAddress(rawUrl, addressRules);
          const lookupPath = normalizeLookupPath(input.lookupPath ?? existing?.crm?.lookupPath);
          const authHeader = validateAuthHeader(input.authHeader ?? existing?.crm?.authHeader);
          const vendorLabel = trimClean(input.vendorLabel ?? existing?.crm?.vendorLabel, 80) || undefined;
          crm = {
            protocol,
            baseUrl: verifiedUrl.replace(/\/+$/, ""),
            lookupPath,
            ...(vendorLabel ? { vendorLabel } : {}),
            ...(authHeader ? { authHeader } : {}),
          };
        } else {
          const sourceType = input.sourceType ?? existing?.code?.sourceType ?? "upload";
          if (!isCodeConnectorSource(sourceType)) throw new WorkspaceError("invalid_input", "Code connector sourceType must be github or upload.");
          if (sourceType === "github") {
            const repositoryName = trimClean(input.repository ?? existing?.code?.repository, 210);
            if (!repositoryName || !isValidGithubRepository(repositoryName)) {
              throw new WorkspaceError("invalid_input", "A GitHub connector requires repository in owner/repo format.");
            }
            const rawBase = (input.baseUrl ?? existing?.code?.baseUrl ?? GITHUB_DEFAULT_BASE).trim();
            const verifiedBase = await checkAddress(rawBase, addressRules);
            const branch = trimClean(input.branch ?? existing?.code?.branch, 120) || "main";
            code = { sourceType: "github", baseUrl: verifiedBase.replace(/\/+$/, ""), repository: repositoryName, branch };
            codeFiles = undefined;
          } else {
            const files = existing?.codeFiles ?? [];
            const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
            code = { sourceType: "upload", fileCount: files.length, totalBytes };
            codeFiles = files;
          }
        }

        let secretRef = existing?.secretRef;
        if (input.secret !== undefined) {
          if (/[\r\n\u0000]/.test(input.secret)) {
            throw new WorkspaceError("invalid_input", "Connector secret must not contain newline or NUL characters.");
          }
          if (input.secret.trim() === "") {
            await clearSecret(existing?.secretRef);
            secretRef = undefined;
          } else {
            secretRef = await saveSecret(input.secret.trim(), existing?.secretRef);
          }
        }

        const stored: StoredConnector = {
          id: existing?.id ?? randomUUID(),
          workspace: context.workspace,
          kind: input.kind,
          scope: existing?.scope ?? scope,
          ownerId: existing?.ownerId ?? context.actor.id,
          name,
          ...(description ? { description } : {}),
          enabled: input.enabled ?? existing?.enabled ?? true,
          ...(secretRef ? { secretRef } : {}),
          ...(crm ? { crm } : {}),
          ...(code ? { code } : {}),
          ...(codeFiles ? { codeFiles } : {}),
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
          version: (existing?.version ?? 0) + 1,
        };
        await repository.putConnector(stored);
        await events?.publish(context, "copilot.connector.saved", {
          connectorId: stored.id, kind: stored.kind, scope: stored.scope, name: stored.name,
        }, { subject: stored.id });
        return { connector: toView(stored) };
    }),
    define<{ connectorId: string; replace?: boolean; files: { path: string; content: string }[] }>({
      ...base,
      id: "copilot.connector.upload",
      acts: [{ act: "edit", resource: "copilot.context" }],
      kind: "command",
      effect: "write",
      idempotent: true,
      openWorld: false,
      channels: all,
      requires: { scopes: ["write"] },
      description: "Uploads or updates bounded UTF-8 source files into a locally stored uploaded code folder connector, enforcing path-traversal checks and file size limits with zero external network calls.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["connectorId", "files"],
        properties: {
          connectorId: { type: "string", minLength: 1, maxLength: 100, description: "ID of an existing code connector with sourceType upload." },
          replace: { type: "boolean", description: "When true, replaces all existing files in the uploaded folder; otherwise merges by path." },
          files: {
            type: "array",
            minItems: 1,
            maxItems: MAX_CODE_FILES,
            description: "Code files to store inside the local code folder.",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["path", "content"],
              properties: {
                path: { type: "string", minLength: 1, maxLength: 240, description: "Relative file path inside the folder (no .. or leading slash)." },
                content: { type: "string", description: "UTF-8 source file text." },
              },
            },
          },
        },
      },
      output: {
        type: "object",
        required: ["connector", "fileCount", "totalBytes"],
        properties: {
          connector: connectorViewSchema,
          fileCount: { type: "integer" },
          totalBytes: { type: "integer" },
        },
      },
    }, async (input, context) => {
        const found = await repository.connector(context.workspace, input.connectorId);
        if (!found || !canManageConnector(found, context)) {
          throw new WorkspaceError("not_found", "There is no such workspace code connector you may update.");
        }
        if (found.kind !== "code" || found.code?.sourceType !== "upload") {
          throw new WorkspaceError("invalid_input", "Code files can only be uploaded to a code connector whose sourceType is upload.");
        }
        const byPath = new Map<string, { path: string; content: string; size: number }>();
        if (!input.replace) {
          for (const existing of found.codeFiles ?? []) byPath.set(existing.path, existing);
        }
        for (const item of input.files) {
          const safePath = normalizeCodePath(item.path);
          if (!safePath) {
            throw new WorkspaceError("invalid_input", `Refused unsafe code file path: ${item.path}`);
          }
          if (item.content.includes("\u0000")) {
            throw new WorkspaceError("invalid_input", `File ${safePath} contains binary NUL bytes and cannot be stored as UTF-8 source text.`);
          }
          const size = Buffer.byteLength(item.content, "utf8");
          if (size > MAX_CODE_FILE_BYTES) {
            throw new WorkspaceError("invalid_input", `File ${safePath} exceeds the ${MAX_CODE_FILE_BYTES} byte per-file limit.`);
          }
          byPath.set(safePath, { path: safePath, content: item.content, size });
        }
        const merged = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
        if (merged.length > MAX_CODE_FILES) {
          throw new WorkspaceError("invalid_input", `An uploaded code folder holds at most ${MAX_CODE_FILES} files.`);
        }
        const totalBytes = merged.reduce((sum, file) => sum + file.size, 0);
        if (totalBytes > MAX_CODE_TOTAL_BYTES) {
          throw new WorkspaceError("invalid_input", `An uploaded code folder is limited to ${MAX_CODE_TOTAL_BYTES} bytes total.`);
        }
        const updated: StoredConnector = {
          ...found,
          code: { sourceType: "upload", fileCount: merged.length, totalBytes },
          codeFiles: merged,
          updatedAt: Date.now(),
          version: found.version + 1,
        };
        await repository.putConnector(updated);
        await events?.publish(context, "copilot.connector.saved", {
          connectorId: updated.id, kind: updated.kind, scope: updated.scope, name: updated.name,
        }, { subject: updated.id });
        return { connector: toView(updated), fileCount: merged.length, totalBytes };
    }),
    define<{ id: string }>({
      ...base,
      id: "copilot.connector.delete",
      acts: [{ act: "disconnect", resource: "copilot.context" }],
      kind: "command",
      effect: "destructive",
      idempotent: true,
      openWorld: false,
      channels: all,
      requires: { scopes: ["write"] },
      description: "Permanently deletes a workspace context connector belonging to the caller or, for organization connectors, managed by an administrator.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 100, description: "Connector ID to delete." },
        },
      },
      output: {
        type: "object",
        required: ["deleted", "id"],
        properties: {
          deleted: { type: "boolean" },
          id: { type: "string" },
        },
      },
    }, async ({ id }, context) => {
        const found = await repository.connector(context.workspace, id);
        if (!found || !canManageConnector(found, context)) {
          throw new WorkspaceError("not_found", "There is no such workspace connector you may delete.");
        }
        const deleted = await repository.removeConnector(context.workspace, id);
        if (deleted) {
          await clearSecret(found.secretRef);
          await events?.publish(context, "copilot.connector.deleted", {
            connectorId: found.id, kind: found.kind, scope: found.scope,
          }, { subject: found.id });
        }
        return { deleted, id };
    }),
    define<{ id: string }>({
      ...base,
      id: "copilot.connector.test",
      acts: [{ act: "test_connection", resource: "copilot.context" }],
      kind: "query",
      effect: "none",
      idempotent: true,
      openWorld: true,
      channels: all,
      requires: { scopes: ["read"] },
      description: "Tests connectivity and authentication of a CRM or GitHub workspace connector, or verifies an uploaded local code folder connector.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 100, description: "Connector ID to test." },
        },
      },
      output: {
        type: "object",
        required: ["ok", "connectorId", "kind", "message", "checkedAt"],
        properties: {
          ok: { type: "boolean" },
          connectorId: { type: "string" },
          kind: { type: "string", enum: [...workspaceConnectorKinds] },
          message: { type: "string" },
          checkedAt: { type: "number" },
          details: { type: "object", additionalProperties: true, description: "Optional diagnostic counts or repository metadata." },
        },
      },
    }, async ({ id }, context): Promise<WorkspaceConnectorTestResult> => {
        const found = await repository.connector(context.workspace, id);
        if (!found || !canReadConnector(found, context)) {
          throw new WorkspaceError("not_found", "There is no such workspace connector you can access.");
        }
        const checkedAt = Date.now();
        if (found.kind === "code" && found.code?.sourceType === "upload") {
          const files = found.codeFiles ?? [];
          const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
          return {
            ok: true,
            connectorId: found.id,
            kind: found.kind,
            message: `Local code folder ready with ${files.length} file(s) (${totalBytes} bytes).`,
            checkedAt,
            details: { fileCount: files.length, totalBytes, sourceType: "upload" },
          };
        }
        if (found.kind === "code" && found.code?.sourceType === "github" && found.code.repository) {
          const apiBase = (found.code.baseUrl || GITHUB_DEFAULT_BASE).replace(/\/+$/, "");
          const headers: Record<string, string> = {
            accept: "application/vnd.github+json",
            ...(await authHeadersFor(found)),
          };
          const response = await guardedFetch(`${apiBase}/repos/${found.code.repository}`, "GET", headers, undefined, addressRules, context);
          const ok = response.status >= 200 && response.status < 300;
          let defaultBranch = found.code.branch ?? "main";
          if (ok && response.body.trim()) {
            try {
              const parsed = asObject(JSON.parse(response.body));
              defaultBranch = str(parsed.default_branch) ?? defaultBranch;
            } catch { /* ignore */ }
          }
          return {
            ok,
            connectorId: found.id,
            kind: found.kind,
            message: ok
              ? `Connected to GitHub repository ${found.code.repository} (branch ${defaultBranch}).`
              : `GitHub endpoint answered HTTP ${response.status}.`,
            checkedAt,
            details: { status: response.status, repository: found.code.repository, defaultBranch },
          };
        }
        // CRM connector test
        const headers = await authHeadersFor(found);
        const baseUrl = found.crm!.baseUrl.replace(/\/+$/, "");
        const lookupPath = normalizeLookupPath(found.crm!.lookupPath);
        const target = `${baseUrl}${lookupPath}`;
        const response = found.crm!.protocol === "rest"
          ? await guardedFetch(`${target}?ping=1&limit=1`, "GET", headers, undefined, addressRules, context)
          : await guardedFetch(target, "POST", headers, JSON.stringify({ ping: true, limit: 1 }), addressRules, context);
        const ok = response.status >= 200 && response.status < 300;
        return {
          ok,
          connectorId: found.id,
          kind: found.kind,
          message: ok
            ? `Connected to CRM connector "${found.name}" (${found.crm!.protocol}).`
            : `CRM endpoint answered HTTP ${response.status}.`,
          checkedAt,
          details: { status: response.status, protocol: found.crm!.protocol },
        };
    }),
    define<{ connectorId: string; email?: string; domain?: string; query?: string; path?: string; limit?: number }>({
      ...base,
      id: "copilot.connector.query",
      acts: [{ act: "use_connection", resource: "copilot.context" }],
      kind: "query",
      effect: "none",
      idempotent: true,
      audited: true,
      openWorld: true,
      channels: all,
      requires: { scopes: ["read"] },
      description: "Queries a workspace connector for CRM context (contacts, accounts, opportunities, activities by email, domain or query) or code context (GitHub search/file or uploaded local code folder).",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["connectorId"],
        properties: {
          connectorId: { type: "string", minLength: 1, maxLength: 100, description: "Connector ID to query." },
          email: { type: "string", maxLength: 320, description: "For CRM connectors: contact email address to look up." },
          domain: { type: "string", maxLength: 200, description: "For CRM connectors: company domain to look up." },
          query: { type: "string", maxLength: 500, description: "Free-text search query for CRM records or code files." },
          path: { type: "string", maxLength: 240, description: "For code connectors: relative file path to read." },
          limit: { type: "integer", minimum: 1, maximum: 25, description: "Maximum number of records or code matches (default 10)." },
        },
      },
      output: {
        type: "object",
        required: ["kind"],
        properties: {
          kind: { type: "string", enum: [...workspaceConnectorKinds] },
          crm: { type: "object", description: "Normalized CRM context result when kind is crm." },
          code: { type: "object", description: "Normalized code context result when kind is code." },
        },
      },
    }, async (input, context) => {
      const found = await repository.connector(context.workspace, input.connectorId);
      if (!found || !canReadConnector(found, context)) {
        throw new WorkspaceError("not_found", "There is no such workspace connector you can access.");
      }
      if (!found.enabled) {
        throw new WorkspaceError("not_enabled", `Workspace connector "${found.name}" is disabled.`);
      }
      return querySingle(found, input, context, false);
    }),
  ];

  return { port, capabilities, events: workspaceConnectorEvents };
}
