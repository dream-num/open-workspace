import { createHash } from "node:crypto";
import { redactSearchQuery } from "@open-workspace/core/audit-families";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { confirmedSpeechType, knowledgeExpertiseCapabilities, speakerRelation, type EntityNeighbourhood, type KnowledgeContribution, type KnowledgeContributions } from "@open-workspace/core/knowledge";
import { noteAudit } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { knowledgeGraph } from "./graph.ts";
import { entityOf } from "./ontology.ts";
import type { KnowledgeRepository } from "./repository.ts";
import { indexWords, type knowledgeService } from "./service.ts";

export const knowledgeProfile = "knowledge.profile";
const roles: KnowledgeContribution["role"][] = ["authorOf", "owns", "assignedTo", "memberOf", speakerRelation];
const missing = () => new WorkspaceError("not_found", "This contribution is unavailable.");
const empty = (): KnowledgeContributions => ({ enabled: false, entries: [] });

export function expertiseCapabilities(graph: ReturnType<typeof knowledgeGraph>, index: ReturnType<typeof knowledgeService>, store: KnowledgeRepository,
  members: Memberships | undefined, events: Events, enabled: (workspace: string) => Promise<boolean>, own: (context: ExecutionContext) => Promise<boolean>): Capability[] {
  async function entries(page: EntityNeighbourhood, context: ExecutionContext) {
    const entities = new Map([page.entity, ...page.entities].map(entity => [entity.id, entity]));
    const results: KnowledgeContribution[] = [];
    for (const edge of page.relations) {
      const role = roles.find(kind => kind === edge.type);
      if (!role) continue;
      const person = entities.get(role === "assignedTo" ? edge.to : edge.from);
      const work = entities.get(role === "assignedTo" ? edge.from : edge.to);
      if (!work?.resource || person?.type !== "Person" || !person.principal || role === "memberOf" && work.type !== "Project") continue;
      let source = edge.sources.find(item => item.passage && item.resource.type === work.resource?.type && item.resource.id === work.resource.id);
      if (!source) continue;
      if (work.type === "Message") {
        // A private conversation may have an authorOf fact. Only a manager-approved space with a live model topic can contribute to expertise.
        const topics = await graph.related({ id: work.id, relations: ["about"], limit: 1 }, context);
        const observation = topics.relations.flatMap(relation => relation.sources).find(s => s.origin === "model" && s.passage);
        if (!observation) continue;
        source = observation;
      }
      results.push({ role, relation: edge.id, person: { id: person.principal, name: person.name ?? person.principal }, subject: work.name ?? work.type, source });
    }
    return results;
  }
  async function disclosed(candidates: KnowledgeContribution[], context: ExecutionContext, mine: boolean) {
    const ordered = [...new Map(candidates.map(entry => [entry.relation, entry])).values()];
    const hidden = new Set(await store.hiddenContributions(context.workspace, ordered.map(e => e.relation)));
    const currentMembers = await members?.roles?.(context.workspace, [...new Set(ordered.map(e => e.person.id))]);
    const verified: KnowledgeContribution[] = [];
    for (const entry of ordered) {
      if ((mine ? entry.person.id !== context.actor.id : hidden.has(entry.relation)) || currentMembers && (!currentMembers.has(entry.person.id) || currentMembers.get(entry.person.id) === "guest")) continue;
      const evidence = entry.source.passage;
      if (!evidence) continue;
      try {
        const latest = await index.get(evidence.id, context);
        if (evidence.revision && evidence.revision !== latest.revision) continue;
      } catch (error) {
        if (isWorkspaceError(error) && ["not_found", "forbidden"].includes(error.code)) continue;
        throw error;
      }
      verified.push(mine ? { ...entry, hidden: hidden.has(entry.relation) } : entry);
    }
    return verified;
  }
  const myPage = async (context: ExecutionContext, cursor?: string) => {
    try {
      const page = await graph.related({ type: "Person", principal: context.actor.id, relations: roles, cursor, limit: 30 }, context);
      return { entries: await entries(page, context), nextCursor: page.nextCursor };
    } catch (error) {
      if (isWorkspaceError(error) && error.code === "not_found") return { entries: [] };
      throw error;
    }
  };
  const search: Capability<{ query: string }> = { definition: knowledgeExpertiseCapabilities.search, async run(input, context) {
    const recordSearch = (resultCount: number) => {
      const { queryPreview, redacted } = redactSearchQuery(input.query);
      noteAudit(context, {
        service: "knowledge",
        search: {
          queryPreview,
          queryHash: createHash("sha256").update(input.query).digest("hex"),
          redacted,
          scope: ["expertise"],
          resultCount,
        },
      });
    };
    if (!await enabled(context.workspace)) {
      recordSearch(0);
      return empty();
    }
    const candidates: KnowledgeContribution[] = [], seen = new Set<string>();
    const words = new Set(indexWords(input.query, context.localization?.uiLocale ?? "und"));
    let cursor: string | undefined;
    do {
      const hits = await index.search({ query: input.query, cursor, limit: 20 }, context);
      for (const entity of await store.entitiesOf(context.workspace, hits.passages.map(p => p.resource))) {
        if (seen.has(entity.id)) continue;
        if (entity.type === confirmedSpeechType) {
          // Another point in these minutes can match the query. Only recommend people whose own cited words also match.
          if (!entity.passage || !indexWords(entity.quote ?? "", context.localization?.uiLocale ?? "und").some(word => words.has(word))) continue;
        } else if (!["Document", "Message", "Todo", "ActionItem", "Project"].includes(entity.type)) continue;
        seen.add(entity.id);
        try {
          candidates.push(...await entries(await graph.related({ id: entity.id, relations: roles, limit: 50 }, context), context));
        } catch (error) {
          if (!isWorkspaceError(error) || error.code !== "not_found") throw error;
        }
      }
      cursor = hits.nextCursor;
      const visible = await disclosed(candidates, context, false);
      if (visible.length >= 20 || !cursor) {
        if (!await enabled(context.workspace)) {
          recordSearch(0);
          return empty();
        }
        const results = visible.slice(0, 20);
        recordSearch(results.length);
        return { enabled: true, entries: results };
      }
    } while (cursor);
    recordSearch(0);
    return { enabled: true, entries: [] };
  } };
  const mine: Capability<{ cursor?: string }> = { definition: knowledgeExpertiseCapabilities.mine, async run({ cursor }, context) {
    if (!await own(context)) throw missing();
    if (!await enabled(context.workspace)) return empty();
    const page = await myPage(context, cursor);
    return { enabled: true, entries: await disclosed(page.entries, context, true), ...(page.nextCursor && { nextCursor: page.nextCursor }) };
  } };
  const correct: Capability<{ relation: string; hidden: boolean }> = { definition: knowledgeExpertiseCapabilities.correct, async run({ relation, hidden }, context) {
    if (context.actor.agent || context.delegation || !await own(context)) throw missing();
    if (!await enabled(context.workspace)) throw missing();
    let cursor: string | undefined;
    do {
      const page = await myPage(context, cursor);
      if ((await disclosed(page.entries.filter(e => e.relation === relation), context, true)).length) {
        const person = entityOf(context.workspace, "Person", { principal: context.actor.id });
        await store.setContribution(context.workspace, context.actor.id, person.id, relation, hidden, () =>
          events.publish(context, "knowledge.expertise.changed", { hidden }, { subject: context.actor.id }).then(() => undefined));
        return { hidden };
      }
      cursor = page.nextCursor;
    } while (cursor);
    throw missing();
  } };
  return [search, mine, correct] as Capability[];
}
