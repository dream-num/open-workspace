import type { ExecutionContext } from "@open-workspace/core/context";
import type { ResourceRef } from "@open-workspace/core/resource";
import { token } from "./module.ts";

/*
 * The residency check, as the port every module asks before it stores, processes or sends protected data somewhere
 * (G9; GLB-054, GLB-056, GLB-057). The region module provides it (modules/region); a module names `REGION_POLICY`
 * as optional in its manifest, and where the service is there, asks it at the moment of the operation, in the API
 * and again in the worker, since a policy may have changed while a task waited. Storing, processing and sending
 * are three questions with three answers.
 *
 * Where the data would go is never what a client says about itself: it is the region the operator registered for
 * this deployment, or the one a provider's configuration declares, set by an administrator. A module that keeps
 * such providers declares them here too, so that an administrator sees every place data can reach in one view.
 */

export type ResidencyAction = "store" | "process" | "send";
export const residencyActions: readonly ResidencyAction[] = ["store", "process", "send"];

/** Where an operation would keep, compute on or send an organization's data. */
export interface ResidencyTarget {
  /** What asks, for the record of a refusal: `models`, `search`, `recording`, `backup`, a connection's id. */
  service: string;
  /**
   * The region the data would be kept or computed in, as the deployment or the provider's configuration declares
   * it. Absent for `store` and `process`: this deployment itself.
   */
  region?: string;
  /** For `send`: the host the data would go to, such as api.example.com. */
  destination?: string;
  /** What the operation works on, for the record of a refusal. Content is never given. */
  resources?: ResourceRef[];
  /** Optional department/OU id for department-level data region checks (BP38). */
  departmentId?: string;
}

/** What the check answers when it is only asked, without refusing anything. */
export interface ResidencyDecision {
  allowed: boolean;
  action: ResidencyAction;
  /** The region the organization belongs to. */
  organizationRegion: string;
  /** The region the target is in, when it is known. */
  region?: string;
  destination?: string;
  /** Whether a residency policy limits this action for the organization at all. */
  limited: boolean;
  /** What the policy in effect allows besides the organization's own region, when it limits. */
  permitted?: string[];
  /** When refused: the refusal's code and the reason in words. `unavailable` passes once a move's cut-over ends. */
  code?: "forbidden" | "unavailable";
  reason?: string;
}

/** A place outside the workspace's own stores that a module's provider keeps or computes data in. */
export interface ProviderPlacement {
  /** `<module>.<provider>`, unique in the deployment. */
  id: string;
  name: string;
  /** What kind of provider it is, in a word: model, storage, mail, connection. */
  kind: string;
  /** The region its configuration declares. Absent: nobody said, which a policy that limits treats as not allowed. */
  region?: string;
  stores: boolean;
  processes: boolean;
  /** It runs on the company's own machines. */
  private?: boolean;
}

export interface RegionPolicyService {
  /**
   * Stops an operation the organization's residency policy does not allow, before it runs: throws `forbidden`
   * with what is allowed instead, or `unavailable` while the organization is being moved or when the check itself
   * cannot be made. A refusal is written to the audit log. Nothing is ever let through because the check failed.
   */
  check(context: ExecutionContext, action: ResidencyAction, target: ResidencyTarget): Promise<void>;
  /** The same decision as an answer, for a module that offers a choice and wants to grey what is not allowed. Records nothing. */
  decide(context: ExecutionContext, action: ResidencyAction, target: ResidencyTarget): Promise<ResidencyDecision>;
  /** The region an organization belongs to. */
  regionOf(workspace: string): Promise<string>;
  /** The region id plus optional registered name and human-readable place for jurisdiction-aware compliance rules. */
  regionInfo?(workspace: string): Promise<{ id: string; name?: string; place?: string }>;
  /** The deployment's own home region id, when known. */
  homeRegion?(): string;
  /** Declares where a module's providers keep and compute data, asked again each time the list is shown. */
  declareProviders(module: string, source: (workspace: string) => Promise<ProviderPlacement[]>): void;
}

export const REGION_POLICY = token<RegionPolicyService>("region.policy", "the check of where an organization's data may be stored, processed and sent");
