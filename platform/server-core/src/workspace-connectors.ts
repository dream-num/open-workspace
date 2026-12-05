import type { ExecutionContext } from "@open-workspace/core/context";
import type {
  CodeContextResult,
  CrmContextResult,
  WorkspaceConnectorKind,
  WorkspaceConnectorQueryResult,
  WorkspaceConnectorView,
} from "@open-workspace/core/workspace-connectors";
import { token } from "./module.ts";

/*
 * Workspace context connector port (BP29; COP-BP-001, decision 0073).
 *
 * Mail (BP24), Chat, Calendar, Docs and Copilot query external CRM context (any vendor behind one contract, never
 * Salesforce-only) and code context (GitHub or an uploaded local code folder) through this port, with zero
 * module-to-module imports and strict organization/user scoping.
 */

export interface CrmLookupRequest {
  connectorId?: string;
  email?: string;
  domain?: string;
  query?: string;
  limit?: number;
}

export interface CodeLookupRequest {
  connectorId?: string;
  query?: string;
  path?: string;
  limit?: number;
}

export interface ConnectorQueryRequest {
  connectorId: string;
  email?: string;
  domain?: string;
  query?: string;
  path?: string;
  limit?: number;
}

export interface WorkspaceConnectorService {
  /** Lists enabled connectors visible to the caller (their personal ones and their organization's). */
  list(context: ExecutionContext, filter?: { kind?: WorkspaceConnectorKind }): Promise<WorkspaceConnectorView[]>;
  /** Looks up CRM contacts, accounts, opportunities and recent activity from accessible CRM connectors. */
  lookupCrm(context: ExecutionContext, input: CrmLookupRequest): Promise<CrmContextResult[]>;
  /** Searches or reads code from accessible GitHub or uploaded local code-folder connectors. */
  queryCode(context: ExecutionContext, input: CodeLookupRequest): Promise<CodeContextResult[]>;
  /** Queries one specific connector by id, honoring caller scope and organization boundaries. */
  query(context: ExecutionContext, input: ConnectorQueryRequest): Promise<WorkspaceConnectorQueryResult>;
}

export const WORKSPACE_CONNECTOR_PORT = token<WorkspaceConnectorService>(
  "workspace.connectors",
  "workspace context connectors for any CRM and code repositories or uploaded code folders",
  "on-use",
);
