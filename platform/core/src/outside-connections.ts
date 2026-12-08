export {
  externalRecordLocator,
  externalRecordSchema,
  type ExternalRecordReference,
} from "./resource.ts";

/*
 * Unified outside connections and Copilot workspace contracts (V.1–V.6; decisions 0055, 0073, 0080).
 *
 * One connection system (X6 HTTP connections + X8 MCP/HTTP/Code connectors) serves Flows, Copilot, Gems,
 * Research, Daily Briefings, Mail AI, and the Workspace Agent under identical audience, residency (G9),
 * outbound DLP (V.4), Part N.5 outside-content containment (V.5), and monthly cap (V.6) rules.
 *
 * Pure types, constants and validation helpers only — no server or client framework imports.
 */

export const outsideConnectionCategories = ["general", "search", "crm", "code"] as const;
export type OutsideConnectionCategory = (typeof outsideConnectionCategories)[number];

export const outboundWorkspaceContentModes = ["none", "titles", "excerpts"] as const;
export type OutboundWorkspaceContentMode = (typeof outboundWorkspaceContentModes)[number];

export const copilotScopes = ["personal", "organization"] as const;
export type CopilotScope = (typeof copilotScopes)[number];

export const crmConnectorProtocols = ["rest", "webhook", "mcp"] as const;
export type CrmConnectorProtocol = (typeof crmConnectorProtocols)[number];

export const codeConnectorSources = ["github", "upload"] as const;
export type CodeConnectorSource = (typeof codeConnectorSources)[number];

export const MAX_CONNECTOR_NAME = 120;
export const MAX_CONNECTOR_DESCRIPTION = 500;
export const MAX_CODE_FILES = 200;
export const MAX_CODE_FILE_BYTES = 256 * 1024;
export const MAX_CODE_TOTAL_BYTES = 5 * 1024 * 1024;
export const MAX_CODE_PATH = 240;

export const MAX_GEM_NAME = 120;
export const MAX_GEM_DESCRIPTION = 500;
export const MAX_GEM_INSTRUCTIONS = 8_000;
export const MAX_GEM_SOURCES = 20;

export const MAX_RESEARCH_QUERY = 2_000;
export const MAX_IMAGE_PROMPT_CHARS = 2_000;

export interface CrmConnectorConfig {
  protocol: CrmConnectorProtocol;
  /** Base HTTPS endpoint (or loopback HTTP in test mode). Never stores credentials in the URL. */
  baseUrl: string;
  /** Optional human-readable CRM vendor name (e.g. "HubSpot", "Salesforce", "Pipedrive", "Acme CRM"). */
  vendorLabel?: string;
  /** Relative path appended to `baseUrl` for context lookups (default `/context/lookup`). */
  lookupPath?: string;
  /** Optional header carrying the sealed credential (default `Authorization` with Bearer prefix). */
  authHeader?: string;
}

export interface CodeConnectorConfig {
  sourceType: CodeConnectorSource;
  /** For `github`: REST API base URL (default `https://api.github.com`). */
  baseUrl?: string;
  /** For `github`: `owner/repo` identifier. */
  repository?: string;
  /** For `github`: optional default branch (default `main`). */
  branch?: string;
  /** For `upload`: number of stored files in the uploaded code folder. */
  fileCount?: number;
  /** For `upload`: total UTF-8 byte size across uploaded code files. */
  totalBytes?: number;
}

export interface CrmContactRecord {
  id: string;
  name: string;
  email?: string;
  title?: string;
  accountId?: string;
  accountName?: string;
  phone?: string;
  url?: string;
}

export interface CrmAccountRecord {
  id: string;
  name: string;
  domain?: string;
  industry?: string;
  stage?: string;
  owner?: string;
  url?: string;
}

export interface CrmOpportunityRecord {
  id: string;
  name: string;
  accountName?: string;
  stage: string;
  amount?: number;
  currency?: string;
  closeDate?: string;
  url?: string;
}

export interface CrmActivityRecord {
  id: string;
  kind: string;
  summary: string;
  at?: string;
  actor?: string;
}

export interface CrmContextResult {
  connectorId: string;
  connectorName: string;
  vendorLabel?: string;
  contacts: CrmContactRecord[];
  accounts: CrmAccountRecord[];
  opportunities: CrmOpportunityRecord[];
  activities: CrmActivityRecord[];
  fetchedAt: number;
  citation?: OutsideConnectionCitation;
}

export interface CodeFileMatch {
  path: string;
  excerpt: string;
  line?: number;
  size: number;
  url?: string;
}

export interface CodeContextResult {
  connectorId: string;
  connectorName: string;
  sourceType: CodeConnectorSource;
  repository?: string;
  branch?: string;
  files: CodeFileMatch[];
  totalFiles: number;
  fetchedAt: number;
  citation?: OutsideConnectionCitation;
}

/**
 * Verifiable citation and Part N.5 external provenance returned for every outside connection read (V.2, V.4, V.5).
 * Always names the connection, the operation, and the exact sanitized arguments sent outside the workspace.
 */
export interface OutsideConnectionCitation {
  connectionId: string;
  connectionName: string;
  operation: string;
  /** Exact sanitized arguments dispatched outside the workspace (V.4 transparency). */
  sentArguments: Record<string, unknown>;
  /** Part N.5 external provenance marker: content came from outside the organization. */
  outsideOrg: true;
  triggerKind: "content";
  /** True when Part N.5 prompt-injection scanning flagged instructions in the returned content. */
  injectionFlagged?: boolean;
  matchedInjectionRules?: string[];
  /** Part N.5 containment: flagged external content requires detailed review and can never auto-confirm or trigger writes/P0. */
  requiresDetailReview?: boolean;
}

export interface OutsideSearchItem {
  title: string;
  url?: string;
  snippet: string;
  publishedAt?: string;
  injectionFlagged?: boolean;
  matchedInjectionRules?: string[];
}

export interface OutsideSearchResult {
  citation: OutsideConnectionCitation;
  items: OutsideSearchItem[];
  raw?: unknown;
}

export interface OutsideConnectionSummary {
  id: string;
  name: string;
  description?: string;
  kind: "mcp" | "http" | "code" | "agent";
  category: OutsideConnectionCategory;
  presetId?: string;
  outboundWorkspaceContent: OutboundWorkspaceContentMode;
  monthlyCallLimit?: number;
  dataRegion?: string;
  enabled: boolean;
  readOperations: string[];
}

/** Data-driven, removable preset definition for verified direct search & reading APIs (V.3). */
export interface SearchPresetDefinition {
  id: string;
  name: string;
  provider: string;
  protocol: "mcp" | "http";
  address: string;
  restAddress?: string;
  method?: "GET" | "POST";
  authKind: "key" | "oauth";
  authHeader?: string;
  /** Data residency regions where the provider stores/processes queries (integrated with G9 region checks). */
  dataRegions: string[];
  regionNote: string;
  docsUrl: string;
  defaultOutboundWorkspaceContent: OutboundWorkspaceContentMode;
  operations: { name: string; description: string; reads: boolean }[];
  description: string;
}

/** Live G9 residency evaluation attached to a preset in Admin › Connections (V.3). */
export interface SearchPresetView extends SearchPresetDefinition {
  residency: {
    allowed: boolean;
    organizationRegion?: string;
    warning?: string;
    blockedByPolicy?: boolean;
  };
}

/** Monthly connection usage row aggregated by connection, department, and month (V.6, S.1 privacy-compliant). */
export interface ConnectionUsageSummary {
  connectionId: string;
  connectionName: string;
  month: string;
  totalCalls?: number;
  totalSuppressed?: boolean;
  monthlyCallLimit?: number;
  departments: {
    departmentId: string;
    departmentName: string;
    callCount?: number;
    suppressed?: boolean;
  }[];
}

/** A reusable specialist assistant (Gem) with custom instructions, Drive sources, and X6/X8 connection bindings. */
export interface CopilotGemView {
  id: string;
  workspace: string;
  scope: CopilotScope;
  ownerId: string;
  ownerName: string;
  name: string;
  description: string;
  instructions: string;
  sourceFiles: string[];
  connectorIds: string[];
  apps: string[];
  createdAt: number;
  updatedAt: number;
  version: number;
}

export interface ResearchCitation {
  id: string;
  source: string;
  title: string;
  excerpt: string;
  url?: string;
  ref?: { workspace: string; type: string; id: string };
  /** Outside connection provenance & sent arguments (V.2, V.4, V.5). */
  connectionId?: string;
  connectionName?: string;
  operation?: string;
  sentArguments?: Record<string, unknown>;
  outsideOrg?: boolean;
  injectionFlagged?: boolean;
  matchedInjectionRules?: string[];
  requiresDetailReview?: boolean;
}

export interface ResearchSection {
  heading: string;
  body: string;
  citationIds: string[];
}

export interface ResearchReportView {
  id: string;
  workspace: string;
  userId: string;
  query: string;
  title: string;
  summary: string;
  sections: ResearchSection[];
  citations: ResearchCitation[];
  sourcesUsed: string[];
  exportedFileId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface DailyBriefingHighlight {
  app: string;
  title: string;
  detail: string;
  ref?: { workspace: string; type: string; id: string };
  connectionName?: string;
  operation?: string;
  sentArguments?: Record<string, unknown>;
  outsideOrg?: boolean;
  injectionFlagged?: boolean;
}

export interface DailyBriefingView {
  id: string;
  workspace: string;
  userId: string;
  day: string;
  summary: string;
  script: string;
  highlights: DailyBriefingHighlight[];
  appsIncluded: string[];
  spoken: boolean;
  audio?: string;
  audioMediaType?: string;
  speechUnavailableReason?: string;
  createdAt: number;
}

export interface WorkspaceAppConnectionStatus {
  id: string;
  name: string;
  connected: boolean;
  capabilitiesCount: number;
}

export interface WorkspaceAppsStatusView {
  workspace: string;
  apps: WorkspaceAppConnectionStatus[];
  connectors: { crm: number; code: number; search?: number; total?: number };
  privateAi: {
    chatState: string;
    chatReason?: string;
    privateDataKinds: string[];
    privateConnections: number;
    allowedModelsRestricted: boolean;
    orgIsolationEnforced: boolean;
  };
}

export const isOutsideConnectionCategory = (value: unknown): value is OutsideConnectionCategory =>
  typeof value === "string" && (outsideConnectionCategories as readonly string[]).includes(value);

export const isOutboundWorkspaceContentMode = (value: unknown): value is OutboundWorkspaceContentMode =>
  typeof value === "string" && (outboundWorkspaceContentModes as readonly string[]).includes(value);

export const isCopilotScope = (value: unknown): value is CopilotScope =>
  typeof value === "string" && (copilotScopes as readonly string[]).includes(value);

export const isCrmConnectorProtocol = (value: unknown): value is CrmConnectorProtocol =>
  typeof value === "string" && (crmConnectorProtocols as readonly string[]).includes(value);

export const isCodeConnectorSource = (value: unknown): value is CodeConnectorSource =>
  typeof value === "string" && (codeConnectorSources as readonly string[]).includes(value);

/**
 * Normalizes and validates a relative path inside an uploaded code folder.
 * Normalizes backslashes to forward slashes while refusing absolute paths, NUL bytes, control characters, and `..` traversal segments.
 */
export function normalizeCodePath(raw: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().replaceAll("\\", "/");
  if (!trimmed || trimmed.length > MAX_CODE_PATH) return undefined;
  if (trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed)) return undefined;
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) return undefined;
  const parts = trimmed.split("/").filter((part) => part !== "" && part !== ".");
  if (!parts.length) return undefined;
  if (parts.some((part) => part === "..")) return undefined;
  return parts.join("/");
}

/** Validates a GitHub `owner/repo` string, rejecting dot and path-traversal segments. */
export function isValidGithubRepository(value: string): boolean {
  const trimmed = value.trim();
  const parts = trimmed.split("/");
  if (parts.length !== 2) return false;
  const [owner, repo] = parts;
  const segment = /^[A-Za-z0-9_.-]{1,100}$/;
  if (!segment.test(owner) || !segment.test(repo)) return false;
  if (owner === "." || owner === ".." || repo === "." || repo === "..") return false;
  if (owner.includes("..") || repo.includes("..")) return false;
  return true;
}
