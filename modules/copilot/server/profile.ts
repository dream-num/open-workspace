import type { ConfigContext } from "@open-workspace/server-core/config/service";

/** Resolve profile settings at places derived from the authenticated workspace and member. */
export function agentProfilePlace(workspace: string, member?: string): ConfigContext {
  // Configuration addresses a personal value by its user key. Keep each workspace's profile in its own place.
  return { organization: workspace, ...(member === undefined ? {} : { user: JSON.stringify([workspace, member]) }) };
}
