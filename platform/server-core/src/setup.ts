import type { ExecutionContext } from "@open-workspace/core/context";
import type { SetupView } from "@open-workspace/core/setup";
import { token } from "./module.ts";

/*
 * The first set-up's states (FR1; platform/server-core/DESIGN.md, "Set-up steps"). A module declares its steps in its
 * manifest (`ModuleManifest.setup`); the admin module keeps each organization's state of each and provides this. A
 * module says that its step is done where its capability finished it (`done`), or registers how its own data tells
 * (`derive`), as the first administrator's account does. Nothing starts because a step is done: its state only says so.
 */
export interface Setup {
  /** Marks a step of the context's organization done. A step that was dismissed stays dismissed. */
  done(context: ExecutionContext, step: string): Promise<void>;
  /** The steps of the loaded modules with their states for the context's organization. */
  view(context: ExecutionContext): Promise<SetupView>;
  /**
   * Reads current setup rows under the person's current organization and deployment standing. A foreground
   * publication must also authorize its source and destination for the original channel and effective grant.
   * An automatic update never accepts an app or delegated caller.
   */
  checklist(context: ExecutionContext, authorizePublication?: (current: ExecutionContext) => Promise<void>): Promise<SetupView>;
}

/** Provided by the admin module; looked up when used, so that a module starting before it can name it. */
export const SETUP = token<Setup>("workspace.setup", "the first set-up's steps and their states", "on-use");

/**
 * How modules' own data says a step is done for an organization, asked each time the list is read. The server binds
 * one before any module starts, so that a module registers while it starts whatever the order of the others.
 */
export interface SetupProbes {
  derive(step: string, done: (workspace: string) => Promise<boolean>): void;
  of(step: string): ((workspace: string) => Promise<boolean>) | undefined;
}
export function setupProbes(): SetupProbes {
  const probes = new Map<string, (workspace: string) => Promise<boolean>>();
  return {
    derive(step, done) {
      if (probes.has(step)) throw new Error(`The set-up step ${step} is derived twice.`);
      probes.set(step, done);
    },
    of: (step) => probes.get(step),
  };
}
export const SETUP_PROBES = token<SetupProbes>("workspace.setup-probes", "how the modules tell that a step of the first set-up is done");

/** A step's state as stored: never `todo`, which is what a step without a row is. */
export interface StoredSetupStep {
  workspace: string;
  step: string;
  state: "done" | "later" | "dismissed";
  changedAt: number;
  changedBy: { id: string; name: string };
}

/** Where the admin module keeps the states (migration 280); its SQL is in platform/database. */
export interface SetupRepository {
  steps(workspace: string): Promise<StoredSetupStep[]>;
  put(entry: StoredSetupStep): Promise<void>;
  remove(workspace: string, step: string): Promise<void>;
  atomically<T>(work: (repository: SetupRepository) => Promise<T>): Promise<T>;
}
export const SETUP_REPOSITORY = token<SetupRepository>("admin.setup-repository", "the states of each organization's set-up steps");
