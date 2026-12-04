import type { AgentRuleView } from "@open-workspace/core/agent-activity";
import type { AgentWorkNote, InsideAgentFeed } from "@open-workspace/server-core/agent-feed";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Requests } from "@open-workspace/server-core/requests";
import type { Policy } from "./policy.ts";
import type { CopilotRepository, StoredActivity } from "./repository.ts";
import type { Work } from "./work.ts";

/*
 * What Copilot tells My agents (AGP-040; decision 0069, item 7). The page is the identity module's and reads what
 * agents did from the audit record. Copilot adds what only it knows of a person's Workspace Agent: where its work on
 * its own stands, the rules in effect with who set and locked each (decision 0042, item 5), and its notes on its work:
 * why it started, the rule that asked or refused, the request of a proposal that waits, and what it decided without calling
 * anything. Identity asks when a person opens the page, and works without the answer; Copilot asks identity nothing.
 */

/** How many notes one question reads at most. */
const MOST = 500;

/**
 * The task a note belongs to, as the audit names the calls it is about: the chain it names, else that of the agent's
 * run, or the note alone when it belongs to none. A proposal and the act its approval runs share the chain it was
 * asked in.
 */
const taskOf = (entry: StoredActivity) => entry.chain ?? (entry.run && `copilot.run:${entry.run}`) ?? `copilot.note:${entry.id}`;

export function agentFeed(options: { repository: CopilotRepository; policy: Policy; work: Work; configuration: ConfigurationService; requests?: Pick<Requests, "standing"> }): InsideAgentFeed {
  const { policy, work, configuration, requests } = options;
  const { repository } = options;

  async function noteOf(entry: StoredActivity): Promise<AgentWorkNote> {
    const base = {
      id: entry.id, task: taskOf(entry), ...(entry.request ? { requestId: entry.request } : {}), at: entry.at, capability: entry.capability, title: entry.title,
      source: { kind: entry.source.kind, ...(entry.source.name ? { name: entry.source.name } : {}) },
      ...(entry.rule ? { rule: entry.rule } : {}), ...(entry.resource ? { resource: entry.resource } : {}), ...(entry.sources?.length ? { sources: entry.sources } : {}),
      ...(entry.skill ? { skill: entry.skill } : {}),
    };
    if (entry.outcome !== "proposed") return { ...base, outcome: entry.outcome, ...(entry.reason ? { reason: entry.reason } : {}) };
    // A proposal waits until its person decides its request or it lapses: the note says how it stands now. Once
    // approved, what its act did is a note of its own.
    const standing = entry.confirmation ? await requests?.standing(entry.confirmation).catch(() => undefined) : undefined;
    if (standing?.state === "waiting") return { ...base, outcome: "waiting", request: entry.confirmation!, ...(entry.reason ? { reason: entry.reason } : {}) };
    if (standing?.state === "approved") return { ...base, outcome: "done", request: entry.confirmation!, reason: "Its person approved it." };
    const answered = standing?.message ?? "The request is no longer kept.";
    return { ...base, outcome: "refused", ...(entry.confirmation ? { request: entry.confirmation } : {}), reason: answered };
  }

  return {
    async identity(workspace, person) {
      const agent = await repository.agent(workspace, person);
      return agent && { id: agent.id, name: agent.name, face: agent.face };
    },
    async work(context) {
      try {
        const { state, reason, agent } = await work.status(context);
        return { state, reason, agent: { id: agent.id, name: agent.name } };
      } catch {
        // Someone who never used the agent has none, and nothing is said of it.
        return undefined;
      }
    },
    async rules(context) {
      return (await policy.rules(context)).map((rule): AgentRuleView => ({
        key: rule.key, label: configuration.definition(rule.key)?.label ?? rule.key, value: rule.value, level: rule.level,
        ...(rule.locked ? { locked: { level: rule.locked.level, reason: rule.locked.reason } } : {}),
      }));
    },
    async notes(workspace, person, filter) {
      const limit = Math.min(filter.limit, MOST);
      // The notes of given tasks are looked for among the person's latest: a task older than those is said by the audit alone.
      const entries = await repository.activities(workspace, person, { ...(filter.before !== undefined ? { before: filter.before } : {}), limit: filter.tasks ? MOST : limit });
      const wanted = filter.tasks ? entries.filter((entry) => filter.tasks!.includes(taskOf(entry))) : entries;
      return Promise.all(wanted.slice(0, limit).map(noteOf));
    },
  };
}
