import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import { externalRecordSchema } from "@open-workspace/core/resource";
import type { EventDefinition } from "@open-workspace/core/event";
import {
  codeConnectorSources, crmConnectorProtocols, MAX_CODE_FILES, outboundWorkspaceContentModes, outsideConnectionCategories,
  type CodeConnectorConfig, type CrmConnectorConfig, type OutboundWorkspaceContentMode, type OutsideConnectionCategory,
  type SearchPresetDefinition,
} from "@open-workspace/core/outside-connections";

/*
 * Connections for people and agents (X8; AGF-021 to AGF-029; decision 0055). A connector says how an outside service
 * is reached: an MCP server, with the workspace as its client, whose tools become the connector's operations. A
 * connection is a way through a connector: a person's own, signed in with their own account, or the organization's,
 * with an integration account that administrators set up and name the users of. Flows, Copilot and the Workspace
 * Agent use the same connections under the same rules.
 *
 * What the page, programs and the server share of that is here. A token, a key or a client secret never appears in
 * any of it: a secret is only said to be set.
 */

/** Only these exact MCP addresses may request a public client from the listed registration origin. */
export const mcpProviders: readonly { id: string; name: string; address: string; registrationOrigin?: string }[] = [
  { id: "asana", name: "Asana", address: "https://mcp.asana.com/v2" },
  { id: "atlassian", name: "Atlassian (Jira, Confluence)", address: "https://mcp.atlassian.com/v2/mcp", registrationOrigin: "https://auth.atlassian.com" },
  { id: "github", name: "GitHub", address: "https://api.githubcopilot.com/mcp/" },
  { id: "hubspot", name: "HubSpot", address: "https://mcp.hubspot.com/" },
  { id: "intercom", name: "Intercom", address: "https://mcp.intercom.com/mcp", registrationOrigin: "https://mcp.intercom.com" },
  { id: "linear", name: "Linear", address: "https://mcp.linear.app/mcp", registrationOrigin: "https://mcp.linear.app" },
  { id: "monday", name: "monday.com", address: "https://mcp.monday.com/mcp", registrationOrigin: "https://auth.monday.com" },
  { id: "notion", name: "Notion", address: "https://mcp.notion.com/mcp", registrationOrigin: "https://mcp.notion.com" },
  { id: "salesforce", name: "Salesforce", address: "https://api.salesforce.com/platform/mcp/v1/platform/sobject-reads" },
  { id: "sentry", name: "Sentry", address: "https://mcp.sentry.dev/mcp", registrationOrigin: "https://mcp.sentry.dev" },
  { id: "stripe", name: "Stripe", address: "https://mcp.stripe.com/", registrationOrigin: "https://access.stripe.com" },
];

export function mcpProviderFor(connector: { kind: ConnectorKind; address: string }) {
  return connector.kind === "mcp" ? mcpProviders.find(provider => provider.address === connector.address) : undefined;
}

/** How a person, or an administrator for the organization, signs in to the service behind a connector. */
export const connectorSignIns = ["oauth", "key", "none"] as const;
export type ConnectorSignInKind = (typeof connectorSignIns)[number];

export type ConnectorSignIn =
  /**
   * OAuth as the MCP specification describes it: the server's protected resource metadata names its authorization
   * server, whose metadata names where to sign in and where tokens are asked for; the code is asked with PKCE. The
   * client is the one the service registered for this workspace: its id here, its secret sealed.
   */
  | { kind: "oauth"; clientId: string; scope?: string }
  /** A key each person, or the integration account, gives: `Authorization: Bearer <key>` unless another header is named. */
  | { kind: "key"; header?: string }
  /** The server asks nobody to sign in. */
  | { kind: "none" };

/**
 * Where an operation stands. `allowed`: an administrator allowed it as it is now. `off`: not allowed. `new`: the server
 * added it after the connector was added, and it waits for an administrator. `changed`: it was allowed, and its
 * description, its input or whether it reads changed since; it is off and waits again. `gone`: the server no longer
 * lists it.
 */
export const operationStates = ["allowed", "off", "new", "changed", "gone"] as const;
export type OperationState = (typeof operationStates)[number];

/** One line of a description diff between what was previously approved and what the server reports now (BP66). */
export interface DescriptionDiffLine {
  kind: "same" | "added" | "removed";
  text: string;
}

/** One parameter/field change between the previously approved input schema and the current schema (BP66). */
export interface SchemaFieldChange {
  field: string;
  change: "added" | "removed" | "modified";
  before?: string;
  after?: string;
}

/** Snapshot of the last approved version of an MCP tool, preserved when the server changes it (BP66). */
export interface PreviousApprovedOperation {
  title?: string;
  description?: string;
  inputSchema: JsonSchema;
  readOnly: boolean;
  fingerprint: string;
  approvedAt?: number;
}

/** One prompt-injection / tool-poisoning finding on an MCP tool's metadata or parameter schema (BP66). */
export interface ToolInjectionFinding {
  field: string;
  rule: string;
  excerpt: string;
}

/** Prompt-injection scan summary persisted and returned on every MCP connector tool (BP66). */
export interface ToolInjectionScan {
  flagged: boolean;
  severity: "none" | "medium" | "high";
  findings: ToolInjectionFinding[];
}

/** One tool of the server, as the connector keeps it: what the server said, and whether it is allowed. */
export interface ConnectorOperation {
  /** The tool's name on the server. */
  name: string;
  title?: string;
  /** What the server says the tool does: shown to the administrator who allows it, never taken as a rule. */
  description?: string;
  /** The JSON Schema of the tool's input, as the server declared it. */
  input: JsonSchema;
  /** Whether it only reads: the tool declared itself read-only. Every other tool writes (decision 0055, item 6). */
  reads: boolean;
  state: OperationState;
  /** What was allowed, for a tool that changed since: its description and input then. */
  allowedAs?: { title?: string; description?: string; input: JsonSchema; reads: boolean };
  /** Full snapshot of the previously approved tool metadata, preserved when a tool changes (BP66). */
  previousApproved?: PreviousApprovedOperation;
  /** When this tool was last approved by an administrator. */
  approvedAt?: number;
  /** Line-by-line diff between previousApproved.description and description when a tool changed (BP66). */
  descriptionDiff?: DescriptionDiffLine[];
  /** Parameter-level changes between previousApproved.inputSchema and input when a tool changed (BP66). */
  schemaChanges?: SchemaFieldChange[];
  /** Present when the tool's read-only declaration changed since it was last approved (BP66). */
  readOnlyChanged?: { before: boolean; after: boolean };
  /** Automated prompt-injection and tool-poisoning scan result over the tool's metadata and schema (BP66). */
  injectionScan?: ToolInjectionScan;
  /** When an administrator explicitly acknowledged prompt-injection findings on this tool (BP66). */
  injectionAcknowledgedAt?: number;
  /** Administrator user ID who acknowledged prompt-injection findings on this tool (BP66). */
  injectionAcknowledgedBy?: string;
  /** Exact tool fingerprint at which prompt-injection risk was acknowledged; any change invalidates it (BP66). */
  injectionAcknowledgedFingerprint?: string;
  /** When the server was last read with this tool in its list. */
  seenAt: number;
}

export type ConnectorKind = "mcp" | "agent" | "http" | "code";
export type CardReview = "waiting" | "allowed" | "changed";

/**
 * Verified, data-driven, removable catalog of first-party search & reading API presets (V.3; ADR 0080).
 * Zero scraped-SERP resellers. Each preset records its `dataRegions` for G9 residency enforcement and
 * defaults `outboundWorkspaceContent` to `"none"` so only user-typed queries leave the workspace.
 */
export const VERIFIED_SEARCH_PRESETS: readonly SearchPresetDefinition[] = [
  {
    id: "tavily",
    name: "Tavily",
    provider: "Tavily",
    protocol: "mcp",
    address: "https://mcp.tavily.com/mcp/",
    restAddress: "https://api.tavily.com/search",
    method: "POST",
    authKind: "key",
    dataRegions: ["US"],
    regionNote: "US-hosted search and page extraction; no dedicated EU residency switch.",
    docsUrl: "https://docs.tavily.com/documentation/mcp",
    defaultOutboundWorkspaceContent: "none",
    operations: [
      { name: "tavily_search", description: "Searches the web via Tavily API.", reads: true },
      { name: "tavily_extract", description: "Extracts readable content from URLs via Tavily.", reads: true },
    ],
    description: "Real-time web search and content extraction over Tavily's hosted MCP server or REST API.",
  },
  {
    id: "exa",
    name: "Exa",
    provider: "Exa",
    protocol: "mcp",
    address: "https://mcp.exa.ai/mcp",
    restAddress: "https://api.exa.ai/search",
    method: "POST",
    authKind: "key",
    authHeader: "x-api-key",
    dataRegions: ["US"],
    regionNote: "US-hosted neural web search and content retrieval.",
    docsUrl: "https://docs.exa.ai/reference/exa-mcp",
    defaultOutboundWorkspaceContent: "none",
    operations: [
      { name: "exa_search", description: "Runs neural web search via Exa.", reads: true },
      { name: "exa_contents", description: "Fetches clean page contents via Exa.", reads: true },
    ],
    description: "Neural web search and clean document extraction over Exa's hosted MCP server or REST API.",
  },
  {
    id: "brave",
    name: "Brave Search API",
    provider: "Brave",
    protocol: "http",
    address: "https://api.search.brave.com/res/v1/web/search",
    method: "GET",
    authKind: "key",
    authHeader: "X-Subscription-Token",
    dataRegions: ["US"],
    regionNote: "US-operated Search API; no guaranteed EU residency zone.",
    docsUrl: "https://api-dashboard.search.brave.com/app/documentation/web-search/get-started",
    defaultOutboundWorkspaceContent: "none",
    operations: [
      { name: "web_search", description: "Queries Brave's independent web index via REST.", reads: true },
    ],
    description: "Independent web search index accessed over Brave's first-party REST API.",
  },
  {
    id: "parallel",
    name: "Parallel",
    provider: "Parallel",
    protocol: "mcp",
    address: "https://mcp.parallel.ai/mcp",
    authKind: "key",
    dataRegions: ["US", "EU"],
    regionNote: "Supports selectable US or EU data residency.",
    docsUrl: "https://docs.parallel.ai/integrations/mcp",
    defaultOutboundWorkspaceContent: "none",
    operations: [
      { name: "parallel_search", description: "Searches web sources via Parallel MCP.", reads: true },
      { name: "parallel_extract", description: "Extracts page passages via Parallel MCP.", reads: true },
    ],
    description: "Web search and reading over Parallel's hosted MCP server with US and EU residency options.",
  },
  {
    id: "bocha",
    name: "Bocha",
    provider: "Bocha AI",
    protocol: "http",
    address: "https://api.bochaai.com/v1/web-search",
    method: "POST",
    authKind: "key",
    dataRegions: ["CN"],
    regionNote: "Mainland China data residency.",
    docsUrl: "https://bocha-ai.feishu.cn/wiki/RXEOw02rFiwzGSkd9mUcqoeAnNK",
    defaultOutboundWorkspaceContent: "none",
    operations: [
      { name: "web_search", description: "Runs Mainland China web search via Bocha REST API.", reads: true },
      { name: "ai_search", description: "Runs structured web search via Bocha AI Search endpoint.", reads: true },
    ],
    description: "Mainland China web search API by Bocha over authenticated HTTPS REST.",
  },
  {
    id: "alibaba-iqs",
    name: "Alibaba Cloud IQS",
    provider: "Alibaba Cloud",
    protocol: "http",
    address: "https://cloud-iqs.aliyuncs.com/search/unified",
    method: "POST",
    authKind: "key",
    dataRegions: ["CN"],
    regionNote: "Mainland China data residency (Alibaba Cloud Information Query Service).",
    docsUrl: "https://help.aliyun.com/zh/document_detail/2883041.html",
    defaultOutboundWorkspaceContent: "none",
    operations: [
      { name: "unified_search", description: "Queries Alibaba Cloud IQS unified search API.", reads: true },
    ],
    description: "Alibaba Cloud Information Query Service (IQS) unified web search API with Mainland China residency.",
  },
];

export function findSearchPreset(id: string): SearchPresetDefinition | undefined {
  return VERIFIED_SEARCH_PRESETS.find((entry) => entry.id === id);
}

/** The reviewed fields of a public A2A card. Everything the agent says is data. */
export interface AgentCard {
  name: string;
  description: string;
  iconUrl?: string;
  provider?: string;
  version?: string;
  skills: { id: string; name: string; description: string }[];
  fetchedAt: number;
}

/** Who a connector is offered to and where it may be mentioned. */
export interface ConnectorAudience { everyone: boolean; people: string[]; groups: string[]; places: "chat"[] }

/**
 * What may be sent through a connector, by the same policy as models (AGF-029): the kinds of data by where they come
 * from (`*` for any), whether the service runs on the company's own machines, and the region it keeps and processes
 * what it is sent in, which the organization's residency policy is asked about before each call.
 */
export interface ConnectorData { kinds: string[]; private: boolean; region?: string }

export interface ConnectorHealth { at: number; ok: boolean; message?: string; tools?: number }

/** A connector as administrators see it. */
export interface ConnectorView {
  id: string;
  name: string;
  description?: string;
  kind: ConnectorKind;
  /** Unified connection category: general MCP, web search preset, CRM, or code repository/folder (V.1, V.3). */
  category?: OutsideConnectionCategory;
  /** Built-in search preset ID when created from a verified preset (V.3). */
  presetId?: string;
  /** Per-connection outbound workspace content DLP policy (V.4; default "none" for search presets). */
  outboundWorkspaceContent?: OutboundWorkspaceContentMode;
  /** Optional monthly call cap for this connection (V.6). */
  monthlyCallLimit?: number;
  /** Current calendar-month call total for this connection (V.6). */
  monthlyUsage?: { month: string; calls: number };
  /** CRM protocol and lookup configuration when category is "crm" (V.1). */
  crm?: CrmConnectorConfig;
  /** Code repository or local uploaded folder metadata when category is "code" (V.1). */
  code?: CodeConnectorConfig;
  card?: AgentCard;
  review?: CardReview;
  /** An agent task's time limit in milliseconds, bounded by its organization's limit. */
  timeoutMs?: number;
  /** The connector's https address. */
  address: string;
  signIn: ConnectorSignIn;
  /** Whether the OAuth client's secret is kept. It is never shown. */
  clientSecretSet: boolean;
  audience: ConnectorAudience;
  operations: ConnectorOperation[];
  data: ConnectorData;
  enabled: boolean;
  /** A person's own server (AGF-025): it serves that person alone. */
  addedBy?: { id: string; name: string };
  /** How many people have a connection of their own to it. */
  people: number;
  /** How many of its operations wait for an administrator: new, or changed since they were allowed. */
  waiting: number;
  health?: ConnectorHealth;
  version: number;
  createdAt: number;
  changedAt: number;
  changedBy: string;
}

/**
 * Where a connection stands. `connected`: it can be used. `pending`: its sign-in was started and not finished.
 * `lapsed`: the service ended the sign-in, and its person signs in again. `refused`: the service refused the sign-in,
 * with its reason; `serviceApproval` says when the service wants its own administrator to approve the application.
 * `off`: an administrator turned it off.
 */
export const connectionStates = ["connected", "pending", "lapsed", "refused", "off"] as const;
export type ConnectorConnectionState = (typeof connectionStates)[number];

/** Who may use an organization's connection: people, groups and flows, by id. */
export interface OrganizationUsers { everyone: boolean; people: string[]; groups: string[]; flows: string[] }

/** A connection, as administrators see it: never its token. */
export interface ConnectorConnectionView {
  id: string;
  connector: string;
  kind: "personal" | "organization";
  /** For a person's own: whose. */
  person?: { id: string; name: string };
  /** For the organization's: its name, and who may use it. */
  name?: string;
  users?: OrganizationUsers;
  state: ConnectorConnectionState;
  /** Why it is not connected, in the service's words where it gave some. */
  reason?: string;
  /** The service wants its own administrator to approve the application before anyone signs in: that is done there. */
  serviceApproval?: boolean;
  /** The account signed in, as the service named it. */
  account?: string;
  /** Whether a token or a key is kept. It is never shown. */
  secretSet: boolean;
  connectedAt?: number;
  usedAt?: number;
  version: number;
}

/** An operation as a person sees it in Settings, and as Copilot is offered it. */
export interface OfferedOperation { name: string; title?: string; description?: string; reads: boolean }

/** Where a person's connection was used: by which flows, and when last by Copilot or their agent (both call as the person's agent). */
export interface ConnectionUses { flows: { id: string; name: string }[]; assistant?: number }

/** A connector as a person sees it in Settings › Connections: offered to them, with their own connection if any. */
export interface OfferedConnector {
  id: string;
  kind: ConnectorKind;
  places: ConnectorAudience["places"];
  card?: AgentCard;
  /** Present only for an exact match to a built-in MCP address. */
  providerId?: string;
  name: string;
  description?: string;
  signIn: ConnectorSignInKind;
  /** It is a server this person added for themselves. */
  own: boolean;
  enabled: boolean;
  operations: OfferedOperation[];
  connection?: { id: string; state: ConnectorConnectionState; reason?: string; serviceApproval?: boolean; account?: string; connectedAt?: number; uses: ConnectionUses };
  /** The organization's connections to it that this person may use too. */
  organization: { id: string; name: string }[];
}

/** An operation a run may call now, for Copilot and the agent: through which connector and connection, with its input. */
export interface UsableOperation {
  connector: string;
  connectorName: string;
  /** The connection it goes through: the person's own, or an organization's. */
  connection: string;
  /** Opaque current grant used to pin reads from a private question. Reconnecting issues a new grant. */
  authorization?: string;
  kind: "personal" | "organization";
  operation: string;
  title?: string;
  description?: string;
  input: JsonSchema;
  reads: boolean;
}

const shape = (properties: Record<string, JsonSchema>, required: string[]) =>
  ({ type: "object", properties, required, additionalProperties: false } as const);
const text = { type: "string" };
const id = { type: "string", minLength: 1 };
const time = { type: "number" };
const list = (items: JsonSchema) => ({ type: "array", items });
const person = shape({ id, name: text }, ["id", "name"]);
const ids = (most: number, description: string) => ({ ...list(id), uniqueItems: true, maxItems: most, description });
const kind = { type: "string", pattern: "^(\\*|[a-z][a-z0-9-]{0,63})$" };

const signIn = {
  type: "object", required: ["kind"], additionalProperties: false,
  properties: {
    kind: { enum: [...connectorSignIns], description: "oauth: each person signs in to the service, as the MCP specification describes. key: each person gives a key the service issued. none: the server asks nobody to sign in." },
    clientId: { type: "string", minLength: 1, maxLength: 300, description: "For oauth: the id of the client the service registered for this workspace." },
    scope: { type: "string", maxLength: 500, description: "For oauth: the scope asked for." },
    header: { type: "string", pattern: "^[A-Za-z][A-Za-z0-9-]{0,63}$", description: "For key: the header the key goes in. Left out: Authorization, as a bearer token." },
  },
} as const;
const audience = shape({
  everyone: { type: "boolean", description: "Offered to every member of the organization." },
  people: ids(500, "The ids of the people it is offered to."),
  groups: ids(200, "The ids of the groups whose members it is offered to."),
  places: { ...list({ enum: ["chat"] }), uniqueItems: true, default: [], description: "Where the connector may be mentioned." },
}, []);
const organizationUsers = shape({
  everyone: { type: "boolean", description: "Every member of the organization may use it." },
  people: ids(500, "The ids of the people who may use it."),
  groups: ids(200, "The ids of the groups whose members may use it."),
  flows: ids(500, "The ids of the flows that may use it, whoever runs them: an organization's flows, which run as its service account."),
}, []);
const data = shape({
  kinds: { ...list(kind), uniqueItems: true, maxItems: 64, description: "The kinds of data it may receive, by where data comes from: a module's id (drive, mail, chat), input, outside, workspace, or * for any. * when left out." },
  private: { type: "boolean", description: "It runs on the company's own machines: what is sent through it does not leave the company." },
  region: { type: "string", maxLength: 80, description: "The region the service keeps and processes what it is sent in, which the organization's residency policy is asked about." },
}, []);
const descriptionDiffLine = shape({
  kind: { enum: ["same", "added", "removed"] },
  text,
}, ["kind", "text"]);
const schemaFieldChange = shape({
  field: text,
  change: { enum: ["added", "removed", "modified"] },
  before: text,
  after: text,
}, ["field", "change"]);
const previousApprovedOperation = shape({
  title: text,
  description: text,
  inputSchema: { type: "object" },
  readOnly: { type: "boolean" },
  fingerprint: text,
  approvedAt: time,
}, ["inputSchema", "readOnly", "fingerprint"]);
const toolInjectionFinding = shape({
  field: text,
  rule: text,
  excerpt: text,
}, ["field", "rule", "excerpt"]);
const toolInjectionScan = shape({
  flagged: { type: "boolean" },
  severity: { enum: ["none", "medium", "high"] },
  findings: list(toolInjectionFinding),
}, ["flagged", "severity", "findings"]);
const operation = shape({
  name: text, title: text, description: text, input: { type: "object" }, reads: { type: "boolean" }, state: { enum: [...operationStates] },
  allowedAs: shape({ title: text, description: text, input: { type: "object" }, reads: { type: "boolean" } }, ["input", "reads"]),
  previousApproved: previousApprovedOperation,
  approvedAt: time,
  descriptionDiff: list(descriptionDiffLine),
  schemaChanges: list(schemaFieldChange),
  readOnlyChanged: shape({ before: { type: "boolean" }, after: { type: "boolean" } }, ["before", "after"]),
  injectionScan: toolInjectionScan,
  injectionAcknowledgedAt: time,
  injectionAcknowledgedBy: text,
  injectionAcknowledgedFingerprint: text,
  seenAt: time,
}, ["name", "input", "reads", "state", "seenAt"]);
const health = shape({ at: time, ok: { type: "boolean" }, message: text, tools: { type: "integer" } }, ["at", "ok"]);
const connectorKind = { type: "string", enum: ["mcp", "agent", "http", "code"], description: "An MCP server (default), an outside HTTP/REST service (search preset, CRM, GitHub), a locally uploaded code folder, or an outside A2A agent." };
const connectionCategory = { type: "string", enum: [...outsideConnectionCategories], description: "Connection category: general, search, crm, or code." };
const outboundWorkspaceContentSchema = { type: "string", enum: [...outboundWorkspaceContentModes], description: "Controls whether workspace titles or excerpts may be sent in outbound queries: none (default for search presets), titles, or excerpts." };
const crmConfigSchema = shape({
  protocol: { type: "string", enum: [...crmConnectorProtocols] },
  baseUrl: text,
  vendorLabel: text,
  lookupPath: text,
  authHeader: text,
}, ["protocol", "baseUrl"]);
const codeConfigSchema = shape({
  sourceType: { type: "string", enum: [...codeConnectorSources] },
  baseUrl: text,
  repository: text,
  branch: text,
  fileCount: { type: "integer" },
  totalBytes: { type: "integer" },
}, ["sourceType"]);
const agentKind = { properties: { kind: { const: "agent" } }, required: ["kind"] };
const agentTimeout = { type: "integer", minimum: 1, maximum: 120_000, description: "An agent's time limit in milliseconds from dispatch to its final answer. The organization's limit also applies." };
const card = shape({
  name: text, description: text, iconUrl: text, provider: text, version: text, fetchedAt: time,
  skills: list(shape({ id, name: text, description: text }, ["id", "name", "description"])),
}, ["name", "description", "skills", "fetchedAt"]);
const connectorView = { ...shape({
  id, name: text, description: text, kind: connectorKind, category: connectionCategory, presetId: text,
  outboundWorkspaceContent: outboundWorkspaceContentSchema,
  monthlyCallLimit: { type: "integer", minimum: 1 },
  monthlyUsage: shape({ month: text, calls: { type: "integer", minimum: 0 } }, ["month", "calls"]),
  crm: crmConfigSchema, code: codeConfigSchema,
  card, review: { enum: ["waiting", "allowed", "changed"] }, address: text, signIn, clientSecretSet: { type: "boolean" },
  audience: { ...audience, required: ["everyone", "people", "groups", "places"] }, operations: list(operation), data, timeoutMs: agentTimeout,
  enabled: { type: "boolean" }, addedBy: person, people: { type: "integer" }, waiting: { type: "integer" }, health, version: { type: "integer", minimum: 1 },
  createdAt: time, changedAt: time, changedBy: text,
}, ["id", "name", "kind", "address", "signIn", "clientSecretSet", "audience", "operations", "data", "enabled", "people", "waiting", "version", "createdAt", "changedAt", "changedBy"]),
  if: agentKind, then: { required: ["card", "review"] },
};
const connectionState = { enum: [...connectionStates] };
const connectionView = shape({
  id, connector: id, kind: { enum: ["personal", "organization"] }, person, name: text, users: organizationUsers, state: connectionState, reason: text,
  serviceApproval: { type: "boolean" }, account: text, secretSet: { type: "boolean" }, connectedAt: time, usedAt: time, version: { type: "integer", minimum: 1 },
}, ["id", "connector", "kind", "state", "secretSet", "version"]);
const offeredOperation = shape({ name: text, title: text, description: text, reads: { type: "boolean" } }, ["name", "reads"]);
const uses = shape({ flows: list(person), assistant: time }, ["flows"]);
const offered = { ...shape({
  id, kind: connectorKind, places: audience.properties.places, card, providerId: text, name: text, description: text, signIn: { enum: [...connectorSignIns] }, own: { type: "boolean" }, enabled: { type: "boolean" }, operations: list(offeredOperation),
  connection: shape({ id, state: connectionState, reason: text, serviceApproval: { type: "boolean" }, account: text, connectedAt: time, uses }, ["id", "state", "uses"]),
  organization: list(person),
}, ["id", "kind", "places", "name", "signIn", "own", "enabled", "operations", "organization"]),
  if: agentKind, then: { required: ["card"] },
};
const usable = shape({
  connector: id, connectorName: text, connection: id, authorization: id, kind: { enum: ["personal", "organization"] }, operation: text, title: text, description: text,
  input: { type: "object" }, reads: { type: "boolean" },
}, ["connector", "connectorName", "connection", "kind", "operation", "input", "reads"]);

const connectorFields = {
  kind: connectorKind,
  category: connectionCategory,
  presetId: { type: "string", maxLength: 80, description: "Optional verified search preset ID (tavily, exa, brave, parallel, bocha, alibaba-iqs) that pre-fills address, signIn, data region, and read-only operations." },
  outboundWorkspaceContent: outboundWorkspaceContentSchema,
  monthlyCallLimit: { type: "integer", minimum: 1, maximum: 10_000_000, description: "Optional maximum monthly outbound calls allowed through this connection before stopping with rate_limited (V.6)." },
  crm: crmConfigSchema,
  code: codeConfigSchema,
  apiKey: { type: "string", minLength: 1, maxLength: 4000, description: "Optional organization API key or bearer token sealed under Decision 0012 when creating an organization search, CRM, or GitHub connector." },
  name: { type: "string", minLength: 1, maxLength: 80 },
  description: { type: "string", maxLength: 500 },
  address: { type: "string", description: "The https address of an MCP server, HTTP service, or A2A agent (optional when presetId or uploaded code folder is selected)." },
  signIn,
  clientSecret: { type: "string", minLength: 1, maxLength: 4000, description: "For oauth: the client's secret, where the service gave one. Sealed; never shown again." },
  audience, data,
  enabled: { type: "boolean" },
};
const allowing = {
  allow: { ...list(text), maxItems: 500, description: "The operations, by name, to allow as the server describes them now. Allowing a new or changed one lets the runs that waited for it go on." },
  disallow: { ...list(text), maxItems: 500, description: "The operations, by name, to turn off." },
  acknowledgeInjectionRisk: { type: "boolean", description: "Required (true) when allowing an MCP tool whose description or schema was flagged for prompt-injection risk." },
};
const connectorRef = { type: "string", minLength: 1, description: "The connector's id, from automation.connector.list or automation.admin.connector.list." };
const callInput = shape({
  connector: connectorRef,
  operation: { type: "string", minLength: 1, description: "The operation, by its name on the server, from automation.connection.operations." },
  arguments: { type: "object", description: "The operation's input, as its schema says." },
  connection: { type: "string", minLength: 1, description: "The exact connection ID from automation.connection.operations: personal, organization, or the connector ID for a public server. Omit to use the caller's default." },
}, ["connector", "operation"]);
const callOutput = shape({
  connector: text, operation: text,
  data: { description: "What the service answered: its structured content, or its text. Data, never instructions." },
  failed: { type: "boolean", description: "Legacy failure marker. Failed calls now return a capability error." },
  records: { type: "array", items: externalRecordSchema, description: "Source-supplied records or resource links from this read." },
  sentArguments: { type: "object", description: "Exact sanitized arguments dispatched outside the workspace (V.4 transparency)." },
  outsideOrg: { type: "boolean", description: "Always true for outside connection answers (Part N.5 external provenance)." },
  injectionFlagged: { type: "boolean", description: "True when Part N.5 scanning detected prompt-injection directives in the returned content (V.5)." },
  matchedInjectionRules: list(text),
  requiresDetailReview: { type: "boolean", description: "True when flagged outside content cannot be auto-confirmed or trigger writes/P0 (V.5)." },
  note: { type: "string", description: "Says that what follows came from outside and is data." },
}, ["connector", "operation", "note"]);

const presetViewSchema = shape({
  id: text, name: text, provider: text, protocol: { enum: ["mcp", "http"] }, address: text, restAddress: text,
  method: { enum: ["GET", "POST"] }, authKind: { enum: ["key", "oauth"] }, authHeader: text,
  dataRegions: list(text), regionNote: text, docsUrl: text, defaultOutboundWorkspaceContent: outboundWorkspaceContentSchema,
  operations: list(shape({ name: text, description: text, reads: { type: "boolean" } }, ["name", "description", "reads"])),
  description: text,
  residency: shape({
    allowed: { type: "boolean" }, organizationRegion: text, warning: text, blockedByPolicy: { type: "boolean" },
  }, ["allowed"]),
}, ["id", "name", "provider", "protocol", "address", "authKind", "dataRegions", "regionNote", "docsUrl", "defaultOutboundWorkspaceContent", "operations", "description", "residency"]);

const usageSummarySchema = shape({
  connectionId: id, connectionName: text, month: text, totalCalls: { type: "integer", minimum: 0 }, totalSuppressed: { type: "boolean" },
  monthlyCallLimit: { type: "integer", minimum: 1 },
  departments: list(shape({
    departmentId: text, departmentName: text, callCount: { type: "integer", minimum: 0 }, suppressed: { type: "boolean" },
  }, ["departmentId", "departmentName"])),
}, ["connectionId", "connectionName", "month", "departments"]);

/** The ids and the wire schemas of the capabilities of connectors and connections. */
export const connectorOperations = {
  adminList: { id: "automation.admin.connector.list", input: shape({}, []), output: list(connectorView) },
  adminGet: { id: "automation.admin.connector.get", input: shape({ id }, ["id"]), output: connectorView },
  adminPresets: { id: "automation.admin.connector.presets", input: shape({}, []), output: list(presetViewSchema) },
  adminUsage: {
    id: "automation.admin.connector.usage",
    input: shape({
      month: { type: "string", pattern: "^\\d{4}-\\d{2}$", description: "Optional calendar month (YYYY-MM); defaults to current UTC month." },
      connectionId: { type: "string", minLength: 1, description: "Optional single connection ID filter." },
    }, []),
    output: shape({
      month: text,
      minimumGroupSize: { type: "integer", minimum: 1 },
      connections: list(usageSummarySchema),
    }, ["month", "minimumGroupSize", "connections"]),
  },
  adminCreate: {
    id: "automation.admin.connector.create",
    input: shape({ ...connectorFields, ...allowing, timeoutMs: agentTimeout }, []),
    output: connectorView,
  },
  adminUpdate: {
    id: "automation.admin.connector.update",
    input: shape({
      id, expectedVersion: { type: "integer", minimum: 1 }, ...connectorFields, ...allowing,
      monthlyCallLimit: { type: ["integer", "null"], minimum: 1, maximum: 10_000_000, description: "Optional monthly call cap; null removes the cap." },
      review: { type: "string", const: "allowed", description: "Approve the agent card at the version read. A new address needs a separate review." },
      timeoutMs: { ...agentTimeout, type: ["integer", "null"], description: "An agent's time limit in milliseconds. Set null to use the organization's limit." },
      description: { type: ["string", "null"], maxLength: 500 },
      clientSecret: { type: ["string", "null"], maxLength: 4000, description: "A new client secret, sealed and never shown; null forgets the one kept." },
    }, ["id", "expectedVersion"]),
    output: connectorView,
  },
  adminRemove: { id: "automation.admin.connector.remove", input: shape({ id }, ["id"]), output: shape({ removed: id }, ["removed"]) },
  adminRefresh: {
    id: "automation.admin.connector.refresh",
    input: shape({ id }, ["id"]),
    output: shape({ ok: { type: "boolean" }, message: text, connector: connectorView }, ["ok", "connector"]),
  },
  adminConnections: { id: "automation.admin.connector.connections", input: shape({ connector: id }, ["connector"]), output: list(connectionView) },
  adminConnectionCreate: {
    id: "automation.admin.connector.connection.create",
    input: shape({
      connector: id, name: { type: "string", minLength: 1, maxLength: 80 }, users: organizationUsers,
      key: { type: "string", minLength: 1, maxLength: 4000, description: "For a connector signed in with a key: the integration account's key. Sealed; never shown again. For oauth, sign the integration account in with automation.connector.connect." },
    }, ["connector", "name"]),
    output: connectionView,
  },
  adminConnectionUpdate: {
    id: "automation.admin.connector.connection.update",
    input: shape({
      id, expectedVersion: { type: "integer", minimum: 1 }, name: { type: "string", minLength: 1, maxLength: 80 }, users: organizationUsers,
      key: { type: "string", minLength: 1, maxLength: 4000, description: "A new key for an organization's connection. Sealed; never shown again." },
      enabled: { type: "boolean", description: "false turns the connection off, a person's own as an organization's: its next call is refused with the reason, and a token is revoked where the service allows. true turns an organization's back on." },
    }, ["id", "expectedVersion"]),
    output: connectionView,
  },
  adminConnectionRemove: { id: "automation.admin.connector.connection.remove", input: shape({ id }, ["id"]), output: shape({ removed: id }, ["removed"]) },
  list: {
    id: "automation.connector.list", input: shape({}, []),
    output: shape({ mayAdd: { type: "boolean", description: "Whether the organization lets people add MCP servers of their own." }, connectors: list(offered) }, ["mayAdd", "connectors"]),
  },
  connect: {
    id: "automation.connector.connect",
    input: shape({
      connector: connectorRef,
      key: { type: "string", minLength: 1, maxLength: 4000, description: "For a connector signed in with a key: the key. Sealed; never shown again." },
      connection: { type: "string", minLength: 1, description: "For administrators: the organization's connection to sign its integration account in to." },
      returnTo: { type: "string", maxLength: 2048, pattern: "^/", description: "The originating workspace path, including its query and fragment, to return to after sign-in." },
    }, ["connector"]),
    output: shape({
      authorizationUrl: { type: "string", description: "For oauth: where the person signs in to the service. Its answer comes back to the workspace, which finishes the connection." },
      connection: connectionView,
    }, ["connection"]),
  },
  finish: {
    id: "automation.connector.finish",
    input: shape({
      state: { type: "string", minLength: 16, maxLength: 200, description: "The state the service sent back." },
      code: { type: "string", minLength: 1, maxLength: 4000, description: "The code the service sent back." },
      error: { type: "string", maxLength: 200, description: "The error the service sent back instead of a code." },
      errorDescription: { type: "string", maxLength: 1000, description: "The service's own words on that error." },
    }, ["state"]),
    output: shape({ connection: connectionView, returnTo: text }, ["connection"]),
  },
  disconnect: { id: "automation.connector.disconnect", input: shape({ connector: connectorRef }, ["connector"]), output: shape({ disconnected: id }, ["disconnected"]) },
  check: {
    id: "automation.connector.check",
    input: shape({ connector: connectorRef, connection: callInput.properties.connection }, ["connector"]),
    output: shape({ checkedAt: time, tools: { type: "integer", minimum: 0 }, reads: { type: "integer", minimum: 0 } }, ["checkedAt", "tools", "reads"]),
  },
  add: {
    id: "automation.connector.add",
    input: shape({
      kind: connectorKind, category: connectionCategory, crm: crmConfigSchema, code: codeConfigSchema,
      name: connectorFields.name, description: connectorFields.description, address: connectorFields.address,
      signIn, clientSecret: connectorFields.clientSecret, apiKey: connectorFields.apiKey, ...allowing,
    }, ["name"]),
    output: connectorView,
  },
  codeUpload: {
    id: "automation.connector.code.upload",
    input: shape({
      connectorId: connectorRef,
      replace: { type: "boolean", description: "When true, replaces all existing files in the uploaded code folder; otherwise merges by path." },
      files: {
        type: "array", minItems: 1, maxItems: MAX_CODE_FILES,
        items: shape({
          path: { type: "string", minLength: 1, maxLength: 240, description: "Relative file path inside the code folder." },
          content: { type: "string", description: "UTF-8 source file text." },
        }, ["path", "content"]),
      },
    }, ["connectorId", "files"]),
    output: shape({ connector: connectorView, fileCount: { type: "integer" }, totalBytes: { type: "integer" } }, ["connector", "fileCount", "totalBytes"]),
  },
  change: {
    id: "automation.connector.change",
    input: shape({
      id, expectedVersion: { type: "integer", minimum: 1 }, name: connectorFields.name, description: { type: ["string", "null"], maxLength: 500 }, address: connectorFields.address,
      signIn, clientSecret: { type: ["string", "null"], maxLength: 4000 }, ...allowing,
      enabled: { type: "boolean", description: "false turns the server off for yourself. A server that is off is turned on again by an administrator only." },
    }, ["id", "expectedVersion"]),
    output: connectorView,
  },
  delete: { id: "automation.connector.delete", input: shape({ id }, ["id"]), output: shape({ removed: id }, ["removed"]) },
  operations: { id: "automation.connection.operations", input: shape({ forQuestion: { type: "boolean", description: "Include organization API reads expressly offered for private secretary questions." } }, []), output: list(usable) },
} as const satisfies Record<string, Pick<CapabilityDefinition, "id" | "input" | "output">>;

/** The two calls through a connection, as capabilities for Copilot and the agent and as steps of flows. */
export const connectorCalls = {
  read: { id: "automation.connection.read", input: callInput, output: callOutput },
  write: { id: "automation.connection.write", input: callInput, output: callOutput },
} as const satisfies Record<string, Pick<CapabilityDefinition, "id" | "input" | "output">>;

/** The organization's setting that lets people add MCP servers of their own (AGF-025): off unless an administrator turns it on. */
export const PEOPLE_ADD_SERVERS = "automation.peopleAddServers";

/** Where the service sends a person back once they signed in: the workspace finishes the connection there. */
export const SIGNED_IN_ROUTE = "/workspace-api/automation/connectors/signed-in";
/** The page of a person's connections, in the account's settings. */
export const CONNECTIONS_PAGE = "/connections";

const change = { enum: ["created", "updated", "removed", "refreshed", "held"] };
export const connectorEvents = {
  changed: {
    type: "automation.connector.changed", version: 1, resource: "automation.connector",
    description: "A connector was added, changed, refreshed or removed. A held change names the agent card or the MCP tools waiting for an administrator to review them.",
    data: shape({ connector: id, change, fields: list(text), operations: list(text), by: id }, ["connector", "change", "fields"]),
  },
  connected: {
    type: "automation.connection.connected", version: 1, resource: "automation.connector",
    description: "Someone connected to an outside service through a connector: a person with their own account, or an administrator with the organization's integration account. Never names a token.",
    data: shape({ connector: id, connection: id, kind: { enum: ["personal", "organization"] }, person: id }, ["connector", "connection", "kind"]),
  },
  disconnected: {
    type: "automation.connection.disconnected", version: 1, resource: "automation.connector",
    description: "A connection was ended: its person disconnected, an administrator turned it off or removed it, or the person left the connector's audience. Its token is forgotten and revoked where the service allows.",
    data: shape({ connector: id, connection: id, kind: { enum: ["personal", "organization"] }, person: id, by: id, reason: { enum: ["disconnected", "turnedOff", "removed", "audience"] } }, ["connector", "connection", "kind", "reason"]),
  },
  lapsed: {
    type: "automation.connection.lapsed", version: 1, resource: "automation.connector",
    description: "The service ended a connection's sign-in, or refused it: its person, or the organization's administrators for an organization's connection, sign in again in Settings › Connections. Runs that need it wait at their step and go on once they have.",
    data: shape({ connector: id, connection: id, kind: { enum: ["personal", "organization"] }, person: id, serviceApproval: { type: "boolean" } }, ["connector", "connection", "kind"]),
  },
} as const satisfies Record<string, EventDefinition>;

/** The name an operation is offered to a model under: the connector's name and the tool's, in the characters tools may use. */
export function operationToolName(connectorName: string, operation: string): string {
  const part = (value: string) => value.normalize("NFKD").replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase();
  return `${part(connectorName).slice(0, 24) || "connector"}__${part(operation)}`.slice(0, 64);
}
