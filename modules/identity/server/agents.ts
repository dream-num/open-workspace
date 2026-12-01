import { randomUUID } from "node:crypto";
import { WorkspaceError } from "@open-workspace/core/errors";
import { agentLabel, type AgentAccount, type AgentAccounts } from "@open-workspace/server-core/agents";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { AccountsRepository, StoredAgentAccount } from "./repository.ts";

/*
 * People's Workspace Agents as accounts (WA1, decision 0032). An agent's account is made at its person's first use and
 * bound to them for good: no other person is ever its person, and a person has one in each organization. It has no
 * password, no identity a provider vouches for and no session, so `identify` never answers with it: it acts only through
 * the workspace's own runs, which name it on the actor they act for (`Actor.agent`).
 *
 * Whether it may act is read at every question, never kept: it is active while its person is an active member of the
 * organization, so a person who is removed or suspended takes their agent with them at once (WAT-09). Its person may
 * pause it (AGP-041): the account says since when, and whoever runs the agent holds it to that.
 */

export const AGENT_NAME_LIMIT = 40;

/** The accounts as this module itself uses them: with the pause only an agent's person sets, in My agents. */
export interface OwnAgentAccounts extends AgentAccounts {
  /** Pauses or resumes the person's agent; answers the agent, or nothing when they have none. */
  pause(workspace: string, person: string, paused: boolean): Promise<AgentAccount | undefined>;
}

export function agentAccounts(repository: AccountsRepository, memberships: Memberships | undefined, now: () => number = Date.now): OwnAgentAccounts {
  const member = async (workspace: string, person: string) => !memberships || (await memberships.of(person)).some((entry) => entry.id === workspace);
  const view = async (stored: StoredAgentAccount): Promise<AgentAccount> => ({
    id: stored.id, workspace: stored.workspace, person: stored.person, name: stored.name, label: agentLabel(stored.name, stored.personName ?? stored.person),
    active: await member(stored.workspace, stored.person), createdAt: stored.createdAt, ...(stored.pausedAt !== undefined ? { pausedAt: stored.pausedAt } : {}),
  });
  async function checkName(workspace: string, name: string) {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > AGENT_NAME_LIMIT) throw new WorkspaceError("invalid_input", `An agent's name is 1 to ${AGENT_NAME_LIMIT} characters.`);
    if (await repository.memberNamed(workspace, trimmed)) throw new WorkspaceError("conflict", `${trimmed} is the name of a member of this organization; an agent takes a name of its own.`);
    return trimmed;
  }
  const service: OwnAgentAccounts = {
    async open(workspace, person, name) {
      const found = await repository.agentAccountOf(workspace, person.id);
      if (found) return view(found);
      if (!await member(workspace, person.id)) throw new WorkspaceError("forbidden", "Only a member of the organization has an agent in it.");
      const at = now();
      const made: StoredAgentAccount = { workspace, id: `agent-${randomUUID()}`, person: person.id, name: await checkName(workspace, name), personName: person.name, createdAt: at, updatedAt: at };
      // Two first uses at once make one account: the second finds the first's.
      if (!await repository.putAgentAccount(made)) {
        const other = await repository.agentAccountOf(workspace, person.id);
        if (!other) throw new WorkspaceError("conflict", "The agent's account could not be made. Try again.");
        return view(other);
      }
      return view(made);
    },
    async of(workspace, id) {
      const found = await repository.agentAccount(workspace, id);
      return found && view(found);
    },
    async forPerson(workspace, person) {
      const found = await repository.agentAccountOf(workspace, person);
      return found && view(found);
    },
    async rename(workspace, id, name, commit = write => write()) {
      const found = await repository.agentAccount(workspace, id);
      if (!found) throw new WorkspaceError("not_found", "There is no such agent in this organization.");
      const renamed = { ...found, name: await checkName(workspace, name), updatedAt: now() };
      await commit(async () => {
        if (!await repository.putAgentAccount(renamed)) throw new WorkspaceError("conflict", "The agent changed meanwhile. Try again.");
      });
      return view(renamed);
    },
    async pause(workspace, person, paused) {
      const at = now();
      await repository.pauseAgentAccount(workspace, person, paused ? at : undefined, at);
      const found = await repository.agentAccountOf(workspace, person);
      return found && view(found);
    },
    isMemberName: (workspace, name) => repository.memberNamed(workspace, name.trim()),
    async list(workspace) {
      return Promise.all((await repository.agentAccounts(workspace)).map(view));
    },
    async people(workspace, ids) {
      const found: { id: string; name: string }[] = [];
      for (const id of new Set(ids)) {
        const account = await repository.agentAccount(workspace, id);
        if (account) found.push({ id, name: agentLabel(account.name, account.personName ?? account.person) });
      }
      return found;
    },
  };
  return service;
}
