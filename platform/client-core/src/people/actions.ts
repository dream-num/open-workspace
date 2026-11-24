import type { ComponentType } from "react";
import type { DirectoryCard } from "@open-workspace/core/people";

/*
 * The actions installed apps put on the person card and the group card (PEO-002, PEO-009): message, mail, meet,
 * schedule, see files shared with me; for a group, message its members, mail it, invite it. Each app registers its own,
 * so an app that is not installed or not allowed adds none. Kept apart from both cards so that each reads it.
 */

/** An action an app puts on the card. */
export interface PersonAction {
  id: string;
  /** The label, a message id of the app's catalog. */
  label: string;
  icon?: ComponentType<{ size?: number }>;
  /** Whether it applies to this entry: a person, a group, an agent. A person only, when absent. */
  applies?(entry: DirectoryCard): boolean;
  run(entry: DirectoryCard): void;
}

const actions = new Map<string, PersonAction>();
/** Called by an app's manifest: puts its action on every card it applies to. */
export function registerPersonAction(action: PersonAction) { actions.set(action.id, action); }
export const personActions = (entry: DirectoryCard) => [...actions.values()].filter((action) => action.applies?.(entry) ?? entry.kind === "person");
