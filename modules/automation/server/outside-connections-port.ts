import { randomUUID } from "node:crypto";
import { findSearchPreset } from "@open-workspace/automation-contracts/connectors";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError, isWorkspaceError } from "@open-workspace/core/errors";
import {
  MAX_CODE_FILES,
  type CodeContextResult,
  type CodeFileMatch,
  type CrmContextResult,
  type OutboundWorkspaceContentMode,
  type OutsideConnectionCategory,
  type OutsideConnectionCitation,
  type OutsideConnectionSummary,
  type OutsideSearchItem,
  type OutsideSearchResult,
} from "@open-workspace/core/outside-connections";
import { auditActorAttribution, outboundAgentHeaders } from "@open-workspace/server-core/agents";
import { noteAudit, type AuditRepository } from "@open-workspace/server-core/audit";
import type { FileLabelsPort } from "@open-workspace/server-core/data-sync";
import type {
  OutsideCodeLookupRequest,
  OutsideConnectionsService,
  OutsideCrmLookupRequest,
  OutsideDlpContext,
  OutsideReadRequest,
  OutsideSearchRequest,
} from "@open-workspace/server-core/outside-connections";
import { scanOutsideContent } from "@open-workspace/server-core/prompt-injection";
import { checkAddress, type AddressRules } from "@open-workspace/server-core/subscriptions/webhooks";
import {
  prepareOutboundTraceSync,
  recordCrossSystemSpan,
  type CrossSystemTracesRepository,
} from "@open-workspace/server-core/trace-propagation";
import type { Presented } from "./mcp-client.ts";
import { enforceOutboundDlp } from "./outbound-dlp.ts";
import { RetryLater } from "@open-workspace/server-core/tasks";
import { quotaError, type SearchGuard } from "./search-guard.ts";
import { failedResponse, OutsideTimeout, send, type OutsideTransport } from "./outside.ts";
import type { AutomationRepository, Connector, ConnectorLink } from "./repository.ts";

/*
 * Unified Outside Connections Port implementation (Requirement V.1–V.6; decisions 0055, 0080).
 *
 * Serves every assistant (Copilot, Gems, Research, Briefings, Decks, Mail AI, Workspace Agent) over
 * the single X6/X8 connection catalog (`automation_connectors` + `automation_connector_links`).
 *
 * Every read enforces:
 *  - X8 audience & enabled/allowed read-only operation checks
 *  - X8 data-kind, private-only, and G9 residency checks (`checkSending`)
 *  - V.4 outbound DLP (`enforceOutboundDlp`: BP30 labels, typed sensitive values, `outboundWorkspaceContent`)
 *  - V.6 monthly call cap (`429 rate_limited`) and department-aggregated usage recording
 *  - V.5 Part N.5 outside-content prompt-injection scanning (`outsideOrg: true`, `triggerKind: "content"`,
 *    `injectionFlagged`, `requiresDetailReview`)
 *  - BP66 agent-delegated outbound identity attribution headers + audit trail with `sentArguments`
 */

const HTTP_TIMEOUT_MS = 15_000;


export interface OutsideConnectionsPortDeps {
  searchGuard?: SearchGuard;
  grantOf?(connector: Connector, link?: ConnectorLink): string;
  repository: AutomationRepository;
  audit?: AuditRepository;
  traces?: CrossSystemTracesRepository;
  fileLabels?: FileLabelsPort;
  rules(): Promise<AddressRules>;
  transport?: OutsideTransport;
  now(): number;
  offeredTo(connector: Connector, userId: string): Promise<boolean>;
  namedOn(link: ConnectorLink, userId: string, flow?: string): Promise<boolean>;
  checkSending(connector: Pick<Connector, "id" | "name" | "address" | "data">, context: ExecutionContext, kinds: string[], args: Record<string, unknown>): Promise<void>;
  presented(connector: Connector, link: ConnectorLink | undefined, context: ExecutionContext): Promise<Presented>;
  checkAndRecordUsage(connector: Connector, context: ExecutionContext): Promise<void>;
  callMcpRead(context: ExecutionContext, input: { connector: string; operation: string; arguments: Record<string, unknown>; connection?: string }, dlp?: OutsideDlpContext): Promise<{
    connector: string;
    operation: string;
    data: unknown;
    records?: unknown[];
    sentArguments: Record<string, unknown>;
    injectionFlagged?: boolean;
    matchedInjectionRules?: string[];
    requiresDetailReview?: boolean;
  }>;
}

function inferCategory(connector: Connector): OutsideConnectionCategory {
  if (connector.category) return connector.category;
  if (connector.presetId) return "search";
  if (connector.crm) return "crm";
  if (connector.code || connector.kind === "code") return "code";
  return "general";
}

function defaultOutboundMode(connector: Connector): OutboundWorkspaceContentMode {
  if (connector.outboundWorkspaceContent) return connector.outboundWorkspaceContent;
  const category = inferCategory(connector);
  return category === "search" ? "none" : "titles";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function buildCitation(
  connector: Connector,
  operation: string,
  sentArguments: Record<string, unknown>,
  rawContent: unknown,
): OutsideConnectionCitation {
  const textToScan = typeof rawContent === "string" ? rawContent : JSON.stringify(rawContent ?? "");
  const scan = scanOutsideContent(textToScan);
  return {
    connectionId: connector.id,
    connectionName: connector.name,
    operation,
    sentArguments,
    outsideOrg: true,
    triggerKind: "content",
    ...(scan.flagged
      ? {
          injectionFlagged: true,
          matchedInjectionRules: scan.matchedRules,
          requiresDetailReview: true,
        }
      : {}),
  };
}

/** MCP also lists resources and extraction tools. Never guess from catalog order. */
function searchOperation(connector: Connector) {
  const configured = connector.presetId && findSearchPreset(connector.presetId);
  const names = [
    ...(connector.presetId === "exa" ? ["web_search_exa"] : []),
    ...(connector.presetId === "parallel" ? ["web_search"] : []),
    ...(configured ? [configured.operations[0].name] : ["web_search", "search", "query"]),
  ];
  for (const name of names) {
    const op = connector.operations.find(item => item.name === name && item.reads && item.state === "allowed");
    if (op) return op;
  }
  throw new WorkspaceError("forbidden", "The connector has no approved search operation.");
}

function searchArguments(preset: string | undefined, operation: string, query: string, limit: number) {
  if (preset === "parallel" && operation === "web_search") return { objective: query, search_queries: [query] };
  if (preset === "exa" && operation === "web_search_exa") return { query, numResults: limit };
  if (preset === "tavily") return { query, max_results: limit };
  return { query, limit };
}

export function normalizeSearchItems(payload: unknown, limit: number): OutsideSearchItem[] {
  const rec = asRecord(payload);
  let candidates: unknown[] = [];
  if (Array.isArray(payload)) {
    candidates = payload;
  } else if (rec) {
    // Support Tavily (`results`), Exa (`results`), Brave (`web.results`), Bocha (`data.webPages.value`),
    // Alibaba Cloud IQS (`pageItems`), Parallel (`results`), and generic `{ items / results / data }`.
    const web = asRecord(rec.web);
    const data = asRecord(rec.data);
    const webPages = asRecord(data?.webPages);
    candidates = asArray(
      rec.results
      ?? rec.pageItems
      ?? web?.results
      ?? webPages?.value
      ?? rec.items
      ?? (Array.isArray(rec.data) ? rec.data : undefined),
    );
    if (!candidates.length && typeof rec.text === "string") {
      candidates = [{ snippet: rec.text }];
    }
  } else if (typeof payload === "string" && payload.trim()) {
    candidates = [{ snippet: payload.trim() }];
  }

  const items: OutsideSearchItem[] = [];
  for (const rawItem of candidates) {
    if (items.length >= limit) break;
    const item = asRecord(rawItem);
    if (!item) {
      if (typeof rawItem === "string" && rawItem.trim()) {
        const scan = scanOutsideContent(rawItem);
        items.push({
          title: "",
          snippet: rawItem.trim().slice(0, 1200),
          ...(scan.flagged ? { injectionFlagged: true, matchedInjectionRules: scan.matchedRules } : {}),
        });
      }
      continue;
    }
    // A URL, hostname or UI placeholder is never a title supplied by the provider.
    const title = str(item.title) ?? str(item.name) ?? "";
    const url = str(item.url) ?? str(item.link) ?? str(item.displayUrl);
    const snippet = str(item.mainText)
      ?? str(item.content)
      ?? str(item.snippet)
      ?? str(item.description)
      ?? str(item.summary)
      ?? str(item.text)
      ?? (title || url || str(item.hostname) || "");
    const publishedAt = str(item.publishedDate) ?? str(item.publishedTime) ?? str(item.dateLastCrawled) ?? str(item.age);
    const scan = scanOutsideContent(`${title}\n${snippet}`);
    items.push({
      title: title.slice(0, 300),
      ...(url ? { url } : {}),
      snippet: snippet.slice(0, 2000),
      ...(publishedAt ? { publishedAt } : {}),
      ...(scan.flagged ? { injectionFlagged: true, matchedInjectionRules: scan.matchedRules } : {}),
    });
  }
  return items;
}

function normalizeCrmResponse(connector: Connector, payload: unknown, fetchedAt: number, citation: OutsideConnectionCitation): CrmContextResult {
  const rec = asRecord(payload) ?? {};
  const contacts = asArray(rec.contacts).map((raw, idx) => {
    const r = asRecord(raw) ?? {};
    return {
      id: str(r.id) ?? `contact-${idx + 1}`,
      name: str(r.name) ?? str(r.fullName) ?? str(r.email) ?? "Contact",
      ...(str(r.email) ? { email: str(r.email) } : {}),
      ...(str(r.title) ? { title: str(r.title) } : {}),
      ...(str(r.accountId) ? { accountId: str(r.accountId) } : {}),
      ...(str(r.accountName) ? { accountName: str(r.accountName) } : {}),
      ...(str(r.phone) ? { phone: str(r.phone) } : {}),
      ...(str(r.url) ? { url: str(r.url) } : {}),
    };
  });
  const accounts = asArray(rec.accounts).map((raw, idx) => {
    const r = asRecord(raw) ?? {};
    return {
      id: str(r.id) ?? `account-${idx + 1}`,
      name: str(r.name) ?? "Account",
      ...(str(r.domain) ? { domain: str(r.domain) } : {}),
      ...(str(r.industry) ? { industry: str(r.industry) } : {}),
      ...(str(r.stage) ? { stage: str(r.stage) } : {}),
      ...(str(r.owner) ? { owner: str(r.owner) } : {}),
      ...(str(r.url) ? { url: str(r.url) } : {}),
    };
  });
  const opportunities = asArray(rec.opportunities ?? rec.deals).map((raw, idx) => {
    const r = asRecord(raw) ?? {};
    return {
      id: str(r.id) ?? `opp-${idx + 1}`,
      name: str(r.name) ?? "Opportunity",
      ...(str(r.accountName) ? { accountName: str(r.accountName) } : {}),
      stage: str(r.stage) ?? "open",
      ...(typeof r.amount === "number" ? { amount: r.amount } : {}),
      ...(str(r.currency) ? { currency: str(r.currency) } : {}),
      ...(str(r.closeDate) ? { closeDate: str(r.closeDate) } : {}),
      ...(str(r.url) ? { url: str(r.url) } : {}),
    };
  });
  const activities = asArray(rec.activities).map((raw, idx) => {
    const r = asRecord(raw) ?? {};
    return {
      id: str(r.id) ?? `act-${idx + 1}`,
      kind: str(r.kind) ?? "note",
      summary: str(r.summary) ?? str(r.note) ?? "",
      ...(str(r.at) ? { at: str(r.at) } : {}),
      ...(str(r.actor) ? { actor: str(r.actor) } : {}),
    };
  });
  return {
    connectorId: connector.id,
    connectorName: connector.name,
    ...(connector.crm?.vendorLabel ? { vendorLabel: connector.crm.vendorLabel } : {}),
    contacts,
    accounts,
    opportunities,
    activities,
    fetchedAt,
    citation,
  };
}

// Only an already routed operation supplies an account. Recheck that exact grant, even if another account is available.
type RoutedAccount = { id: string; flow?: string };

export function createOutsideConnectionsPort(deps: OutsideConnectionsPortDeps) {
  const { repository, audit, fileLabels, now } = deps;

  async function resolveUsableLink(connector: Connector, context: ExecutionContext, account?: RoutedAccount): Promise<{ allowed: boolean; link?: ConnectorLink }> {
    if (!connector.enabled || connector.kind === "agent") return { allowed: false };
    const links = await repository.connectorLinks(context.workspace, { connector: connector.id });
    if (context.actor.kind !== "service" && await deps.offeredTo(connector, context.actor.id)) {
      const personal = links.find((l) => l.kind === "personal" && l.person?.id === context.actor.id);
      if (personal?.state === "connected" && (!account || account.id === personal.id)) return { allowed: true, link: personal };
      if (!personal && connector.signIn.kind === "none" && (!account || account.id === connector.id)) return { allowed: true };
    }
    for (const link of links) {
      if (account && link.id !== account.id) continue;
      if (link.kind === "organization" && link.state === "connected" && await deps.namedOn(link, context.actor.id, account?.flow)) {
        return { allowed: true, link };
      }
    }
    // Personal connectors added by the caller (e.g., uploaded code folder) with no external signIn are directly usable.
    if (!account && connector.addedBy?.id === context.actor.id && connector.signIn.kind === "none") {
      return { allowed: true };
    }
    return { allowed: false };
  }

  async function accessibleConnectors(context: ExecutionContext, category?: OutsideConnectionCategory, connectionId?: string, account?: RoutedAccount): Promise<{ connector: Connector; link?: ConnectorLink }[]> {
    const all = connectionId
      ? [await repository.connector(context.workspace, connectionId)].filter((c): c is Connector => Boolean(c))
      : await repository.connectors(context.workspace);
    const matches: { connector: Connector; link?: ConnectorLink }[] = [];
    for (const connector of all) {
      if (!connector.enabled || connector.kind === "agent") continue;
      if (category && inferCategory(connector) !== category) continue;
      const resolved = await resolveUsableLink(connector, context, account);
      if (!resolved.allowed) continue;
      matches.push({ connector, link: resolved.link });
    }
    return matches;
  }

  async function recordOutsideAudit(
    context: ExecutionContext,
    connector: Connector,
    link: ConnectorLink | undefined,
    operation: string,
    sentArguments: Record<string, unknown>,
    outcome: "done" | "forbidden" | "rate_limited" | "invalid_input" | "unavailable",
    injectionFlagged?: boolean,
  ) {
    const attribution = auditActorAttribution(context);
    const externalService = `${connector.kind}:${connector.name}`;
    noteAudit(context, { externalService });
    await audit?.add({
      id: randomUUID(),
      workspace: context.workspace,
      at: now(),
      actor: context.actor,
      channel: context.channel,
      capability: "automation.connection.read",
      outcome,
      requestId: context.requestId,
      ...(context.correlationId ? { correlationId: context.correlationId } : {}),
      ...(context.taskId ? { taskId: context.taskId } : {}),
      ...attribution,
      externalService,
      operation: {
        connection: link?.id ?? connector.id,
        onBehalfOf: attribution.onBehalfOfUserId ?? context.actor.id,
        service: `${connector.id}:${operation}`,
        externalService,
        sentArguments,
        resource: { workspace: context.workspace, type: "automation.connector", id: connector.id },
        ...(injectionFlagged ? { ending: "injection_flagged" } : {}),
      },
    }).catch(() => undefined);
  }

  async function httpJsonRequest(
    context: ExecutionContext,
    connector: Connector,
    link: ConnectorLink | undefined,
    url: string,
    init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string; authHeaderOverride?: string },
  ): Promise<unknown> {
    const rules = await deps.rules();
    const safeUrl = await checkAddress(url, rules);
    const shown = await deps.presented(connector, link, context);
    const outboundTrace = prepareOutboundTraceSync(context, {
      spanSeed: `outside-http:${connector.id}:${init.method}:${now()}`,
    });
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...outboundAgentHeaders(context),
      ...outboundTrace.headers,
      ...(init.headers ?? {}),
    };
    if (shown) {
      const authHeader = init.authHeaderOverride?.trim() || shown.header;
      headers[authHeader] = shown.value;
    }
    const callStart = now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
    const guard = connector.presetId && deps.grantOf ? deps.searchGuard?.operation(deps.grantOf(connector, link), HTTP_TIMEOUT_MS) : undefined;
    try {
      let status: number;
      let text: string;
      try {
        // A retry shares the original deadline. Never replay POSTs or retry a rejected credential.
        const transport = guard ? guard.wrap(deps.transport ?? send) : deps.transport ?? send;
        const request = {
          method: init.method, url: safeUrl, headers, rules, signal: controller.signal,
          ...(init.body !== undefined ? { body: init.body } : {}),
          timeoutMs: HTTP_TIMEOUT_MS,
        };
        const retryable = init.method === "GET";
        for (let attempt = 0; ; attempt++) {
          try {
            const answer = await transport(request);
            if (retryable && !attempt && [502, 503, 504].includes(answer.status)) {
              guard?.retry();
              continue;
            }
            if (answer.truncated) throw new WorkspaceError("unavailable", "The outside response exceeded the size limit.");
            status = answer.status;
            text = answer.text;
            break;
          } catch (error) {
            if (!retryable || attempt || controller.signal.aborted || isWorkspaceError(error)
              || error instanceof RetryLater || error instanceof OutsideTimeout || (guard && !guard.canRetry())) throw error;
            guard?.retry();
          }
        }
      } catch (error) {
        const callEnd = now();
        await recordCrossSystemSpan(deps.traces, undefined, context, {
          traceId: outboundTrace.traceId,
          spanId: outboundTrace.spanId,
          ...(outboundTrace.parentSpanId ? { parentSpanId: outboundTrace.parentSpanId } : {}),
          correlationId: outboundTrace.correlationId,
          traceparent: outboundTrace.traceparent,
          direction: "outbound",
          channel: "http",
          operationName: `connector.${connector.name}.${init.method.toLowerCase()}`,
          connectionId: connector.id,
          stageTimeClass: "outside_call",
          failureClass: "outside_error",
          status: "error",
          startedAt: callStart,
          endedAt: callEnd,
          durationMs: Math.max(0, callEnd - callStart),
          sourceResourceType: "automation.connector",
          sourceResourceId: connector.id,
          metadata: {
            method: init.method,
            actorId: context.actor.id,
            personalScope: true,
            ...(link ? { linkKind: link.kind } : {}),
          },
        }).catch(() => undefined);
        if (error instanceof RetryLater && !error.unavailable) throw new WorkspaceError("rate_limited", "The outside service rate limited this request.");
        throw new WorkspaceError("unavailable", controller.signal.aborted || error instanceof OutsideTimeout ? "The outside request timed out." : "The outside request failed.");
      }
      const callEnd = now();
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        // HTML sign-in pages and malformed bodies are not successful JSON reads.
        payload = undefined;
      }
      const ok = status >= 200 && status < 300 && payload != null && !failedResponse(payload);
      await recordCrossSystemSpan(deps.traces, undefined, context, {
        traceId: outboundTrace.traceId,
        spanId: outboundTrace.spanId,
        ...(outboundTrace.parentSpanId ? { parentSpanId: outboundTrace.parentSpanId } : {}),
        correlationId: outboundTrace.correlationId,
        traceparent: outboundTrace.traceparent,
        direction: "outbound",
        channel: "http",
        operationName: `connector.${connector.name}.${init.method.toLowerCase()}`,
        connectionId: connector.id,
        stageTimeClass: "outside_call",
        ...(ok ? {} : { failureClass: "outside_error" as const }),
        status: ok ? "ok" : "error",
        startedAt: callStart,
        endedAt: callEnd,
        durationMs: Math.max(0, callEnd - callStart),
        sourceResourceType: "automation.connector",
        sourceResourceId: connector.id,
        metadata: {
          httpStatus: status,
          method: init.method,
          actorId: context.actor.id,
          personalScope: true,
          ...(link ? { linkKind: link.kind } : {}),
        },
      }).catch(() => undefined);
      if (!ok) {
        if (guard && failedResponse(payload) && quotaError(payload)) {
          await guard.recordLimit();
          throw new WorkspaceError("rate_limited", "The outside service rate limited this request.");
        }
        if (status === 429) throw new WorkspaceError("rate_limited", "The outside service rate limited this request.");
        throw new WorkspaceError("unavailable", "The outside service did not return a valid result (HTTP " + status + ").");
      }
      return payload;
    } finally {
      clearTimeout(timer);
    }
  }

  async function executeSearchOnConnector(
    context: ExecutionContext,
    connector: Connector,
    link: ConnectorLink | undefined,
    input: OutsideSearchRequest,
  ): Promise<OutsideSearchResult> {
    const limit = Math.max(1, Math.min(20, input.limit ?? 8));
    const readOp = searchOperation(connector);
    const preset = connector.presetId ? findSearchPreset(connector.presetId) : undefined;
    const rawArgs: Record<string, unknown> = { query: input.query.trim(), limit };
    if (connector.kind === "mcp") {
      const res = await deps.callMcpRead(context, {
        connector: connector.id,
        operation: readOp.name,
        arguments: searchArguments(connector.presetId, readOp.name, input.query.trim(), limit),
        ...(link ? { connection: link.id } : {}),
      }, input);
      const items = normalizeSearchItems(res.data, limit);
      const citation = buildCitation(connector, readOp.name, res.sentArguments, res.data);
      return { citation, items, raw: res.data };
    }
    const sentArguments = await enforceOutboundDlp({
      workspace: context.workspace,
      connectionName: connector.name,
      args: rawArgs,
      policyMode: defaultOutboundMode(connector),
      dlp: input,
      fileLabels,
    });
    await deps.checkSending(connector, context, ["workspace"], sentArguments);
    await deps.checkAndRecordUsage(connector, context);

    let payload: unknown;
    try {
      // Verified HTTP REST search presets & generic HTTP search endpoints.
      if (connector.presetId === "brave" || preset?.method === "GET") {
        const endpoint = new URL(connector.address);
        endpoint.searchParams.set("q", String(sentArguments.query ?? ""));
        endpoint.searchParams.set("count", String(limit));
        payload = await httpJsonRequest(context, connector, link, endpoint.toString(), { method: "GET" });
      } else if (connector.presetId === "alibaba-iqs") {
        // Verified Alibaba Cloud IQS unified search API (`POST https://cloud-iqs.aliyuncs.com/search/unified`).
        const body = {
          query: String(sentArguments.query ?? ""),
          engineType: "CNAuto",
          contents: { mainText: true },
        };
        payload = await httpJsonRequest(context, connector, link, connector.address, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      } else if (connector.presetId === "bocha") {
        const body = {
          query: String(sentArguments.query ?? ""),
          count: limit,
          summary: true,
        };
        payload = await httpJsonRequest(context, connector, link, connector.address, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      } else if (connector.presetId === "exa") {
        const body = {
          query: String(sentArguments.query ?? ""),
          numResults: limit,
          contents: { text: true },
        };
        payload = await httpJsonRequest(context, connector, link, connector.address, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      } else {
        // Tavily REST or generic HTTP POST search endpoint.
        const body = {
          query: String(sentArguments.query ?? ""),
          max_results: limit,
          search_depth: "basic",
        };
        payload = await httpJsonRequest(context, connector, link, connector.address, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      }
      const record = asRecord(payload);
      if (connector.presetId && !Array.isArray(payload) && !Array.isArray(record?.results) && !Array.isArray(record?.pageItems)
        && !Array.isArray(asRecord(record?.web)?.results) && !Array.isArray(asRecord(asRecord(record?.data)?.webPages)?.value)) {
        throw new WorkspaceError("unavailable", "The search provider did not return a result list.");
      }
    } catch (error) {
      const code = isWorkspaceError(error) && (error.code === "forbidden" || error.code === "rate_limited") ? error.code : "unavailable";
      await recordOutsideAudit(context, connector, link, readOp.name, sentArguments, code);
      throw error;
    }

    const items = normalizeSearchItems(payload, limit);
    const citation = buildCitation(connector, readOp.name, sentArguments, payload);
    await recordOutsideAudit(context, connector, link, readOp.name, sentArguments, "done", citation.injectionFlagged);
    return { citation, items, raw: payload };
  }

  async function executeCrmOnConnector(
    context: ExecutionContext,
    connector: Connector,
    link: ConnectorLink | undefined,
    input: OutsideCrmLookupRequest,
  ): Promise<CrmContextResult> {
    const readOp = connector.operations.find(op => op.reads && op.state === "allowed" && !op.name.startsWith("mcp:"));
    if (!readOp) throw new WorkspaceError("forbidden", "The connector has no approved lookup operation.");
    const rawArgs: Record<string, unknown> = {
      ...(input.email ? { email: input.email } : {}),
      ...(input.domain ? { domain: input.domain } : {}),
      ...(input.query ? { query: input.query } : {}),
      ...(input.limit ? { limit: input.limit } : {}),
    };
    if (connector.kind === "mcp" || connector.crm?.protocol === "mcp") {
      const res = await deps.callMcpRead(context, {
        connector: connector.id,
        operation: readOp.name,
        arguments: rawArgs,
        ...(link ? { connection: link.id } : {}),
      }, input);
      const citation = buildCitation(connector, readOp.name, res.sentArguments, res.data);
      return normalizeCrmResponse(connector, res.data, now(), citation);
    }
    const sentArguments = await enforceOutboundDlp({
      workspace: context.workspace,
      connectionName: connector.name,
      args: rawArgs,
      policyMode: defaultOutboundMode(connector),
      dlp: input,
      fileLabels,
    });
    await deps.checkSending(connector, context, ["workspace"], sentArguments);
    await deps.checkAndRecordUsage(connector, context);

    let payload: unknown;
    try {
      const base = (connector.crm?.baseUrl || connector.address).replace(/\/+$/, "");
      const isRest = (connector.crm?.protocol ?? "rest") === "rest";
      const lookupPath = connector.crm?.protocol === "webhook"
        ? ""
        : (connector.crm?.lookupPath ?? "/context/lookup");
      const rawUrl = lookupPath ? `${base}${lookupPath.startsWith("/") ? lookupPath : `/${lookupPath}`}` : base;
      const authHeaderOverride = connector.crm?.authHeader?.trim() || undefined;
      if (isRest) {
        const target = new URL(rawUrl);
        if (typeof sentArguments.email === "string") target.searchParams.set("email", sentArguments.email);
        if (typeof sentArguments.domain === "string") target.searchParams.set("domain", sentArguments.domain);
        if (typeof sentArguments.query === "string") target.searchParams.set("query", sentArguments.query);
        if (typeof sentArguments.limit === "number") target.searchParams.set("limit", String(sentArguments.limit));
        payload = await httpJsonRequest(context, connector, link, target.toString(), {
          method: "GET",
          ...(authHeaderOverride ? { authHeaderOverride } : {}),
        });
      } else {
        payload = await httpJsonRequest(context, connector, link, rawUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(sentArguments),
          ...(authHeaderOverride ? { authHeaderOverride } : {}),
        });
      }
      const records = asRecord(payload);
      if (!records || ![records.contacts, records.accounts, records.opportunities, records.deals, records.activities].some(Array.isArray)) {
        throw new WorkspaceError("unavailable", "The CRM service returned an unrecognized result.");
      }
    } catch (error) {
      const code = isWorkspaceError(error) && (error.code === "forbidden" || error.code === "rate_limited") ? error.code : "unavailable";
      await recordOutsideAudit(context, connector, link, readOp.name, sentArguments, code);
      throw error;
    }

    const citation = buildCitation(connector, readOp.name, sentArguments, payload);
    await recordOutsideAudit(context, connector, link, readOp.name, sentArguments, "done", citation.injectionFlagged);
    return normalizeCrmResponse(connector, payload, now(), citation);
  }

  async function executeCodeOnConnector(
    context: ExecutionContext,
    connector: Connector,
    link: ConnectorLink | undefined,
    input: OutsideCodeLookupRequest,
  ): Promise<CodeContextResult> {
    const limit = Math.max(1, Math.min(50, input.limit ?? 15));
    const operation = "query";
    const rawArgs: Record<string, unknown> = {
      ...(input.query ? { query: input.query } : {}),
      ...(input.path ? { path: input.path } : {}),
      limit,
    };

    // Local uploaded code folder stays 100% inside the workspace (no external network call).
    if (connector.kind === "code" || connector.code?.sourceType === "upload") {
      const files = connector.codeFiles ?? [];
      const needle = (input.query ?? "").trim().toLowerCase();
      const pathFilter = (input.path ?? "").trim().toLowerCase();
      const matches: CodeFileMatch[] = [];
      for (const file of files) {
        if (matches.length >= limit) break;
        if (pathFilter && !file.path.toLowerCase().includes(pathFilter)) continue;
        if (!needle) {
          matches.push({ path: file.path, excerpt: file.content.slice(0, 600), line: 1, size: file.size });
          continue;
        }
        const lowerContent = file.content.toLowerCase();
        const lowerPath = file.path.toLowerCase();
        const idx = lowerContent.indexOf(needle);
        if (idx >= 0) {
          const line = file.content.slice(0, idx).split("\n").length;
          const start = Math.max(0, idx - 120);
          const excerpt = file.content.slice(start, Math.min(file.content.length, idx + 360));
          matches.push({ path: file.path, excerpt, line, size: file.size });
        } else if (lowerPath.includes(needle)) {
          matches.push({ path: file.path, excerpt: file.content.slice(0, 600), line: 1, size: file.size });
        }
      }
      const citation: OutsideConnectionCitation = {
        connectionId: connector.id,
        connectionName: connector.name,
        operation,
        sentArguments: rawArgs,
        outsideOrg: true,
        triggerKind: "content",
      };
      return {
        connectorId: connector.id,
        connectorName: connector.name,
        sourceType: "upload",
        files: matches,
        totalFiles: files.length,
        fetchedAt: now(),
        citation,
      };
    }

    // Remote GitHub REST repository connector: enforce full V.4 DLP, G9 residency, and V.6 monthly cap!
    const sentArguments = await enforceOutboundDlp({
      workspace: context.workspace,
      connectionName: connector.name,
      args: rawArgs,
      policyMode: defaultOutboundMode(connector),
      dlp: input,
      fileLabels,
    });
    await deps.checkSending(connector, context, ["workspace"], sentArguments);
    await deps.checkAndRecordUsage(connector, context);

    const normalizeCodePath = (raw: string): string => {
      const cleaned = raw.replace(/\\/g, "/").trim().replace(/^\/+/, "").replace(/\/+$/, "");
      if (!cleaned) throw new WorkspaceError("invalid_input", "Code path must not be empty.");
      const normalized: string[] = [];
      for (const segment of cleaned.split("/")) {
        if (!segment || segment === ".") continue;
        if (segment === ".." || segment.includes("\0")) {
          throw new WorkspaceError("invalid_input", "Code path must not contain traversal segments ('..') or null bytes.");
        }
        normalized.push(segment);
      }
      if (!normalized.length) throw new WorkspaceError("invalid_input", "Code path must not be empty.");
      return normalized.join("/");
    };

    const apiBase = (connector.code?.baseUrl || connector.address || "https://api.github.com").replace(/\/+$/, "");
    const repo = connector.code?.repository ?? "";
    const branch = connector.code?.branch ?? "main";
    let payload: unknown;
    const files: CodeFileMatch[] = [];
    try {
      const requestedPath = typeof sentArguments.path === "string" ? sentArguments.path : undefined;
      if (requestedPath && repo) {
        const safePath = normalizeCodePath(requestedPath);
        const repoSegments = repo.split("/").filter(Boolean);
        if (repoSegments.length !== 2 || repoSegments.some((seg) => seg === "." || seg === ".." || !/^[A-Za-z0-9._-]+$/.test(seg))) {
          throw new WorkspaceError("invalid_input", "GitHub repository must be in 'owner/repo' format.");
        }
        const encodedRepo = repoSegments.map(encodeURIComponent).join("/");
        const encodedPath = safePath.split("/").map(encodeURIComponent).join("/");
        // The repository overview may be README, README.md or another supported format.
        // Preserve exact paths for direct API requests and explicit filenames.
        const overview = /^readme(?:\.md)?$/i.test(safePath) && /\breadme\b(?!\.[a-z])/i.test(input.userPrompt ?? "");
        const resource = overview ? "readme" : "contents/" + encodedPath;
        const url = apiBase + "/repos/" + encodedRepo + "/" + resource + "?ref=" + encodeURIComponent(branch);
        payload = await httpJsonRequest(context, connector, link, url, { method: "GET" });
        const rec = asRecord(payload);
        if (rec) {
          const decoded = rec.encoding === "base64" && typeof rec.content === "string"
            ? Buffer.from(rec.content.replace(/\s+/g, ""), "base64").toString("utf8")
            : str(rec.content) ?? "";
          files.push({
            path: str(rec.path) ?? safePath,
            excerpt: decoded.slice(0, 2000),
            line: 1,
            size: typeof rec.size === "number" ? rec.size : Buffer.byteLength(decoded, "utf8"),
            ...(str(rec.html_url) ? { url: str(rec.html_url) } : {}),
          });
        }
      } else {
        const q = `${String(sentArguments.query ?? "").trim()}${repo ? ` repo:${repo}` : ""}`.trim();
        const url = `${apiBase}/search/code?q=${encodeURIComponent(q)}&per_page=${limit}`;
        payload = await httpJsonRequest(context, connector, link, url, { method: "GET" });
        const rec = asRecord(payload);
        for (const item of asArray(rec?.items).slice(0, limit)) {
          const r = asRecord(item) ?? {};
          const path = str(r.path) ?? str(r.name) ?? "file";
          files.push({
            path,
            excerpt: str(r.fragment) ?? str(r.snippet) ?? path,
            size: typeof r.size === "number" ? r.size : 0,
            ...(str(r.html_url) ? { url: str(r.html_url) } : {}),
          });
        }
      }
    } catch (error) {
      const code = isWorkspaceError(error) && (error.code === "forbidden" || error.code === "rate_limited" || error.code === "invalid_input") ? error.code : "unavailable";
      await recordOutsideAudit(context, connector, link, operation, sentArguments, code);
      throw error;
    }

    const citation = buildCitation(connector, operation, sentArguments, payload);
    await recordOutsideAudit(context, connector, link, operation, sentArguments, "done", citation.injectionFlagged);
    return {
      connectorId: connector.id,
      connectorName: connector.name,
      sourceType: "github",
      ...(repo ? { repository: repo } : {}),
      branch,
      files,
      totalFiles: Math.min(MAX_CODE_FILES, files.length),
      fetchedAt: now(),
      citation,
    };
  }

  return {
    async probe(context: ExecutionContext, connector: Connector, link: ConnectorLink | undefined) {
      if (connector.kind === "code") {
        if (!connector.codeFiles?.length) throw new WorkspaceError("not_configured", "No uploaded files are available.");
        return;
      }
      if (connector.signIn.kind !== "none" && !link) throw new WorkspaceError("not_configured", "Connect an account before testing.");
      const query = "example.org";
      const category = inferCategory(connector);
      // Probe with fixed public values, through the same policy, credentials and limits as a read.
      if (category === "search") {
        await executeSearchOnConnector(context, connector, link, { query, userPrompt: query, limit: 1 });
      } else if (category === "crm") {
        await executeCrmOnConnector(context, connector, link, { query, userPrompt: query, limit: 1 });
      } else {
        await deps.checkSending(connector, context, [], {});
        await deps.checkAndRecordUsage(connector, context);
        if (category === "general") {
          await httpJsonRequest(context, connector, link, connector.address, { method: "GET" });
          return;
        }
        const repo = connector.code?.repository;
        const base = (connector.code?.baseUrl || connector.address).replace(/\/+$/, "");
        const url = repo ? base + "/repos/" + repo.split("/").map(encodeURIComponent).join("/") : base;
        const metadata = asRecord(await httpJsonRequest(context, connector, link, url, { method: "GET" }));
        if (repo ? str(metadata?.full_name)?.toLowerCase() !== repo.toLowerCase() : !str(metadata?.repository_url)) {
          throw new WorkspaceError("unavailable", "The repository service returned unexpected metadata.");
        }
      }
    },
    async list(context, filter = {}) {
      const items = await accessibleConnectors(context, filter.category);
      return items.map(({ connector }): OutsideConnectionSummary => ({
        id: connector.id,
        name: connector.name,
        ...(connector.description ? { description: connector.description } : {}),
        kind: connector.kind,
        category: inferCategory(connector),
        ...(connector.presetId ? { presetId: connector.presetId } : {}),
        outboundWorkspaceContent: defaultOutboundMode(connector),
        ...(connector.monthlyCallLimit !== undefined ? { monthlyCallLimit: connector.monthlyCallLimit } : {}),
        ...(connector.data.region ? { dataRegion: connector.data.region } : {}),
        enabled: connector.enabled,
        readOperations: connector.operations.filter((op) => op.reads && op.state === "allowed").map((op) => op.name),
      }));
    },

    async lookupCrm(context, input) {
      const targets = await accessibleConnectors(context, "crm", input.connectionId);
      const results: CrmContextResult[] = [];
      const citations: OutsideConnectionCitation[] = [];
      for (const { connector, link } of targets) {
        const result = await executeCrmOnConnector(context, connector, link, input);
        results.push(result);
        if (result.citation) citations.push(result.citation);
      }
      return { results, citations };
    },

    async queryCode(context, input) {
      const targets = await accessibleConnectors(context, "code", input.connectionId);
      const results: CodeContextResult[] = [];
      const citations: OutsideConnectionCitation[] = [];
      for (const { connector, link } of targets) {
        const result = await executeCodeOnConnector(context, connector, link, input);
        results.push(result);
        if (result.citation) citations.push(result.citation);
      }
      return { results, citations };
    },

    async search(context, input) {
      if (!input.query.trim()) return [];
      const targets = await accessibleConnectors(context, "search", input.connectionId);
      const out: OutsideSearchResult[] = [];
      for (const { connector, link } of targets) {
        out.push(await executeSearchOnConnector(context, connector, link, input));
      }
      return out;
    },

    async read(context, input: OutsideReadRequest, account?: RoutedAccount) {
      const targets = await accessibleConnectors(context, undefined, input.connectionId, account);
      const match = targets[0];
      if (!match) {
        throw new WorkspaceError("not_found", `Outside connection ${input.connectionId} is not available to you.`);
      }
      const { connector, link } = match;
      const category = inferCategory(connector);
      if (category === "search" && typeof input.arguments.query === "string") {
        const res = await executeSearchOnConnector(context, connector, link, {
          ...input,
          connectionId: connector.id,
          query: input.arguments.query,
          ...(typeof input.arguments.limit === "number" ? { limit: input.arguments.limit } : {}),
        });
        return { data: res.items, citation: res.citation };
      }
      if (category === "crm") {
        const res = await executeCrmOnConnector(context, connector, link, {
          ...input,
          connectionId: connector.id,
          ...(typeof input.arguments.email === "string" ? { email: input.arguments.email } : {}),
          ...(typeof input.arguments.domain === "string" ? { domain: input.arguments.domain } : {}),
          ...(typeof input.arguments.query === "string" ? { query: input.arguments.query } : {}),
        });
        return { data: res, citation: res.citation! };
      }
      if (category === "code") {
        const res = await executeCodeOnConnector(context, connector, link, {
          ...input,
          connectionId: connector.id,
          ...(typeof input.arguments.query === "string" ? { query: input.arguments.query } : {}),
          ...(typeof input.arguments.path === "string" ? { path: input.arguments.path } : {}),
        });
        return { data: res, citation: res.citation! };
      }
      const readOp = input.operation
        ? connector.operations.find((op) => op.name === input.operation && op.reads && op.state === "allowed")
        : connector.operations.find((op) => op.reads && op.state === "allowed");
      if (!readOp) {
        throw new WorkspaceError("forbidden", `${connector.name} has no allowed read-only operation${input.operation ? ` named ${input.operation}` : ""}.`);
      }
      if (connector.kind === "mcp") {
        const res = await deps.callMcpRead(context, {
          connector: connector.id,
          operation: readOp.name,
          arguments: input.arguments,
          ...(link ? { connection: link.id } : {}),
        }, input);
        const citation = buildCitation(connector, readOp.name, res.sentArguments, res.data);
        return { data: res.data, citation, ...(res.records ? { records: res.records } : {}) };
      }
      const sentArguments = await enforceOutboundDlp({
        workspace: context.workspace,
        connectionName: connector.name,
        args: input.arguments,
        policyMode: defaultOutboundMode(connector),
        dlp: input,
        fileLabels,
      });
      await deps.checkSending(connector, context, ["workspace"], sentArguments);
      await deps.checkAndRecordUsage(connector, context);
      const data = await httpJsonRequest(context, connector, link, connector.address, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(sentArguments),
      });
      const citation = buildCitation(connector, readOp.name, sentArguments, data);
      await recordOutsideAudit(context, connector, link, readOp.name, sentArguments, "done", citation.injectionFlagged);
      return { data, citation };
    },
  } satisfies OutsideConnectionsService & { probe(context: ExecutionContext, connector: Connector, link?: ConnectorLink): Promise<void> };
}
