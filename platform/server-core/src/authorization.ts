import type { AccessExplanation, AccessSetting, Action, FileCapabilities, Grant, Role, SettingInEffect, Subject } from "@open-workspace/core/access";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ResourceRef } from "@open-workspace/core/resource";
import { token } from "./module.ts";

/*
 * The one place that answers whether someone may do something to a resource (W5; architecture.md, section 8). The
 * authorization module answers it; a module that has resources registers how to find each one's owner and the
 * folders above it, and asks before it acts. Every way in asks: the page's routes, the capabilities, the document
 * tools, the tasks (AUTH-07). A refusal for want of any role says nothing of whether the resource exists.
 */

/** Where a resource sits: who owns it and the folders above it, nearest first. */
export interface Placement { owner: string; parents: string[] }

export interface ResourceResolver {
  /** `<module>.<type>`, such as `drive.file`. */
  type: string;
  /** The placement of each of these resources of the organization that exists. */
  resolve(workspace: string, ids: string[]): Promise<Map<string, Placement>>;
}

/** One resource as a caller may reach it: their role and what they may do. */
export interface Reach { role: Role; owner: boolean; capabilities: FileCapabilities }

/** Who has access to a resource, and its settings, as the Share dialog shows them. */
export interface AccessList {
  owner: string;
  grants: (Grant & { inherited?: string })[];
  settings: SettingInEffect[];
}

export interface Authorization {
  register(resolver: ResourceResolver): void;
  /** Refuses unless the context may do the action: `not_found` without any role, `forbidden` below the line, with what drew it. */
  check(context: ExecutionContext, resource: ResourceRef, action: Action): Promise<Reach>;
  /**
   * The reach of many resources of one type at once, for a list (AUTH-09): only those the caller has a role on are
   * in the answer. `placements` is what the caller resolved already, to spare a second read.
   */
  reach(context: ExecutionContext, type: string, placements: Map<string, Placement>): Promise<Map<string, Reach>>;
  explain(context: ExecutionContext, resource: ResourceRef): Promise<AccessExplanation>;
  /** Who has access and the settings in effect. Needs `list_access`; the caller's own part is in `explain`. */
  access(context: ExecutionContext, resource: ResourceRef): Promise<AccessList>;
  /** Gives a subject a role: `share`, and no higher than the giver's own. A subject that has a role there already gets this one. */
  grant(context: ExecutionContext, resource: ResourceRef, subject: Subject, role: Role): Promise<AccessList>;
  /** Removes a subject's direct role: `manage_access`, or one's own. */
  revoke(context: ExecutionContext, resource: ResourceRef, subject: Subject): Promise<AccessList>;
  /** Changes a setting of the resource: `manage_access`, within the folders' ceilings and the organization's policy. */
  setSetting(context: ExecutionContext, resource: ResourceRef, key: AccessSetting, value: Role, expectedVersion: number): Promise<AccessList>;
  /** The resources of a type granted to the caller directly, by name, by a group or as a member: what is shared with them. */
  sharedWith(context: ExecutionContext, type: string): Promise<string[]>;
  /** Forgets the grants and settings of resources that are gone. */
  forget(workspace: string, type: string, ids: string[]): Promise<void>;
}

export const AUTHORIZATION = token<Authorization>("workspace.authorization", "who may do what to which resource");
