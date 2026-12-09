import type { AgentFace } from "@open-workspace/core/agent-face";
import { token } from "./module.ts";

/*
 * The directory every app finds people in (PE1; PEO-001, decision 0030). The organization module keeps it and decides
 * who may find whom. Two things it cannot know itself are asked of the modules that keep them, through this port:
 *
 * - whom a guest shares a place with: a conversation (Chat), a document (Drive), a to-do (to-dos). A guest, and a
 *   service account standing as one, finds only those people (PAT-02, PAT-08). Without any module answering, a guest
 *   finds nobody but themselves: the rule fails closed.
 * - the members' agents (decision 0032), kept by Copilot once its person has one.
 *
 * A module names `DIRECTORY` under `optional` and registers what it answers while it starts, as resolvers register
 * with the authorization service. The directory never reads another module's store.
 */

/** A module's places people share. */
export interface SharedPlaces {
  /** The module that answers, for the reasons the server gives. */
  module: string;
  /**
   * The people `userId` shares at least one place with in `workspace`, by user id: the other members of the
   * conversations they are in, the people the documents shared with them are shared with, a to-do's related members.
   */
  peopleSharedWith(workspace: string, userId: string): Promise<string[]>;
}

/** A member's Workspace Agent as the directory lists it. */
export interface DirectoryAgent { id: string; name: string; picture?: string; of: string; face?: AgentFace }

/** The members' agents. */
export interface AgentSource {
  module: string;
  /** The agents of an organization's members; only those of `of` when it is given. */
  agents(workspace: string, of?: string[]): Promise<DirectoryAgent[]>;
}

export interface Directory {
  registerPlaces(source: SharedPlaces): void;
  registerAgents(source: AgentSource): void;
}

/** The organization module provides it. */
export const DIRECTORY = token<Directory>("workspace.directory", "the directory people are found in, and the places they share");
