import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { operationsCapabilities, type RestoreReport } from "@open-workspace/core/operations";
import type { Capability } from "../capabilities.ts";
import type { Events } from "../events/bus.ts";
import type { Identity } from "../identity.ts";
import type { Journal } from "./journal.ts";

/*
 * A restored server starts held (EN3; ENT-043, ENT-044, decision 0045). The restore (platform/database/src/operations.ts)
 * leaves its report in the database; the server reads it when it starts and, while it says `held`:
 *
 * - nobody but the deployment's administrators is let in: everyone else is asked to sign in, and signing in lets
 *   nobody else through (`heldIdentity`);
 * - nothing is changed through the capabilities but the release itself (`holdGate`), so no invitation, mail or share
 *   leaves while the administrators look;
 * - the worker does not run, so outside deliveries, mail and flows wait in their queues.
 *
 * One of the deployment's administrators reads what the restore applied again and releases it
 * (`workspace.restore.release`); the worker starts and everything waiting goes out. A restore apart, for a drill,
 * keeps its outside subscriptions paused after the release and never writes the production journal.
 */

/** Where restores are recorded, in the workspace database. */
export interface RestoreRepository {
  /** The last restore, if this database was ever restored. */
  latest(): Promise<RestoreReport | undefined>;
  put(report: RestoreReport): Promise<void>;
  /** Marks a held restore released; answers it as it is now, or undefined when there is none by that id. */
  release(id: string, by: string, at: number): Promise<RestoreReport | undefined>;
  atomically<T>(change: (store: RestoreRepository) => Promise<T>): Promise<T>;
}

export function memoryRestores(): RestoreRepository {
  const reports = new Map<string, RestoreReport>();
  const store: RestoreRepository = {
    async latest() {
      return [...reports.values()].sort((left, right) => right.restoredAt - left.restoredAt)[0];
    },
    async put(report) {
      reports.set(report.id, structuredClone(report));
    },
    async release(id, by, at) {
      const found = reports.get(id);
      if (found?.state === "held") reports.set(id, { ...found, state: "released", releasedBy: by, releasedAt: at });
      return reports.get(id) && structuredClone(reports.get(id)!);
    },
    atomically: (change) => change(store),
  };
  return store;
}

export interface Hold {
  /** Reads the last restore; called once when the server starts. */
  load(): Promise<void>;
  /** Whether the server is held now. */
  held(): boolean;
  /** Whether this database was restored apart, for a drill: it then writes no journal and keeps outside deliveries off. */
  apart(): boolean;
  report(): RestoreReport | undefined;
  release(id: string, context: ExecutionContext): Promise<RestoreReport>;
}

/** The deployment's administrators: the scope signing in gives them (identity.ts). */
const deploymentAdministrator = (scopes: readonly string[]) => scopes.includes("admin");

export function createHold(options: { repository: RestoreRepository; events?: () => Events | undefined; onRelease?(report: RestoreReport): void | Promise<void>; now?: () => number }): Hold {
  const now = options.now ?? Date.now;
  let last: RestoreReport | undefined;
  return {
    async load() {
      last = await options.repository.latest();
    },
    held: () => last?.state === "held",
    apart: () => Boolean(last?.apart),
    report: () => last,
    async release(id, context) {
      if (!deploymentAdministrator(context.scopes)) throw new WorkspaceError("forbidden", "Only the deployment's administrators release a restored server.");
      const current = await options.repository.latest();
      if (!current || current.id !== id) throw new WorkspaceError("not_found", "There is no restore by that id: workspace.restore.get names the last one.");
      if (current.state === "released") return last = current;
      const released = await options.repository.release(id, context.actor.id, now());
      if (!released) throw new WorkspaceError("not_found", "There is no restore by that id.");
      last = released;
      await options.events?.()?.publish(context, "workspace.restore.released", { id, apart: Boolean(released.apart) }).catch(() => undefined);
      await options.onRelease?.(released);
      return released;
    },
  };
}

/** Who is asking, while held: the deployment's administrators, and nobody else. */
export function heldIdentity(identity: Identity, hold: Hold): Identity {
  return {
    ...identity,
    async identify(request) {
      const principal = await identity.identify(request);
      return !hold.held() || !principal || deploymentAdministrator(principal.scopes) ? principal : undefined;
    },
    async session(request) {
      const session = await identity.session(request);
      if (!hold.held() || !session.principal || deploymentAdministrator(session.principal.scopes)) return session;
      return { principal: null, methods: session.methods };
    },
  };
}

/** The capabilities a held server still runs: what reads, and the release. */
export async function holdGate(hold: Hold, id: string, kind: "query" | "command"): Promise<void> {
  if (!hold.held() || kind === "query" || id === operationsCapabilities.restoreRelease.id) return;
  throw new WorkspaceError("unavailable", "This workspace was restored from a backup and is held until one of the deployment's administrators releases it: nothing is changed until then.", {
    hint: "An administrator reads workspace.restore.get and releases the hold with workspace.restore.release.",
  });
}

/** `workspace.restore.get`, `workspace.restore.release` and `workspace.journal.check`, for the deployment's administrators. */
export function operationsCapabilityList(hold: Hold, journal: Journal | undefined): Capability[] {
  const administering = (context: ExecutionContext) => {
    if (!deploymentAdministrator(context.scopes)) throw new WorkspaceError("forbidden", "Only the deployment's administrators see its restores and its journal.");
  };
  return [{
    definition: operationsCapabilities.restoreGet,
    run: async (_input, context) => {
      administering(context);
      return hold.report() ?? null;
    },
  }, {
    definition: operationsCapabilities.restoreRelease,
    run: async (input, context) => hold.release((input as { id: string }).id, context),
  }, {
    definition: operationsCapabilities.journalCheck,
    run: async (_input, context) => {
      administering(context);
      if (!journal) return { readable: false, entries: 0, problems: [] };
      return journal.check();
    },
  }];
}
