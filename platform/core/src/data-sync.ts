import type { JsonSchema } from "./capability.ts";

/*
 * Shared wire types for BP52 Data Sync in Flows (2026-12-06 supplement section 4):
 * - FileSyncFreshness: freshness metadata shown on synced spreadsheets and smart tables ("Last synced <time> by <Flow>" + Sync now).
 * - CopilotDataNode / CopilotDataNodeResult: permitted published data nodes discovered and executed by Copilot without exposing connection addresses, credentials, or SQL.
 */

export type FileSyncFreshnessStatus = "ok" | "paused_schema_drift" | "failed" | "running";

/** Freshness metadata recorded on a spreadsheet or smart table written by a data-sync flow (BP52 section 4.2). */
export interface FileSyncFreshness {
  fileId: string;
  flowId: string;
  flowName: string;
  nodeId?: string;
  nodeName?: string;
  syncedAt: number;
  rowCount: number;
  status: FileSyncFreshnessStatus;
  message?: string;
  /** True when the current caller may trigger an on-demand sync for this file. */
  canSyncNow?: boolean;
}

/** A permitted data node (or caller's own personal connection) exposed to Copilot and Workspace Agent (never contains credentials or SQL). */
export interface CopilotDataNode {
  id: string;
  /** Present when this entry represents a caller's own Layer 3 personal connection rather than a published org/dept node. */
  connectionId?: string;
  name: string;
  icon: string;
  description: string;
  layer: "organization" | "department" | "personal";
  kind: "database_query" | "http_operation";
  accessMode: "read" | "write";
  version: number;
  parameterSchema: JsonSchema;
  sensitivityLabelId?: string;
}

/** Result of executing a permitted data node for Copilot or Workspace Agent. */
export interface CopilotDataNodeResult {
  nodeId: string;
  nodeName: string;
  version: number;
  rowCount: number;
  columnNames: string[];
  rows: Record<string, unknown>[];
  truncated?: boolean;
  note: string;
}
