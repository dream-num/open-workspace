import type { ExecutionContext } from "@open-workspace/core/context";
import type { CopilotDataNode, CopilotDataNodeResult, FileSyncFreshness } from "@open-workspace/core/data-sync";
import type { LabelPolicyRules } from "@open-workspace/core/document-management";
import type { Caller } from "./documents.ts";
import { token } from "./module.ts";

/*
 * Cross-module ports for BP52 Data Sync in Flows (2026-12-06 supplement section 4):
 * - FILE_LABELS: Drive exposes BP30 sensitivity labels so Automation propagates a node's label onto written sheets/tables.
 * - FILE_FRESHNESS_PORT: Automation records and answers sync freshness metadata for synced sheets/tables.
 * - DATA_NODES_PORT: Automation exposes permitted published nodes for Copilot / Workspace Agent discovery & execution.
 */

export interface FileLabelDefinitionSummary {
  id: string;
  name: string;
  color?: string;
  rules?: LabelPolicyRules;
}

export interface FileLabelsPort {
  /** Lists active organization sensitivity label definitions. */
  listDefinitions(workspace: string): Promise<FileLabelDefinitionSummary[]>;
  /** Lists sensitivity labels currently attached to a file (BP30/BP56: enforces noExternalSharing before public publishing). */
  fileLabels?(workspace: string, fileId: string): Promise<{ labelId: string; labelName: string; rules?: LabelPolicyRules }[]>;
  /** Attaches an active organization sensitivity label to a Drive file written by a labelled data node (BP52 section 4.2). */
  attachLabel(
    caller: Caller,
    fileId: string,
    labelId: string,
    values?: Record<string, string | number | boolean>,
  ): Promise<{ labelId: string; labelName: string; rules?: LabelPolicyRules }>;
}

/** Drive provides it; Automation consumes it so sensitivity labels follow synced data. */
export const FILE_LABELS = token<FileLabelsPort>("drive.file-labels", "listing and attaching organization sensitivity labels on files");

export interface FileFreshnessPort {
  /** Reads sync freshness metadata for a file if it has been synced by a flow. */
  get(context: ExecutionContext, fileId: string): Promise<FileSyncFreshness | undefined>;
  /** Records or updates sync freshness metadata for a synced spreadsheet or smart table. */
  record(workspace: string, entry: Omit<FileSyncFreshness, "canSyncNow">): Promise<void>;
}

/** Automation provides it for synced spreadsheets and smart tables. */
export const FILE_FRESHNESS_PORT = token<FileFreshnessPort>("automation.file-freshness", "sync freshness metadata on synced spreadsheets and smart tables");

export interface DataNodesPort {
  /** Lists published data nodes permitted for the caller (name, description, parameterSchema; never credentials/SQL/address). */
  listPermitted(context: ExecutionContext): Promise<CopilotDataNode[]>;
  /** Executes a permitted data node for Copilot, enforcing caller-bound parameters, ACLs, concurrency/window limits, and 0042 approval floors. */
  execute(
    context: ExecutionContext,
    input: { nodeId: string; parameters?: Record<string, unknown>; version?: number },
  ): Promise<CopilotDataNodeResult>;
}

/** Automation provides it; Copilot consumes it to discover and invoke permitted data nodes. */
export const DATA_NODES_PORT = token<DataNodesPort>("automation.data-nodes", "permitted data sync nodes for Copilot and Workspace Agent");
