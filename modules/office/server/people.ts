import type { LocalizationContext } from "@open-workspace/core/localization";
import type { AgentAccounts } from "@open-workspace/server-core/agents";
import type { Caller } from "@open-workspace/server-core/documents";
import type { Memberships, Person } from "@open-workspace/server-core/memberships";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";

/*
 * Who the editors name beside a version, a comment and a cursor (K6, AGT-25, decisions 0056 & 0099).
 *
 * Authorization in collaboration always evaluates against `ctx.customData.context` (the human actor's
 * live permissions narrowed by policy and delegation grants). Changeset `userID` records distinct
 * attribution so Univer Edit History separates human edits from:
 *   1. Organization service accounts -> "{name} (app)"
 *   2. Personal Workspace Agents (`agent-<id>`) -> "{Mochi · Ada's agent} (AI)"
 *   3. Delegated external apps (`delegated:<user>:<app>`) -> "{Ada} via {Claude Code} (AI)"
 */

const DELEGATED_PREFIX = "delegated:";

const appMarks: Record<string, string> = {
  "en-US": "{name} (app)",
  "zh-CN": "{name}（应用）",
};

const agentMarks: Record<string, string> = {
  "en-US": "{name} (AI)",
  "zh-CN": "{name}（AI）",
};

const delegatedMarks: Record<string, string> = {
  "en-US": "{person} via {app} (AI)",
  "zh-CN": "{person}（经由 {app}）",
};

function uiLanguage(localization?: Pick<LocalizationContext, "uiLocale">): "zh-CN" | "en-US" {
  return localization?.uiLocale?.toLowerCase().startsWith("zh") ? "zh-CN" : "en-US";
}

/** A service account's name as the editors show it, marked as an app in the reader's language. */
export function appName(name: string, localization?: Pick<LocalizationContext, "uiLocale">): string {
  return appMarks[uiLanguage(localization)].replace("{name}", name);
}

/** A personal Workspace Agent's display name in Univer history and comments. */
export function agentDisplayName(name: string, localization?: Pick<LocalizationContext, "uiLocale">): string {
  return agentMarks[uiLanguage(localization)].replace("{name}", name);
}

/** A delegated external app's attribution on behalf of its human caller. */
export function delegatedDisplayName(
  person: string,
  app: string,
  localization?: Pick<LocalizationContext, "uiLocale">,
): string {
  return delegatedMarks[uiLanguage(localization)]
    .replace("{person}", person)
    .replace("{app}", app);
}

/**
 * Distinct Univer changeset author ID for history/comment attribution while keeping live authorization
 * bound strictly to `caller.context` (human rights + agent limits + delegation grants, ADR 0117).
 */
export function collaborationAuthorId(caller: Caller): string {
  const ctx = caller.context;
  if (ctx?.actor.agent?.id) {
    return ctx.actor.agent.id;
  }
  if (ctx?.delegation && ctx.actor.kind === "person") {
    const label = (ctx.delegation.name || ctx.delegation.client || "app").trim().slice(0, 64);
    return `${DELEGATED_PREFIX}${encodeURIComponent(caller.user)}:${encodeURIComponent(label)}`;
  }
  return caller.user;
}

/** Parses a synthetic delegated-app author ID back into its owning human ID and app display label. */
export function parseDelegatedAuthorId(authorId: string): { userId: string; appName: string } | undefined {
  if (!authorId.startsWith(DELEGATED_PREFIX)) return undefined;
  const rest = authorId.slice(DELEGATED_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep >= rest.length - 1) return undefined;
  try {
    const userId = decodeURIComponent(rest.slice(0, sep));
    const appLabel = decodeURIComponent(rest.slice(sep + 1));
    if (!userId || !appLabel) return undefined;
    return { userId, appName: appLabel };
  } catch {
    return undefined;
  }
}

/**
 * Resolves people, service accounts, personal Workspace Agents, and delegated external app authors
 * within one organization for Univer Edit History, comments, and cursors.
 */
export function peopleOf(
  memberships: Memberships | undefined,
  serviceAccounts: ServiceAccounts | undefined,
  agentAccounts?: AgentAccounts | (() => AgentAccounts | undefined),
) {
  const resolveAgents = () => (typeof agentAccounts === "function" ? agentAccounts() : agentAccounts);

  return async (workspace: string, ids: string[], localization?: Pick<LocalizationContext, "uiLocale">): Promise<Person[]> => {
    if (!ids.length) return [];
    const delegatedMap = new Map<string, { userId: string; appName: string }>();
    const directIds: string[] = [];
    const ownerIds = new Set<string>();

    for (const id of ids) {
      const parsed = parseDelegatedAuthorId(id);
      if (parsed) {
        delegatedMap.set(id, parsed);
        ownerIds.add(parsed.userId);
      } else {
        directIds.push(id);
      }
    }

    const memberQuery = [...new Set([...directIds, ...ownerIds])];
    const people = memberships && memberQuery.length ? await memberships.people(workspace, memberQuery) : [];
    const peopleById = new Map(people.map((person) => [person.id, person]));
    const resolved: Person[] = [];
    const named = new Set<string>();

    for (const id of directIds) {
      const person = peopleById.get(id);
      if (person && !named.has(id)) {
        resolved.push(person);
        named.add(id);
      }
    }

    const restAfterMembers = directIds.filter((id) => !named.has(id));
    if (serviceAccounts && restAfterMembers.length) {
      const accounts = await serviceAccounts.people(workspace, restAfterMembers).catch(() => []);
      for (const account of accounts) {
        if (!named.has(account.id)) {
          resolved.push({ id: account.id, name: appName(account.name, localization) });
          named.add(account.id);
        }
      }
    }

    const restAfterServices = directIds.filter((id) => !named.has(id));
    const agents = resolveAgents();
    if (agents && restAfterServices.length) {
      const foundAgents = await agents.people(workspace, restAfterServices).catch(() => []);
      for (const agent of foundAgents) {
        if (!named.has(agent.id)) {
          resolved.push({
            id: agent.id,
            name: agentDisplayName(agent.name, localization),
            ...(agent.picture ? { picture: agent.picture } : {}),
          });
          named.add(agent.id);
        }
      }
    }

    for (const [syntheticId, parsed] of delegatedMap) {
      const owner = peopleById.get(parsed.userId);
      const ownerName = owner?.name ?? parsed.userId;
      resolved.push({
        id: syntheticId,
        name: delegatedDisplayName(ownerName, parsed.appName, localization),
        ...(owner?.picture ? { picture: owner.picture } : {}),
      });
    }

    return resolved;
  };
}
