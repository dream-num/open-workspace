import type { ExecutionContext } from "@open-workspace/core/context";
import type { Instant } from "@open-workspace/core/localization";
import { token } from "./module.ts";

/*
 * Busy time kept by other modules than the calendar (decision 0029; CAL-023). A person's free and busy is the
 * calendar's answer, and some of what makes them busy is not an event: a to-do's planned block is the `todos`
 * module's. The calendar cannot read that module's tables, and the module does not know whose free and busy may be
 * read, so the calendar provides this registry and asks each source once it has decided that the caller may see a
 * person's free and busy. A source answers when, never what: no title, no source, no kind.
 *
 * A module names `BUSY_TIME` under `optional` and registers its source while it starts, as resolvers register with
 * the authorization service. Without the calendar nothing asks, and nothing is lost.
 */

/** A span of busy time, from an instant until another. */
export interface BusySpan { start: Instant; end: Instant }

/** One module's busy time. */
export interface BusySource {
  /** The module that answers, for the reasons the server gives when it fails. */
  module: string;
  /**
   * The spans these people are busy for between two instants, by person id, in no order. The caller has already been
   * allowed to see these people's free and busy; the source answers for each, without anything that says what.
   */
  busy(context: ExecutionContext, people: string[], range: { from: Instant; to: Instant; excludeOwnTask?: string }): Promise<Map<string, BusySpan[]>>;
}

export interface BusyTime {
  register(source: BusySource): void;
  /** Working openings on the caller's primary calendar, omitting only their named task while replanning it. */
  taskOpenings?(context: ExecutionContext, range: { from: number; to: number; zone: string; item: string; duration: number }): Promise<[number, number][] | undefined>;
}

/** The calendar module provides it. */
export const BUSY_TIME = token<BusyTime>("workspace.busy", "busy time other modules than the calendar keep, counted in free and busy");
