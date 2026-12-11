import { agentPersonas } from "@open-workspace/core/agent-face";
import { AUDIENCE_DEFAULTS } from "@open-workspace/core/audience";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { knowledgeAnswerUse, type KnowledgeAnswer, type KnowledgePassage, type KnowledgeSearchInput, type KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import { readableNow, type AudienceReader, type Audiences } from "@open-workspace/server-core/audiences";
import type { AudienceAnswers, AudienceChecked } from "@open-workspace/server-core/knowledge";
import type { ModelService } from "@open-workspace/server-core/models";
import { instructions, named, output, PASSAGES } from "./answer.ts";

/*
 * Passages for the audience of a shared place (AX2; requirements-agent-host, AGH-010; docs/design/agent-host.md,
 * section 9). An answer given where others hear or read it rests on passages, so the index says, for one person
 * present, which passages they may read now. It decides nothing itself: each passage is asked of the module that owns
 * its source, with the question every search result is checked with (`readableRevisions`), so a message is readable
 * only to who reads it in Chat at that moment and a file only to who may open it in Drive.
 *
 * Personal products, including centrally indexed tasks, calendar entries and contacts, are never
 * readable to an audience (AGH-012).
 */

/** A passage as a source an audience is asked about: `knowledge.passage`, the kind `knowledge.passage.get` reads. */
export const PASSAGE = "knowledge.passage";
export const passageRef = (passage: Pick<KnowledgePassage, "id" | "resource">): ResourceRef => ({ workspace: passage.resource.workspace, type: PASSAGE, id: passage.id });

export function passageReader(
  passages: (workspace: string, ids: string[]) => Promise<KnowledgePassage[]>,
  visible: (context: ExecutionContext, candidates: KnowledgePassage[], additional?: undefined, mode?: "candidate") => Promise<Set<string>>,
  enabled: (workspace: string) => Promise<boolean>,
): AudienceReader {
  return {
    type: PASSAGE,
    async reads(context, resources, mode) {
      const mine = (resource: ResourceRef) => resource.type === PASSAGE && resource.workspace === context.workspace && resource.source === undefined;
      const ids = [...new Set(resources.filter(mine).map((resource) => resource.id))];
      if (!ids.length || !await enabled(context.workspace)) return resources.map(() => false);
      const allowed = await visible(context, await passages(context.workspace, ids), undefined, mode);
      return resources.map((resource) => mine(resource) && allowed.has(resource.id));
    },
  };
}

/*
 * Answers for a shared place (AUDIENCE_ANSWERS). The reader is the agent's person: the question is searched as they
 * would search it, in the index alone, so what they may not read is never a candidate, and what is theirs alone, in
 * their own products, is never asked for. Of what was found, the top candidates are asked of the audience in the
 * sources' cheaper mode, the ones kept are given the full check, and only those reach a model. The audience is read
 * again, and every source asked about again, before the model is sent anything and before the answer is returned.
 */

/** The model is also told where its answer goes, after the instructions a single reader's answer has. */
const shared = "Your answer is given where several people hear or read it. Answer only from the passages; when they do not answer the question, say so by `found`, and never say what else you might know.";

interface Index {
  search(input: KnowledgeSearchInput, context: ExecutionContext): Promise<KnowledgeSearchPage>;
  get(id: string, context: ExecutionContext): Promise<KnowledgePassage>;
  shareable?(passage: KnowledgePassage): boolean;
  expand?(input: KnowledgeSearchInput, context: ExecutionContext, seeds: KnowledgePassage[],
    common: (resources: ResourceRef[]) => Promise<Set<string>>): Promise<KnowledgePassage[]>;
  visible?(context: ExecutionContext, candidates: KnowledgePassage[], additional?: undefined, mode?: "candidate"): Promise<Set<string>>;
}

export function audienceAnswers(index: Index, audiences: Audiences, models: ModelService | undefined, available: (reader: ExecutionContext) => Promise<void>): AudienceAnswers {
  const nothing = (withheld = false, revision?: string): AudienceChecked & { passages: KnowledgePassage[] } => ({ passages: [], checked: [], withheld, ...(revision ? { revision } : {}) });

  /** The passages among these that everyone present may read, in their order, at most `limit`. */
  async function cut(found: KnowledgePassage[], place: ResourceRef, limit: number) {
    const audience = await audiences.of(place);
    // A place nobody answers for, or that is gone: there is nobody to answer to.
    if (!audience) return nothing();
    if (!found.length) return nothing(false, audience.revision);
    const candidates = found.slice(0, AUDIENCE_DEFAULTS.candidates);
    const early = await audiences.readable(audience, candidates.map(passageRef), "candidate");
    const kept = candidates.filter((_passage, position) => early[position].readable).slice(0, limit);
    // Whatever is used is given the full check.
    const full = kept.length ? await audiences.readable(audience, kept.map(passageRef)) : [];
    const passages = kept.filter((_passage, position) => full[position].readable);
    return {
      passages, checked: passages.map(passageRef), revision: audience.revision,
      withheld: early.some((verdict) => !verdict.readable) || full.some((verdict) => !verdict.readable),
    };
  }

  async function search(input: KnowledgeSearchInput, reader: ExecutionContext, place: ResourceRef) {
    if (place.workspace !== reader.workspace || place.source) throw new WorkspaceError("invalid_input", "The place must belong to this organization.");
    await available(reader);
    const { cursor: _cursor, limit = 20, ...query } = input;
    // The index alone: a person's own products answer that person and nobody else (AGH-012).
    const page = await index.search({ ...query, limit: AUDIENCE_DEFAULTS.candidates }, reader);
    const most = Math.min(limit, AUDIENCE_DEFAULTS.candidates);
    const seeds = await cut(page.passages, place, most);
    if (!index.expand || !query.expandEntities || query.asOf !== undefined || query.knownAt !== undefined ||
      !seeds.passages.length || seeds.passages.length >= most || !seeds.revision) return seeds;
    const audience = await audiences.of(place);
    if (!audience || audience.revision !== seeds.revision) return nothing(true);
    const clues = await index.expand(query, reader, seeds.passages, async refs => {
      const permitted = new Set<string>();
      for (let at = 0; at < refs.length; at += AUDIENCE_DEFAULTS.candidates) {
        const batch = refs.slice(at, at + AUDIENCE_DEFAULTS.candidates);
        const verdicts = await audiences.readable(audience, batch);
        for (const [i, ref] of batch.entries()) {
          if (verdicts[i]?.readable) permitted.add(JSON.stringify([ref.type, ref.id, ref.source?.connection, ref.source?.id]));
        }
      }
      return permitted;
    });
    const result = await cut([...seeds.passages, ...clues], place, most);
    if (result.revision !== seeds.revision) return nothing(true);
    return { ...result, withheld: result.withheld || seeds.withheld };
  }

  /** Whether the sources are as they were chosen: each still at its revision for the reader, and readable by everyone present now. */
  async function still(passages: KnowledgePassage[], reader: ExecutionContext, place: ResourceRef) {
    for (const passage of passages) {
      const current = await index.get(passage.id, reader).catch((error: unknown) => {
        if (isWorkspaceError(error) && ["not_found", "forbidden", "not_enabled"].includes(error.code)) return undefined;
        throw error;
      });
      if (current?.revision !== passage.revision) return undefined;
    }
    const now = await readableNow(audiences, place, passages.map(passageRef));
    return now.all ? now.revision : undefined;
  }

  /** Passages among `found` that `partner` may also read right now, keeping their order (MA6; AGH-154, HAT-50). */
  async function filterForPartner(found: KnowledgePassage[], partner: ExecutionContext, limit: number): Promise<{ passages: KnowledgePassage[]; withheld: boolean }> {
    if (!found.length) return { passages: [], withheld: false };
    const candidates = found.slice(0, AUDIENCE_DEFAULTS.candidates);
    if (index.visible) {
      const early = await index.visible(partner, candidates, undefined, "candidate");
      const kept = candidates.filter((passage) => early.has(passage.id)).slice(0, limit);
      const full = kept.length ? await index.visible(partner, kept) : new Set<string>();
      const passages = kept.filter((passage) => full.has(passage.id));
      return { passages, withheld: early.size < candidates.length || full.size < kept.length };
    }
    const passages: KnowledgePassage[] = [];
    let withheld = false;
    for (const candidate of candidates) {
      const seen = await index.get(candidate.id, partner).catch((error: unknown) => {
        if (isWorkspaceError(error) && ["not_found", "forbidden", "not_enabled"].includes(error.code)) return undefined;
        throw error;
      });
      if (seen && seen.revision === candidate.revision) {
        if (passages.length < limit) passages.push(candidate);
      } else {
        withheld = true;
      }
    }
    return { passages, withheld };
  }

  /** Whether both `reader` and `partner` still read every passage at the chosen revision. */
  async function stillBetween(passages: KnowledgePassage[], reader: ExecutionContext, partner: ExecutionContext): Promise<boolean> {
    for (const passage of passages) {
      const [asReader, asPartner] = await Promise.all([
        index.get(passage.id, reader).catch((error: unknown) => {
          if (isWorkspaceError(error) && ["not_found", "forbidden", "not_enabled"].includes(error.code)) return undefined;
          throw error;
        }),
        index.get(passage.id, partner).catch((error: unknown) => {
          if (isWorkspaceError(error) && ["not_found", "forbidden", "not_enabled"].includes(error.code)) return undefined;
          throw error;
        }),
      ]);
      if (asReader?.revision !== passage.revision || asPartner?.revision !== passage.revision) return false;
    }
    return true;
  }

  async function searchBetween(input: KnowledgeSearchInput, reader: ExecutionContext, partner: ExecutionContext): Promise<{ passages: KnowledgePassage[]; withheld: boolean }> {
    if (partner.workspace !== reader.workspace) throw new WorkspaceError("invalid_input", "Both participants must belong to this organization.");
    await available(reader);
    const { cursor: _cursor, limit = 20, ...query } = input;
    // Search in the content index alone as `reader` (the agent's person), then intersect with `partner` (AGH-154).
    const page = await index.search({ ...query, limit: AUDIENCE_DEFAULTS.candidates }, reader);
    return filterForPartner(page.passages, partner, Math.min(limit, AUDIENCE_DEFAULTS.candidates));
  }

  async function answerBetween(input: Parameters<NonNullable<AudienceAnswers["answerBetween"]>>[0], reader: ExecutionContext, partner: ExecutionContext, options?: { signal?: AbortSignal; persona?: import("@open-workspace/core/agent-face").AgentPersona }): Promise<KnowledgeAnswer & { withheld: boolean }> {
    if (partner.workspace !== reader.workspace) throw new WorkspaceError("invalid_input", "Both participants must belong to this organization.");
    const { question, evidence, limit = PASSAGES, ...filters } = input;
    const most = Math.min(limit, 20);
    if (!models) throw new WorkspaceError("not_enabled", "Answers need the AI models service, which this server does not have.");
    const ready = await models.available(knowledgeAnswerUse, reader);
    if (ready.state !== "ready") throw new WorkspaceError("not_enabled", ready.reason ?? "Knowledge answers are unavailable.");
    let found: { passages: KnowledgePassage[]; withheld: boolean };
    if (evidence) {
      await available(reader);
      const pinned: KnowledgePassage[] = [];
      for (const ref of evidence.slice(0, most)) {
        const current = await index.get(ref.id, reader).catch(() => undefined);
        if (!current || current.revision !== ref.revision || ref.id.startsWith("source.") || index.shareable?.(current) === false) throw new WorkspaceError("precondition_failed", "The selected sources changed. Search again.");
        pinned.push(current);
      }
      found = await filterForPartner(pinned, partner, most);
    } else found = await searchBetween({ ...filters, query: question, limit: most }, reader, partner);
    if (!found.passages.length) return { found: false, sources: [], withheld: found.withheld };
    const { passages } = found;
    const persona = options?.persona;
    let changed = false;
    const result = await models.generate({
      use: knowledgeAnswerUse, output, signal: options?.signal,
      authorize: async () => {
        if (await stillBetween(passages, reader, partner)) return;
        changed = true;
        throw new WorkspaceError("forbidden", "A source changed or is no longer readable by both people. Ask again.");
      },
      messages: [
        { role: "system", content: [instructions, shared, ...(persona ? ["Writing style: " + agentPersonas[persona]] : [])].join("\n") },
        { role: "user", content: JSON.stringify({ question, passages: passages.map((passage, position) => ({ number: position + 1, text: passage.text })) }) },
      ],
    }, reader).catch((error: unknown) => {
      if (changed) return undefined;
      throw error;
    });
    if (!result || !await stillBetween(passages, reader, partner)) return { found: false, sources: [], withheld: true };
    const said = named(result.output, passages);
    if (!said.found) return { found: false, sources: [], withheld: found.withheld };
    return { ...said, withheld: false };
  }

  return {
    search,
    searchBetween,
    answerBetween,
    async answer(input, reader, place, options) {
      if (place.workspace !== reader.workspace || place.source) throw new WorkspaceError("invalid_input", "The place must belong to this organization.");
      const { question, evidence, limit = PASSAGES, ...filters } = input;
      const most = Math.min(limit, 20);
      // Where no model serves answers, the caller shows why, as for a single reader's answer.
      if (!models) throw new WorkspaceError("not_enabled", "Answers need the AI models service, which this server does not have.");
      const ready = await models.available(knowledgeAnswerUse, reader);
      if (ready.state !== "ready") throw new WorkspaceError("not_enabled", ready.reason ?? "Knowledge answers are unavailable.");
      let found: Awaited<ReturnType<typeof cut>>;
      if (evidence) {
        // Passages the asker pinned are read again as the reader, at the revision pinned, and then asked of the audience.
        await available(reader);
        const pinned: KnowledgePassage[] = [];
        for (const ref of evidence.slice(0, most)) {
          const current = await index.get(ref.id, reader).catch(() => undefined);
          if (!current || current.revision !== ref.revision || ref.id.startsWith("source.") || index.shareable?.(current) === false) throw new WorkspaceError("precondition_failed", "The selected sources changed. Search again.");
          pinned.push(current);
        }
        found = await cut(pinned, place, most);
      } else found = await search({ ...filters, query: question, limit: most }, reader, place);
      const none = (withheld: boolean, revision = found.revision): AudienceChecked & KnowledgeAnswer => ({ found: false, sources: [], checked: [], withheld, ...(revision ? { revision } : {}) });
      // Nothing that everyone present may read speaks of it: said without asking a model, which would only guess.
      if (!found.passages.length) return none(found.withheld);
      const { passages } = found;
      const persona = options?.persona;
      let changed = false;
      const result = await models.generate({
        use: knowledgeAnswerUse, output, signal: options?.signal,
        // The model's queue may outlive a share, a revision or the room as it was: asked again before anything is sent.
        authorize: async () => {
          if (await still(passages, reader, place)) return;
          changed = true;
          throw new WorkspaceError("forbidden", "A source or the people present changed. Ask again.");
        },
        messages: [
          { role: "system", content: [instructions, shared, ...(persona ? ["Writing style: " + agentPersonas[persona]] : [])].join("\n") },
          { role: "user", content: JSON.stringify({ question, passages: passages.map((passage, position) => ({ number: position + 1, text: passage.text })) }) },
        ],
      }, reader).catch((error: unknown) => {
        if (changed) return undefined;
        throw error;
      });
      // Someone joined, or a source changed, while the answer was made: it is not given, and nothing of it is.
      if (!result) return none(true, undefined);
      const revision = await still(passages, reader, place);
      if (!revision) return none(true, undefined);
      const said: KnowledgeAnswer = named(result.output, passages);
      if (!said.found) return none(found.withheld, revision);
      return { ...said, checked: said.sources.map(passageRef), withheld: false, revision };
    },
  };
}
