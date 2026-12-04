import { token } from "./module.ts";
import type { Person } from "./memberships.ts";
import type { OrganizationAgentProfile } from "@open-workspace/core/agent-face";

/*
 * Which callers are service accounts (decision 0056), for the modules that decide about people by their
 * membership: a service account belongs to one organization and is nobody's member, so the membership port does
 * not know it. The accounts module answers this and keeps the accounts, their credentials and their tokens; a
 * module that gives roles by name, or shows who did something, asks here whether an id is a service account of
 * the organization. Neither imports the other: both name this port.
 */
export interface ServiceAccounts {
  /**
   * The service account with this id, whichever organization it belongs to: the caller compares `workspace` with
   * the organization it decides for. `active` is false while its administrators have it disabled.
   */
  of(id: string): Promise<{ id: string; workspace: string; name: string; responsible?: string; scopes?: ("read" | "write")[]; active: boolean; agentProfile?: OrganizationAgentProfile } | undefined>;
  /** Internal homepage candidates. Chat admits the viewer and resolves each current space binding before returning any. */
  homeSpaces?(workspace: string): Promise<{ account: string; conversation: string }[]>;
  /** The names of those of these ids that are service accounts of the organization, for where a member's would be shown. */
  people(workspace: string, ids: string[]): Promise<Person[]>;
  /** Active service accounts of the organization, by id and name, for pickers that may grant them a role (K6). */
  active?(workspace: string): Promise<Person[]>;
}

/** The explanation attached by the worker when a governed organization action waits for its reviewer. */
export const organizationTaskReviewReason = "A human reviewer must approve this organization task.";

/** The effective reviewer of a particular live service run, independent of its credential custodian. */
export interface OrganizationTaskReview {
  flow: string;
  revision: number;
  version: number;
  owner?: string;
  approvers: string[];
}
export interface FlowTaskReviewers {
  forRun(workspace: string, run: string, service: string, transactional?: boolean): Promise<OrganizationTaskReview | undefined>;
  /** Displayable input from a governed run, read on its current reviewer's request detail only. */
  inputForReview?(run: string, request: string, capability: string, callKey?: string): Promise<Record<string, unknown> | undefined>;
}
export const FLOW_TASK_REVIEWERS = token<FlowTaskReviewers>("workspace.flow-task-reviewers", "current human reviewers of a governed service flow run", "on-use");

/** Mail returns only the dedicated addresses from which this service is currently allowed to send. */
export const ORGANIZATION_SENDERS = token<{ addresses(workspace: string, service: string): Promise<string[]> }>(
  "workspace.organization-senders", "sending addresses assigned to an organization service", "on-use",
);

/** The accounts module provides it when the deployment has accounts. */
export const SERVICE_ACCOUNTS = token<ServiceAccounts>("workspace.service-accounts", "which callers are service accounts of an organization");
