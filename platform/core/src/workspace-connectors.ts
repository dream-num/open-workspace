/*
 * Workspace context connectors and BP29 Copilot contracts (COP-BP-001 to COP-BP-009; decision 0055, decision 0073).
 *
 * CRM and code repositories are workspace-level context capabilities, never tied to one app or one vendor:
 * - `crm` connectors query any CRM over generic REST, webhook, or MCP conventions (never Salesforce-only).
 * - `code` connectors inspect either a GitHub repository (via REST API or stand-in) or a locally uploaded code folder
 *   stored inside the workspace with zero external network dependency.
 *
 * Pure types, constants and validation helpers only — no server or client framework imports.
 */

export const workspaceConnectorKinds = ["crm", "code"] as const;
export type WorkspaceConnectorKind = (typeof workspaceConnectorKinds)[number];

export const workspaceConnectorScopes = ["personal", "organization"] as const;
export type WorkspaceConnectorScope = (typeof workspaceConnectorScopes)[number];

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

/** Public view of a workspace context connector. Never includes raw secrets or tokens. */
export interface WorkspaceConnectorView {
  id: string;
  workspace: string;
  kind: WorkspaceConnectorKind;
  scope: WorkspaceConnectorScope;
  ownerId: string;
  name: string;
  description?: string;
  enabled: boolean;
  hasSecret: boolean;
  crm?: CrmConnectorConfig;
  code?: CodeConnectorConfig;
  createdAt: number;
  updatedAt: number;
  version: number;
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
}

export type WorkspaceConnectorQueryResult =
  | { kind: "crm"; crm: CrmContextResult }
  | { kind: "code"; code: CodeContextResult };

export interface WorkspaceConnectorTestResult {
  ok: boolean;
  connectorId: string;
  kind: WorkspaceConnectorKind;
  message: string;
  checkedAt: number;
  details?: Record<string, string | number | boolean>;
}

/** A reusable specialist assistant (Gem) with custom instructions, Drive sources, and connectors. */
export interface CopilotGemView {
  id: string;
  workspace: string;
  scope: WorkspaceConnectorScope;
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
  ref?: { workspace: string; type: string; id: string };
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
  connectors: { crm: number; code: number };
  privateAi: {
    chatState: string;
    chatReason?: string;
    privateDataKinds: string[];
    privateConnections: number;
    allowedModelsRestricted: boolean;
    orgIsolationEnforced: boolean;
  };
}

export const isWorkspaceConnectorKind = (value: unknown): value is WorkspaceConnectorKind =>
  typeof value === "string" && (workspaceConnectorKinds as readonly string[]).includes(value);

export const isWorkspaceConnectorScope = (value: unknown): value is WorkspaceConnectorScope =>
  typeof value === "string" && (workspaceConnectorScopes as readonly string[]).includes(value);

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
