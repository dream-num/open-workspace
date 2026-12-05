import { token } from "@open-workspace/server-core/module";

/*
 * Where regions, the region each organization belongs to and the moves between regions are kept (G9; GLB-055,
 * GLB-058). Regions are the deployment's, registered by its operator; an assignment and a move are an
 * organization's. An organization without an assignment belongs to the deployment's own region.
 */

export interface Person { id: string; name: string }

/** A region as the operator registered it. */
export interface RegionRecord {
  /** The stable id the operator chose, such as eu-central. Never a cloud vendor's region string taken as it is. */
  id: string;
  name: string;
  /** Where it physically is, in the operator's words: a city, a country, a data center. */
  place?: string;
  /** What it can keep: database, objects, search, backups, logs. */
  storage: string[];
  /** What it can compute: api, worker, models, speech, recording, export. */
  processing: string[];
  version: number;
  registeredAt: number;
  changedAt: number;
  changedBy: Person;
}

/** Which region an organization belongs to. Changed only by a move that completed. */
export interface AssignmentRecord {
  workspace: string;
  region: string;
  version: number;
  assignedAt: number;
  assignedBy: Person;
  /** The move that brought it here. */
  migration?: string;
}

/**
 * Where a move stands. `planned`: checked and waiting to be reviewed and started. `queued`: authorized, waiting for
 * the worker. `checking`: the checks are made again. `copying`: the data is copied while people keep working.
 * `cutover`: nothing of the organization is stored, processed or sent while the rest is copied. `verifying`: the
 * target is compared with the source. `completed`: the organization belongs to the target. `failed` and `cancelled`
 * leave it where it was.
 */
export const migrationStates = ["planned", "queued", "checking", "copying", "cutover", "verifying", "completed", "failed", "cancelled"] as const;
export type MigrationState = (typeof migrationStates)[number];
export const migrationEnded = (state: string) => state === "completed" || state === "failed" || state === "cancelled";
/** The states in which nothing of the organization may be written anywhere: the consistency boundary of the switch. */
export const migrationFreezes = (state: string) => !migrationEnded(state) && state !== "planned" && state !== "queued" && state !== "checking" && state !== "copying";

/** One thing a check of a move found. `blocked` stops the move; `warning` is for whoever reviews the plan. */
export interface MigrationFinding {
  /** What was checked: source, target, policy, transport, tasks, providers, storage, indexes, backups. */
  check: string;
  state: "passed" | "warning" | "blocked";
  message: string;
}

export interface MigrationRecord {
  id: string;
  workspace: string;
  source: string;
  target: string;
  state: MigrationState;
  /** Raised with every change, so that what is started is the plan that was reviewed. */
  version: number;
  /** The version of the assignment the plan was made from. */
  assignmentVersion: number;
  findings: MigrationFinding[];
  /** What would be moved, as the transport counted it: a kind and how many. */
  inventory: { kind: string; items: number }[];
  /** How long the old copies are kept at the source after the switch, in days. */
  oldCopiesDays: number;
  note?: string;
  requestedAt: number;
  requestedBy: Person;
  authorizedAt?: number;
  authorizedBy?: Person;
  /** The task that carries it out. */
  task?: string;
  /** How much was copied so far, by kind. */
  copied?: Record<string, number>;
  /** What the source was at when writing stopped: what a failed switch goes back to. */
  recoveryPoint?: { id: string; at: number; assignmentVersion: number };
  switchedAt?: number;
  endedAt?: number;
  /** The copies left at the source after the switch: kept until a time, then removed. */
  oldCopies?: { state: "kept" | "removed"; until: number; removedAt?: number };
  error?: { code: string; message: string };
  /** Every state it passed, in order. */
  history: { at: number; state: MigrationState; by?: Person; note?: string }[];
}

/** Which region a specific department/OU is assigned to inside an organization (BP38; ORG-BP-003). */
export interface DepartmentRegionRecord {
  workspace: string;
  departmentId: string;
  region: string;
  assignedAt: number;
  assignedBy: Person;
  note?: string;
}

export interface RegionRepository {
  /** The registered regions, by id. */
  regions(): Promise<RegionRecord[]>;
  region(id: string): Promise<RegionRecord | undefined>;
  putRegion(region: RegionRecord): Promise<void>;
  /** Answers whether there was one. */
  removeRegion(id: string): Promise<boolean>;
  assignment(workspace: string): Promise<AssignmentRecord | undefined>;
  /** How many organizations are assigned to a region. */
  assigned(region: string): Promise<number>;
  putAssignment(assignment: AssignmentRecord): Promise<void>;
  migration(workspace: string, id: string): Promise<MigrationRecord | undefined>;
  /** An organization's moves, newest first. */
  migrations(workspace: string, limit: number): Promise<MigrationRecord[]>;
  /** The organization's move that has not ended, if any: there is at most one. */
  activeMigration(workspace: string): Promise<MigrationRecord | undefined>;
  /** How many moves that have not ended start from or go to a region. */
  moving(region: string): Promise<number>;
  putMigration(migration: MigrationRecord): Promise<void>;
  /** Lists all department/OU-level data region assignments in an organization (BP38). */
  departmentAssignments(workspace: string): Promise<DepartmentRegionRecord[]>;
  /** Returns one department/OU-level data region assignment (BP38). */
  departmentAssignment(workspace: string, departmentId: string): Promise<DepartmentRegionRecord | undefined>;
  /** Saves or updates a department/OU-level data region assignment (BP38). */
  putDepartmentAssignment(entry: DepartmentRegionRecord): Promise<void>;
  /** Clears a department/OU-level data region assignment so it inherits from its parent/organization (BP38). */
  removeDepartmentAssignment(workspace: string, departmentId: string): Promise<boolean>;
  atomically<T>(change: (store: RegionRepository) => Promise<T>): Promise<T>;
}

export const REGION_REPOSITORY = token<RegionRepository>("region.repository", "where regions, organizations' regions and moves between regions are kept");
