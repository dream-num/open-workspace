import type { Scope } from "./api.ts";
import type { Channel } from "./capability.ts";
import type { LocalizationContext } from "./localization.ts";

/*
 * Who a piece of work is done for, and through what. It is built from a verified session or token for every
 * call and every task, and handed down; no service keeps a current user or a current workspace (DI-03).
 */

/** The one workspace of an installation until organizations come (W4). */
export const DEFAULT_WORKSPACE = "default";

export interface Actor {
  id: string;
  name: string;
  /** A person signs in; an agent is a program acting with an account of its own. */
  kind: "person" | "agent";
}

export interface ExecutionContext {
  workspace: string;
  actor: Actor;
  /** What the caller may do at all. Permission on a resource is decided per call (W5). */
  scopes: Scope[];
  /** The way in: a protocol, or the workspace's own page. */
  channel: Channel | "page";
  /** Ties together what one request caused: its log lines, its audit record, the events it sent. */
  requestId: string;
  /** Set when the work belongs to a long-running task. */
  taskId?: string;
  /**
   * The language, format region and time zone the work is done in (GLB-008). Resolved from the person's and the
   * organization's settings once those exist (G2); until then absent, and the product's defaults apply.
   */
  localization?: LocalizationContext;
}
