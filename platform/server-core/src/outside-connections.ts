import type { ExecutionContext } from "@open-workspace/core/context";
import type {
  CodeContextResult,
  CrmContextResult,
  OutsideConnectionCategory,
  OutsideConnectionCitation,
  OutsideConnectionSummary,
  OutsideSearchResult,
} from "@open-workspace/core/outside-connections";
import { token } from "./module.ts";

/*
 * Unified Outside Connections Port (Requirement V.1–V.6; decisions 0055, 0080).
 *
 * Provided exclusively by `modules/automation/server` on top of X6 (`automation_connections`) and
 * X8 (`automation_connectors`). Every assistant — Copilot, Gems, Research, Daily Briefings, Decks,
 * Mail AI, and the Workspace Agent — reaches outside search, CRM, code, and MCP/HTTP services through
 * this single port under uniform audience checks, G9 residency checks, V.4 outbound DLP, V.5 Part N.5
 * outside-content prompt-injection containment, V.6 monthly usage tracking & caps, and V.2 citations.
 */

export interface OutsideDlpContext {
  /** Exact text the user explicitly typed in their request (typed sensitive values outside this string are refused). */
  userPrompt?: string;
  /** BP30 sensitivity labels carried by any workspace documents that contributed context (any non-empty label is blocked from outbound args). */
  sourceLabels?: readonly string[];
  /** Drive file IDs referenced by the caller so the port can verify BP30 sensitivity labels directly. */
  sourceFileIds?: readonly string[];
  /** Optional workspace titles / excerpts subject to per-connection `outboundWorkspaceContent` policy. */
  workspaceTitles?: readonly string[];
  workspaceExcerpts?: readonly string[];
  /** Optional labeled content snippets that must never appear in outbound arguments. */
  labeledContentSnippets?: readonly string[];
}

export interface OutsideCrmLookupRequest extends OutsideDlpContext {
  connectionId?: string;
  email?: string;
  domain?: string;
  query?: string;
  limit?: number;
}

export interface OutsideCodeLookupRequest extends OutsideDlpContext {
  connectionId?: string;
  query?: string;
  path?: string;
  limit?: number;
}

export interface OutsideSearchRequest extends OutsideDlpContext {
  connectionId?: string;
  query: string;
  limit?: number;
}

export interface OutsideReadRequest extends OutsideDlpContext {
  connectionId: string;
  operation?: string;
  arguments: Record<string, unknown>;
}

export interface OutsideConnectionsService {
  /** Lists enabled X6/X8 outside connections visible to the caller, optionally filtered by category. */
  list(context: ExecutionContext, filter?: { category?: OutsideConnectionCategory }): Promise<OutsideConnectionSummary[]>;
  /** Looks up CRM contacts, accounts, opportunities, and recent activity through accessible X6/X8 CRM connections. */
  lookupCrm(context: ExecutionContext, input: OutsideCrmLookupRequest): Promise<{ results: CrmContextResult[]; citations: OutsideConnectionCitation[] }>;
  /** Searches or reads code through accessible X6/X8 GitHub or uploaded-code connections. */
  queryCode(context: ExecutionContext, input: OutsideCodeLookupRequest): Promise<{ results: CodeContextResult[]; citations: OutsideConnectionCitation[] }>;
  /** Runs web search / reading queries through accessible X6/X8 search preset or MCP search connections. */
  search(context: ExecutionContext, input: OutsideSearchRequest): Promise<OutsideSearchResult[]>;
  /** Calls one allowed read-only operation on an accessible X6/X8 connection with full V.4/V.5/V.6 enforcement. */
  read(context: ExecutionContext, input: OutsideReadRequest): Promise<{ data: unknown; citation: OutsideConnectionCitation; records?: unknown[] }>;
}

export const OUTSIDE_CONNECTIONS_PORT = token<OutsideConnectionsService>(
  "workspace.outside-connections",
  "unified X6/X8 outside connections for search, CRM, code, and read-only MCP/HTTP operations",
  "on-use",
);

const OUTSIDE_DLP_SYMBOL = Symbol.for("open-workspace.outside-dlp");

/** Attaches V.4 outbound DLP context to an ExecutionContext without polluting serialized fields. */
export function attachOutsideDlp(context: ExecutionContext, dlp: OutsideDlpContext): ExecutionContext {
  const next = { ...context } as ExecutionContext & { [OUTSIDE_DLP_SYMBOL]?: OutsideDlpContext };
  next[OUTSIDE_DLP_SYMBOL] = dlp;
  return next;
}

/** Reads V.4 outbound DLP context attached to an ExecutionContext, if any. */
export function readOutsideDlp(context: ExecutionContext): OutsideDlpContext | undefined {
  return (context as ExecutionContext & { [OUTSIDE_DLP_SYMBOL]?: OutsideDlpContext })[OUTSIDE_DLP_SYMBOL];
}
