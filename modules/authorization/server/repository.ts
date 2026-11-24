import type { AccessSetting, Role, Subject } from "@open-workspace/core/access";
import { token } from "@open-workspace/server-core/module";

/* Where grants and the settings of resources are kept (W5). Every row belongs to an organization. */

export interface GrantRow {
  type: string;
  resource: string;
  subject: Subject;
  role: Role;
  grantedBy: string;
  grantedAt: number;
}

export interface SettingRow {
  type: string;
  resource: string;
  key: AccessSetting;
  value: Role;
  changedBy: string;
  changedAt: number;
  version: number;
  /** Put there by one of the organization's administrators (W13). */
  byAdministrator?: boolean;
  /** Locked by an administrator: the resource's managers cannot change it. */
  lock?: { reason: string; by: string; at: number };
}

export interface AccessRepository {
  /** The grants on these resources of a type. */
  grants(workspace: string, type: string, resources: string[]): Promise<GrantRow[]>;
  /** The resources of a type granted to any of these subjects. */
  granted(workspace: string, type: string, subjects: Subject[]): Promise<string[]>;
  /** Every grant that names this subject, across the types of resource, for listing what it was given (K6). */
  grantsOf(workspace: string, subject: Subject): Promise<GrantRow[]>;
  /** Gives a subject a role on a resource, or changes the one it has. */
  putGrant(workspace: string, grant: GrantRow): Promise<void>;
  removeGrant(workspace: string, type: string, resource: string, subject: Subject): Promise<void>;
  settings(workspace: string, type: string, resources: string[]): Promise<SettingRow[]>;
  /** Stores a setting's value when its version is `expectedVersion` (0 when it has none); answers whether it did. */
  putSetting(workspace: string, setting: Omit<SettingRow, "version">, expectedVersion: number): Promise<boolean>;
  /** Forgets everything of these resources. */
  forget(workspace: string, type: string, resources: string[]): Promise<void>;
  atomically<T>(change: (store: AccessRepository) => Promise<T>): Promise<T>;
  /** Runs designated permission reads inside a workspace transaction already in progress. */
  withTransactionReads?<T>(work: () => Promise<T>): Promise<T>;
}

export const ACCESS_REPOSITORY = token<AccessRepository>("authorization.repository", "where grants and settings are kept");

/** A subject as one key, for maps and rows. */
export const subjectKey = (subject: Subject) => subject.kind === "members" ? "members" : `${subject.kind}:${subject.id}`;
export const sameSubject = (left: Subject, right: Subject) => subjectKey(left) === subjectKey(right);
