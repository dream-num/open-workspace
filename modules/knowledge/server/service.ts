import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { confirmedSpeechType, knowledgeEmbeddingUse, speakerRelation, type KnowledgePassage, type KnowledgeSearchInput, type KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import { entityOf, relationId } from "./ontology.ts";
import type { openSearch } from "./opensearch.ts";
import type { ModelService } from "@open-workspace/server-core/models";
import { passageVectors } from "./embeddings.ts";
import type { IndexedSource, SharedFileAccess } from "@open-workspace/server-core/knowledge";
import { RetryLater } from "@open-workspace/server-core/tasks";
import type { CandidateCursor, GraphFact, IndexCandidate, IndexedPassage, KnowledgeRepository } from "./repository.ts";

export function indexWords(text: string, language: string) {
  let segmenter: Intl.Segmenter;
  try { segmenter = new Intl.Segmenter(language, { granularity: "word" }); }
  catch { segmenter = new Intl.Segmenter("und", { granularity: "word" }); }
  const words: string[] = [];
  for (const part of segmenter.segment(text.normalize("NFKC"))) {
    if (part.isWordLike) words.push(part.segment.toLowerCase());
  }
  return words;
}

const keyOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const identityOf = (ref: ResourceRef) => [ref.workspace, ref.type, ref.id, ref.source?.connection, ref.source?.id];
export const passageId = (resource: ResourceRef, key: string) => keyOf([...identityOf(resource), key]);
const notFound = () => new WorkspaceError("not_found", "This passage is unavailable.");

interface SharedAnswerScope {
  resources: readonly ResourceRef[];
  passages?: SharedFileAccess["passages"];
  readable(resource: ResourceRef): Promise<boolean>;
  authorize(): Promise<void>;
}

/**
 * `entityVisible` refuses, for a search limited to an entity of the graph, an entity the caller may not see (graph.ts).
 */
export function knowledgeService(store: KnowledgeRepository, sources: ReadonlyMap<string, IndexedSource>, secret: () => Buffer, models?: ModelService,
  entityVisible?: (id: string, context: ExecutionContext) => Promise<void>, external?: Pick<ReturnType<typeof openSearch>, "ranker">) {
  /**
   * Indexes a resource as it is now. `facts` are what an event stated with this resource as their source (KG2): they
   * are kept only together with a current index of the resource, so a fact is never held for a source that is gone,
   * trashed or switched off, and they stay when the resource is indexed again.
   */
  async function index(resource: ResourceRef, context: ExecutionContext, signal?: AbortSignal, facts: GraphFact[] = []) {
    const source = sources.get(resource.type);
    if (!source) return;
    const generation = await store.begin(resource);
    const snapshot = await source.read(resource);
    if (!snapshot || !await store.enabled(resource.workspace, source.module, snapshot.places)) {
      await store.replace(resource, generation);
      return;
    }
    if (facts.some(fact => [fact.from, fact.to].some(end => end.resource && end.resource.workspace !== resource.workspace))) {
      throw new Error("A fact named a resource outside its source's organization.");
    }
    if (keyOf(identityOf(snapshot.resource)) !== keyOf(identityOf(resource)) || snapshot.places.some(p => p.workspace !== resource.workspace)) {
      throw new Error("A knowledge source returned passages for a different resource or organization.");
    }
    const passages: IndexedPassage[] = snapshot.passages.map(({ key, anchor, text, language }) => ({
      passage: { id: passageId(resource, key), resource, anchor, text, language, revision: snapshot.revision, updatedAt: snapshot.updatedAt },
      words: indexWords(text, language),
    }));
    if (models && (await models.available(knowledgeEmbeddingUse, context)).state === "ready") {
      const isCurrent = async () => {
        signal?.throwIfAborted();
        const latest = await source.read(resource);
        return latest?.revision === snapshot.revision && await store.enabled(resource.workspace, source.module, latest.places);
      };
      const authorize = async () => {
        if (!await isCurrent()) {
          throw new WorkspaceError("precondition_failed", "The source changed or its indexing permission ended.");
        }
      };
      for (let offset = 0; offset < passages.length; offset += 32) {
        const batch = passages.slice(offset, offset + 32);
        const vectors = await passageVectors(models, batch.map(entry => entry.passage.text), context, signal, authorize);
        vectors.forEach((vector, i) => { batch[i].vector = vector; });
      }
      if (!await isCurrent()) {
        // The source changed while its text was with the model. Its text is withdrawn until the newer change is
        // indexed; the facts it is the source of stay while it is still there to be read.
        const latest = await source.read(resource);
        const kept = latest && await store.enabled(resource.workspace, source.module, latest.places)
          ? await store.replace(resource, generation, { module: source.module, resource, places: latest.places, passages: [], facts })
          : await store.replace(resource, generation);
        if (!kept && facts.length) throw new RetryLater("A later change of the source is being indexed.", 250);
        return;
      }
    }
    signal?.throwIfAborted();
    const extractionRevision = snapshot.extraction && passages.length ? snapshot.revision : undefined;
    const citedFacts = snapshot.confirmedSpeech?.map(statement => {
      const passage = { id: passageId(resource, statement.passageKey), revision: snapshot.revision, anchor: statement.anchor };
      const from = entityOf(resource.workspace, "Person", { principal: statement.speaker });
      const to = { id: keyOf([confirmedSpeechType, identityOf(resource), statement.segmentId]), type: confirmedSpeechType,
        resource, passage: passage.id, quote: statement.text };
      return { id: relationId(resource.workspace, speakerRelation, from.id, to.id), type: speakerRelation, from, to, module: source.module,
        origin: "module" as const, evidence: { passage } };
    });
    const published = await store.replace(resource, generation, { module: source.module, resource, places: snapshot.places, passages, facts, citedFacts, extractionRevision });
    // A later reservation publishes the text, and knows nothing of these facts: they are handed over again.
    if (!published && facts.length) throw new RetryLater("A later change of the source is being indexed.", 250);
    if (published && extractionRevision !== undefined) return { resource, revision: extractionRevision };
  }

  async function visible(context: ExecutionContext, candidates: KnowledgePassage[], additional?: SharedAnswerScope["passages"]) {
    const groups = new Map<string, KnowledgePassage[]>();
    for (const p of candidates) {
      if (p.resource.workspace !== context.workspace) continue;
      const entries = groups.get(p.resource.type) ?? [];
      entries.push(p);
      groups.set(p.resource.type, entries);
    }
    const allowed = new Set<string>();
    for (const [type, entries] of groups) {
      const source = sources.get(type);
      if (!source) continue;
      const reader = additional?.type === type ? additional.reader : context;
      const revisions = await source.readableRevisions(reader, entries.map(p => p.resource));
      if (revisions.length !== entries.length) throw new Error("A knowledge source returned an incomplete access check.");
      entries.forEach((p, i) => { if (p.revision === revisions[i]) allowed.add(p.id); });
    }
    return allowed;
  }

  function signature(queryKey: string, payload: string) {
    return createHmac("sha256", secret()).update("knowledge.search v1\n" + queryKey + "\n" + payload).digest();
  }
  function resume(queryKey: string, token: string) {
    const bad = () => new WorkspaceError("invalid_input", "The search cursor does not belong to this query.");
    const [payload, tag, extra] = token.split(".");
    if (!payload || !tag || extra !== undefined) throw bad();
    const actual = Buffer.from(tag, "base64url"), wanted = signature(queryKey, payload);
    if (actual.length !== wanted.length || !timingSafeEqual(actual, wanted)) throw bad();
    const value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as CandidateCursor & { model: string };
    if (!Number.isFinite(value.score) || typeof value.id !== "string" || typeof value.model !== "string") throw bad();
    return value;
  }
  async function search(input: KnowledgeSearchInput, context: ExecutionContext, shared?: SharedAnswerScope, databaseOnly = false): Promise<KnowledgeSearchPage> {
    if (input.place && input.place.workspace !== context.workspace) throw new WorkspaceError("invalid_input", "The search place must belong to this organization.");
    const words = indexWords(input.query, context.localization?.uiLocale ?? "und");
    if (!words.length || shared?.resources.length === 0 && !shared.passages) return { passages: [] };
    const limit = input.limit ?? 20;
    const queryKey = keyOf([context.workspace, context.actor.kind, context.actor.id, context.delegation?.grant, input.query, words,
      input.module, input.type, input.place && identityOf(input.place), ...(input.entity === undefined ? [] : [input.entity])]);
    const position = input.cursor ? resume(queryKey, input.cursor) : undefined;
    // An entity the caller may not see is refused before anything is looked for, as one that does not exist is.
    if (input.entity !== undefined) {
      if (!entityVisible) throw new WorkspaceError("not_found", "This entity is unavailable.");
      await entityVisible(input.entity, context);
    }
    const [vector] = await passageVectors(models, [input.query], context, undefined, shared?.authorize);
    const localModel = [vector?.connection, vector?.model, vector?.values.length];
    const localId = keyOf(localModel);
    const canRank = !databaseOnly && position?.model !== localId && !vector && !shared && !input.place && !input.entity;
    const ranked = canRank ? await external?.ranker(context) : undefined;
    const model = ranked ? keyOf([...localModel, ranked.id]) : localId;
    if (position && position.model !== model) throw new WorkspaceError("invalid_input", "The semantic search model has changed since this page.");
    let after: CandidateCursor | undefined = position;
    const kept: IndexCandidate[] = [];
    for (;;) {
      const rankedQuery = { workspace: context.workspace, words, vector, module: input.module, type: input.type, place: input.place, about: input.entity, resources: shared?.resources, includePlace: shared?.passages, after, limit: 100 };
      let batch: IndexCandidate[];
      if (ranked) {
        try { batch = await ranked.rank(rankedQuery); }
        catch {
          if (input.cursor) throw new WorkspaceError("unavailable", "The search index changed or is unavailable. Start the search again.");
          return search(input, context, shared, true);
        }
      } else batch = await store.search(rankedQuery);
      const allowed = await visible(context, batch.map(c => c.passage), shared?.passages);
      for (const hit of batch) {
        if (!allowed.has(hit.passage.id)) continue;
        if (shared && !await shared.readable(hit.passage.resource)) continue;
        if (kept.length === limit) {
          const payload = Buffer.from(JSON.stringify({ ...kept[kept.length - 1].cursor, model })).toString("base64url");
          return { passages: kept.map(c => c.passage), nextCursor: payload + "." + signature(queryKey, payload).toString("base64url") };
        }
        kept.push(hit);
        // A shared answer consumes the top readable passages and never requests a continuation cursor.
        if (shared && kept.length === limit) return { passages: kept.map(c => c.passage) };
      }
      if (batch.length < 100) return { passages: kept.map(c => c.passage) };
      after = batch[batch.length - 1].cursor;
    }
  }
  async function get(id: string, context: ExecutionContext) {
    const passage = await store.passage(context.workspace, id);
    if (!passage || !(await visible(context, [passage])).has(id)) throw notFound();
    return passage;
  }
  return { index, search, get, visible };
}
