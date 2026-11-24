import { token } from "@open-workspace/server-core/module";
import type { MigrationFinding } from "./repository.ts";

/*
 * What carries an organization's data from one region to another (GLB-058). The region module plans a move, checks
 * it, freezes the organization, switches its assignment and looks after the old copies; reaching the other region's
 * stores is not its to do. Whoever runs more than one region provides this: the cells of N9, each a cluster with a
 * database, an object store and indexes of its own (docs/design/cluster.md). A deployment of one region has none,
 * and a plan made there says so instead of pretending.
 *
 * Every call may be made again after a failure or a restart, with the same move: none may do twice what it did once.
 */

export interface RegionMove { id: string; workspace: string; source: string; target: string }

export interface RegionTransport {
  /**
   * Looks at both sides without changing anything: whether the target can take the organization (its database,
   * objects, indexes and backups), what stands in the way, and what there is to move, counted by kind.
   */
  inspect(move: RegionMove): Promise<{ findings: MigrationFinding[]; inventory: { kind: string; items: number }[] }>;
  /**
   * Copies the next part and answers where it stands, to be handed back with the next call. `final` is asked once
   * nothing of the organization is written any more: what changed since the first pass is copied then.
   */
  copy(move: RegionMove, checkpoint: unknown, options: { final: boolean; signal: AbortSignal }): Promise<{ done: boolean; checkpoint: unknown; copied: Record<string, number> }>;
  /** Marks the source as it is now that writing has stopped, and names the mark: what a switch taken back returns to. */
  freeze(move: RegionMove): Promise<{ id: string }>;
  /** Compares the target with the source at the mark, and asks the target whether it answers for the organization. */
  verify(move: RegionMove): Promise<MigrationFinding[]>;
  /** Removes what a move that did not complete left at the target. */
  discard(move: RegionMove): Promise<void>;
  /** Removes the copies left at the source, once they have been kept as long as the move said. */
  removeOldCopies(move: RegionMove): Promise<void>;
}

export const REGION_TRANSPORT = token<RegionTransport>("region.transport", "what carries an organization's data from one region to another");
