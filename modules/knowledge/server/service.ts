import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { AUDIENCE_DEFAULTS } from "@open-workspace/core/audience";
import { confirmedSpeechType, knowledgeEmbeddingUse, speakerRelation, type BitemporalFact, type KnowledgeConflict, type KnowledgePassage, type KnowledgeSearchInput, type KnowledgeSearchPage, type MissingHistoricalVersion } from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import { MISSING_HISTORICAL_VERSION_REASON, readableSourceRevisions, resolveBitemporalWindow, type BitemporalWindow } from "./bitemporal.ts";
import { entityOf, relationId } from "./ontology.ts";
import type { Authorization } from "@open-workspace/server-core/authorization";
import { hybrid, placeKey, type searchRankers } from "./ranker.ts";
import type { ModelService } from "@open-workspace/server-core/models";
import { passageVectors } from "./embeddings.ts";
import type { IndexedSource, SharedFileAccess } from "@open-workspace/server-core/knowledge";
import { needsProductGrant, productIndexWords } from "@open-workspace/server-core/knowledge-query";
import { RetryLater } from "@open-workspace/server-core/tasks";
import type { CandidateCursor, GraphFact, IndexCandidate, IndexedPassage, KnowledgeRepository } from "./repository.ts";

/** The most index batches a shared answer reads before it answers with what passed. */
const SHARED_BATCHES = 5;

function wordSegmenter(language: string) {
  try { return new Intl.Segmenter(language, { granularity: "word" }); }
  catch { return new Intl.Segmenter("und", { granularity: "word" }); }
}

export function indexWords(text: string, language: string) {
  return segmentedWords(text, wordSegmenter(language));
}

function segmentedWords(text: string, segmenter: Intl.Segmenter) {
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

export interface ServiceBitemporalHooks {
  factsForQuery(
    query: string,
    context: ExecutionContext,
    window: BitemporalWindow,
    relatedResources?: readonly ResourceRef[],
    onlyRelated?: boolean,
  ): Promise<{ facts: BitemporalFact[]; conflicts: KnowledgeConflict[] }>;
}

/**
 * `entityVisible` refuses, for a search limited to an entity of the graph, an entity the caller may not see (graph.ts).
 */
export function knowledgeService(store: KnowledgeRepository, sources: ReadonlyMap<string, IndexedSource>, secret: () => Buffer, models?: ModelService,
  entityVisible?: (id: string, context: ExecutionContext) => Promise<void>, external?: ReturnType<typeof searchRankers>,
  now: () => number = Date.now, bitemporal?: () => ServiceBitemporalHooks | undefined, authorization?: Pick<Authorization, "indexTokensFor">) {
  /**
   * Indexes a resource as it is now. `facts` are what an event stated with this resource as their source (KG2): they
   * are kept only together with a current index of the resource, so a fact is never held for a source that is gone,
   * trashed or switched off, and they stay when the resource is indexed again.
   */
  async function index(resource: ResourceRef, context: ExecutionContext, signal?: AbortSignal, facts: GraphFact[] = [], incremental = false) {
    const source = sources.get(resource.type);
    if (!source) return;
    const reservation = await store.reserve?.(resource);
    const generation = reservation?.generation ?? await store.begin(resource);
    const previous = incremental ? (reservation ? reservation.checkpoint : await store.checkpoint(resource)) : undefined;
    const snapshot = await source.read(resource, previous);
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
    const changes = snapshot.changedKeys ? new Set(snapshot.changedKeys) : undefined;
    if (changes && (!previous || !snapshot.checkpoint || snapshot.passages.some(entry => !changes.has(entry.key)))) throw new Error("An incremental source returned keys outside its checkpoint.");
    const passages: IndexedPassage[] = [];
    // A large sheet can yield hundreds of thousands of cells in one language. Keep the segmenter local to this projection.
    let last: { language: string; segmenter: Intl.Segmenter } | undefined;
    for (const { key, ...entry } of snapshot.passages) {
      if (passages.length && passages.length % 1024 === 0) {
        await nextTurn();
        signal?.throwIfAborted();
      }
      if (!last || last.language !== entry.language) last = { language: entry.language, segmenter: wordSegmenter(entry.language) };
      const words = segmentedWords(entry.text, last.segmenter);
      // Intl.Segmenter treats a name like "proposal.doc" as one word. Keep full-name and stem searches equivalent across backends.
      if (resource.type === "drive.file" && entry.anchor.kind === "file") {
        const dot = entry.text.lastIndexOf(".");
        if (dot > 0) {
          const stem = segmentedWords(entry.text.slice(0, dot), last.segmenter);
          for (const word of stem) if (!words.includes(word)) words.push(word);
        }
      }
      const currentOnly = resource.type === "drive.file" && (entry.anchor.kind === "comment" ||
        (entry.anchor.kind === "paragraph" && key === "ocr:paragraph:" + entry.anchor.start));
      passages.push({
        passage: { ...entry, ...(currentOnly && { currentOnly: true }), id: passageId(resource, key), resource, revision: snapshot.revision, updatedAt: snapshot.updatedAt },
        words: source.original ? productIndexWords(words, entry.language) : words,
      });
    }
    if (models && (await models.available(knowledgeEmbeddingUse, context)).state === "ready") {
      const metadata = () => source.metadata ? source.metadata(resource) : source.read(resource, snapshot.checkpoint);
      const isCurrent = async () => {
        signal?.throwIfAborted();
        const latest = await metadata();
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
        const latest = await metadata();
        const kept = latest && await store.enabled(resource.workspace, source.module, latest.places)
          ? await store.replace(resource, generation, { module: source.module, resource, places: latest.places, passages: [], facts })
          : await store.replace(resource, generation);
        if (!kept && facts.length) throw new RetryLater("A later change of the source is being indexed.", 250);
        return;
      }
    }
    signal?.throwIfAborted();
    const extractionRevision = snapshot.extraction && passages.length ? snapshot.revision : undefined;
    const citedFacts: GraphFact[] | undefined = snapshot.confirmedSpeech?.map(statement => {
      const passage = { id: passageId(resource, statement.passageKey), revision: snapshot.revision, anchor: statement.anchor };
      const from = entityOf(resource.workspace, "Person", { principal: statement.speaker });
      const to = { id: keyOf([confirmedSpeechType, identityOf(resource), statement.segmentId]), type: confirmedSpeechType,
        resource, passage: passage.id, quote: statement.text };
      return { id: relationId(resource.workspace, speakerRelation, from.id, to.id), type: speakerRelation, from, to, module: source.module,
        origin: "module" as const, evidence: { passage } };
    });
    // Project current ownership and links from the same revision as the indexed text. A new
    // snapshot replaces its predecessors, including an explicitly empty set after a removal.
    const projected = citedFacts ?? (snapshot.links ? [] : undefined);
    const first = passages[0]?.passage;
    if (first && projected && snapshot.links) {
      const passage = { id: first.id, revision: first.revision, anchor: first.anchor };
      for (const link of snapshot.links) {
        const target = link.target;
        if ("resource" in target && target.resource.workspace !== resource.workspace) throw new Error("Cross-workspace knowledge link.");
        const subject = entityOf(resource.workspace, link.subject, { resource });
        const other = entityOf(resource.workspace, target.type, target);
        const [from, to] = link.inverse ? [other, subject] : [subject, other];
        const id = relationId(resource.workspace, link.relation, from.id, to.id);
        if (from.id === to.id || projected.some(item => item.id === id)) continue;
        projected.push({ id, type: link.relation, from, to, module: source.module, origin: "module", evidence: { passage } });
      }
    }
    const delta = changes && previous ? { previous, ids: [...changes].map(key => passageId(resource, key)) } : undefined;
    const published = await (store.publish ?? store.replace)(resource, generation, { module: source.module, resource, places: snapshot.places, passages,
      revision: snapshot.revision, documentVersion: snapshot.documentVersion ?? snapshot.revision, updatedAt: snapshot.updatedAt, recordedAt: now(),
      checkpoint: snapshot.checkpoint, delta, facts, citedFacts: projected, extractionRevision });
    // A later reservation publishes the text, and knows nothing of these facts: they are handed over again.
    if (!published && facts.length) throw new RetryLater("A later change of the source is being indexed.", 250);
    if (published && extractionRevision !== undefined) return { resource, revision: extractionRevision };
  }

  async function visible(context: ExecutionContext, candidates: KnowledgePassage[], additional?: SharedAnswerScope["passages"], mode?: "candidate", entityType?: string) {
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
      const unique = new Map(entries.map(p => [JSON.stringify(identityOf(p.resource)), p.resource]));
      const refs = [...unique.values()];
      const revisions = await readableSourceRevisions(source, reader, refs, authorization, mode, entityType, context);
      const byRef = new Map([...unique.keys()].map((key, i) => [key, revisions[i]]));
      for (const p of entries) {
        if (p.revision !== byRef.get(JSON.stringify(identityOf(p.resource)))) continue;
        if (source.admitPassage && !await source.admitPassage(reader, p, mode)) continue;
        allowed.add(p.id);
      }
    }
    return allowed;
  }

  const passageVersionKey = (p: KnowledgePassage) => `${p.id}:${p.documentVersion ?? p.revision}`;

  /**
   * Checks caller's CURRENT access (Decision 0031 / ADR 0081) for historical passages at an earlier revision,
   * enforces shielded/protected file isolation (Finding #5), and honors Drive version retention (Finding #8).
   */
  async function visibleHistorical(
    context: ExecutionContext,
    candidates: KnowledgePassage[],
    additional?: SharedAnswerScope["passages"],
    mode?: "candidate",
    entityType?: string,
  ): Promise<{ allowed: Set<string>; unretained: ResourceRef[] }> {
    const groups = new Map<string, KnowledgePassage[]>();
    for (const p of candidates) {
      if (p.resource.workspace !== context.workspace) continue;
      const entries = groups.get(p.resource.type) ?? [];
      entries.push(p);
      groups.set(p.resource.type, entries);
    }
    const allowed = new Set<string>();
    const unretainedMap = new Map<string, ResourceRef>();
    for (const [type, entries] of groups) {
      const source = sources.get(type);
      if (!source) continue;
      const reader = additional?.type === type ? additional.reader : context;
      const unique = new Map(entries.map(p => [JSON.stringify(identityOf(p.resource)), p.resource]));
      const refs = [...unique.values()];
      const revisions = await readableSourceRevisions(source, reader, refs, authorization, mode, entityType, context);
      const readableByKey = new Map<string, string | undefined>([...unique.keys()].map((key, i) => [key, revisions[i]]));
      const readableUnprotectedRefs = refs.filter((_, i) => revisions[i] !== undefined && !revisions[i]!.endsWith(":protected"));
      const retainedByFileId = source.retainedVersions && readableUnprotectedRefs.length
        ? await source.retainedVersions(reader, readableUnprotectedRefs)
        : undefined;
      for (const p of entries) {
        const refKey = JSON.stringify(identityOf(p.resource));
        const currentRev = readableByKey.get(refKey);
        if (currentRev === undefined) continue; // Caller does not currently have read access (U.4).
        // Protected (shielded) files may ONLY expose their current name-only protected projection — NEVER historical body passages (Finding #5).
        if (currentRev.endsWith(":protected")) {
          if (p.revision === currentRev) allowed.add(passageVersionKey(p));
          continue;
        }
        if (p.revision === currentRev) {
          if (source.admitPassage && !await source.admitPassage(reader, p, mode)) continue;
          allowed.add(passageVersionKey(p));
          continue;
        }
        // A retained file version does not grant access to deleted replies or a thread that has since become hidden.
        if (p.currentOnly || (p.resource.type === "drive.file" && p.anchor.kind === "comment")) continue;
        // Retained document versions cannot prove that the current OCR mode still allows a derived excerpt.
        if (p.resource.type === "drive.file" && p.anchor.kind === "page" && p.id === passageId(p.resource, "ocr:" + p.anchor.page)) continue;
        if (p.resource.type === "drive.file" && p.anchor.kind === "paragraph" && p.id === passageId(p.resource, "ocr:paragraph:" + p.anchor.start)) continue;
        const retained = retainedByFileId?.get(p.resource.id);
        const docVer = p.documentVersion ?? p.revision;
        if (retained === undefined || retained === "all" || retained.has(docVer)) {
          allowed.add(passageVersionKey(p));
        } else {
          unretainedMap.set(refKey, p.resource);
        }
      }
    }
    return { allowed, unretained: [...unretainedMap.values()] };
  }

  async function readableResources(context: ExecutionContext, refs: readonly ResourceRef[], entityType?: string): Promise<ResourceRef[]> {
    const groups = new Map<string, ResourceRef[]>();
    const unique = new Map<string, ResourceRef>();
    for (const ref of refs) {
      if (ref.workspace !== context.workspace) continue;
      const k = JSON.stringify(identityOf(ref));
      if (unique.has(k)) continue;
      unique.set(k, ref);
      groups.set(ref.type, [...(groups.get(ref.type) ?? []), ref]);
    }
    const kept: ResourceRef[] = [];
    for (const [type, group] of groups) {
      const source = sources.get(type);
      if (!source) continue;
      const revisions = await readableSourceRevisions(source, context, group, authorization, undefined, entityType);
      group.forEach((ref, i) => { if (revisions[i] !== undefined && !revisions[i]!.endsWith(":protected")) kept.push(ref); });
    }
    return kept;
  }

  /** Resolve published names to the indexed ontology. A topic mapping is narrower than its source type. */
  async function entityFilter(requested: string | undefined, context: ExecutionContext) {
    const mapped = requested?.startsWith("org.");
    const published = mapped ? await store.publishedMappings(context.workspace) : undefined;
    const term = published?.mappings.find(item => item.kind === "type" && item.id === requested);
    if (mapped && !term) throw new WorkspaceError("not_found", "No such published ontology mapping is available.");
    // A connector-backed term must never widen to all local instances of its base type.
    if (term?.outside) throw new WorkspaceError("invalid_input", "Use knowledge.entity.search for connected business records.");
    const type = term?.source ?? requested;
    async function matches(refs: readonly ResourceRef[]): Promise<(ref: ResourceRef, passage?: string) => boolean> {
      // Only the policy source can attest that a policy is in force. An incidental graph mention cannot.
      if (type === "Policy") return ref => ref.type === "decisions.policy";
      if (!type) return () => true;
      const links = await store.searchEntities(context.workspace, refs);
      const ids = [...new Set(links.flatMap(link => link.entityIds))];
      const admitted = new Map<string, string | undefined>();
      for (let at = 0; at < ids.length && entityVisible; at += 100) {
        for (const entity of await store.entities(context.workspace, ids.slice(at, at + 100))) {
          if (entity.type !== type || term?.topic && entity.quote !== term.topic) continue;
          try {
            await entityVisible(entity.id, context);
            admitted.set(entity.id, entity.passage);
          } catch (error) {
            if (!isWorkspaceError(error) || error.code !== "not_found") throw error;
          }
        }
      }
      const byResource = new Map(links.map(link => [placeKey(link.resource), link.entityIds]));
      return (ref, passage) => type === "Decision" && ref.type === "decisions.decision" ||
        Boolean(byResource.get(placeKey(ref))?.some(id => admitted.has(id) && (!admitted.get(id) || admitted.get(id) === passage)));
    }
    return { type, version: published?.version, matches };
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
  async function search(input: KnowledgeSearchInput, context: ExecutionContext, shared?: SharedAnswerScope, failed: string[] = []): Promise<KnowledgeSearchPage> {
    if (input.place && input.place.workspace !== context.workspace) throw new WorkspaceError("invalid_input", "The search place must belong to this organization.");
    const window = resolveBitemporalWindow(input, now());
    const words = indexWords(input.query, context.localization?.uiLocale ?? "und");
    if (!words.length || shared?.resources.length === 0 && !shared.passages) return { passages: [] };
    const limit = input.limit ?? 20;
    const filter = await entityFilter(input.entityType, context);
    const entityType = filter.type;
    if (entityType === "Policy" && input.type && input.type !== "decisions.policy") return { passages: [] };
    const resourceType = entityType === "Policy" ? "decisions.policy" : input.type;
    // An entity the caller may not see is refused before anything is looked for, as one that does not exist is.
    if (input.entity !== undefined) {
      if (!entityVisible) throw new WorkspaceError("not_found", "This entity is unavailable.");
      await entityVisible(input.entity, context);
    }

    // Historical bitemporal query (`asOf` / `knownAt`): query versioned passages & bitemporal facts with CURRENT access checks (U.3 / U.4).
    if (window.historical && store.searchPassageVersions) {
      const mode = needsProductGrant(context) ? "candidate" : undefined;
      const versionResult = await store.searchPassageVersions({
        workspace: context.workspace,
        words,
        module: input.module,
        type: resourceType,
        place: input.place,
        about: input.entity,
        entityType,
        field: input.field,
        person: input.person,
        from: input.from,
        to: input.to,
        resources: shared?.resources,
        includePlace: shared?.passages,
        limit: Math.min(200, Math.max(limit * 4, 40)),
        validAt: window.validAt,
        knownAt: window.knownAt,
      });
      const checked = await visibleHistorical(context, versionResult.passages, shared?.passages, mode, entityType);
      const candidates = versionResult.passages.filter(p => checked.allowed.has(passageVersionKey(p)));
      const matches = await filter.matches(candidates.map(p => p.resource));
      let passages = candidates.filter(p => matches(p.resource, p.id));
      if (shared) {
        const filtered: KnowledgePassage[] = [];
        for (const p of passages) if (await shared.readable(p.resource)) filtered.push(p);
        passages = filtered;
      }
      passages = passages.slice(0, limit);
      if (mode && passages.length) {
        const admitted = await visibleHistorical(context, passages, shared?.passages, undefined, entityType);
        passages = passages.filter(p => admitted.allowed.has(passageVersionKey(p)));
      }
      const purged = await readableResources(context, [...versionResult.purgedResources, ...checked.unretained], entityType);
      const matchesPurged = await filter.matches(purged);
      let readablePurged = purged.filter(ref => matchesPurged(ref));
      if (shared) {
        const sharedPurged: ResourceRef[] = [];
        for (const ref of readablePurged) if (await shared.readable(ref)) sharedPurged.push(ref);
        readablePurged = sharedPurged;
      }
      const missingHistoricalVersions: MissingHistoricalVersion[] = readablePurged.map(resource => ({
        resource,
        asOf: window.validAt,
        reason: MISSING_HISTORICAL_VERSION_REASON,
      }));
      // Shared-space audience safety (AX2 / Finding #4): never pull unshared bitemporal facts/conflicts into shared answers.
      const factData = !shared && bitemporal?.()
        ? await bitemporal()!.factsForQuery(input.query, context, window, passages.map(p => p.resource), !!entityType)
        : { facts: [], conflicts: [] };
      return {
        passages,
        ...(factData.facts.length ? { facts: factData.facts } : {}),
        ...(factData.conflicts.length ? { conflicts: factData.conflicts } : {}),
        ...(missingHistoricalVersions.length ? { missingHistoricalVersions } : {}),
      };
    }

    const queryKey = keyOf([context.workspace, context.actor.kind, context.actor.id, context.delegation?.grant, input.query, words,
      input.module, input.type, input.place && identityOf(input.place), input.entity, input.field, input.person, input.from, input.to, input.ranking,
      input.entityType, input.expandEntities, filter.version]);
    const position = input.cursor ? resume(queryKey, input.cursor) : undefined;
    const [vector] = input.ranking === "keyword" ? [] : await passageVectors(models, [input.query], context, undefined, shared?.authorize);
    const localModel = [vector?.connection, vector?.model, vector?.values.length];
    const localId = keyOf(localModel);
    const rankers = !shared && position?.model !== localId ? await external?.rankers(context) : undefined;
    const ranked = rankers?.find(ranker => !failed.includes(ranker.id) && (!position || keyOf([...localModel, ranker.id]) === position.model));
    const fused = ranked && vector ? hybrid(store, ranked) : undefined;
    const model = ranked ? keyOf([...localModel, ranked.id]) : localId;
    if (position && position.model !== model) throw new WorkspaceError("invalid_input", "The search backend or model changed. Search again.", { detail: { reason: "cursor_expired" } });
    let after: CandidateCursor | undefined = position;
    const kept: IndexCandidate[] = [];
    const mode = needsProductGrant(context) ? "candidate" : undefined;
    async function page(nextCursor?: string) {
      let passages = kept.map(hit => hit.passage);
      if (mode) {
        // Lookahead and denied-fanout scans must not spend a one-time grant on a resource outside this page.
        const admitted = await visible(context, passages, shared?.passages, undefined, entityType);
        passages = passages.filter(hit => admitted.has(hit.id));
      }
      // A live results page includes facts only for open conflicts. Use the status index before
      // loading every candidate's facts. Historical queries and answers always need their facts.
      const hooks = !shared && bitemporal?.();
      const factData = hooks && (!store.listConflicts || (await store.listConflicts(context.workspace, { status: "open", limit: 1 })).length)
        ? await hooks.factsForQuery(input.query, context, window, passages.map(p => p.resource), !!entityType)
        : { facts: [], conflicts: [] };
      const hasConflict = factData.conflicts.length > 0;
      return {
        passages,
        ...(nextCursor && { nextCursor }),
        ...(hasConflict ? { facts: factData.facts, conflicts: factData.conflicts } : {}),
      };
    }
    let narrowed: ResourceRef[] | undefined;
    const batchSize = shared ? 100 : Math.min(100, 2 * (limit + 1));
    // A shared answer weighs a bounded number of candidates (design agent-host, section 9): passages of at most 40
    // sources are checked for everyone present, however many passages each has, and at most five batches are read,
    // so a place where nothing passes does not scan the index.
    const weighed = new Set<string>();
    let batches = 0;
    for (;;) {
      const rankedQuery = { workspace: context.workspace, words, vector, module: input.module, type: resourceType, place: input.place, about: input.entity, entityType,
        field: input.field, person: input.person, from: input.from, to: input.to, resources: narrowed ?? shared?.resources, includePlace: shared?.passages, after, limit: batchSize };
      let batch: IndexCandidate[];
      if (ranked) {
        try { batch = fused ? await fused(rankedQuery) : await ranked.rank(rankedQuery); }
        catch {
          if (input.cursor) throw new WorkspaceError("invalid_input", "The search index changed or is unavailable. Start the search again.", { detail: { reason: "cursor_expired" } });
          return search(input, context, shared, [...failed, ranked.id]);
        }
      } else batch = await store.search(rankedQuery);
      const allowed = await visible(context, batch.map(c => c.passage), shared?.passages, mode, entityType);
      const matches = await filter.matches(batch.filter(hit => allowed.has(hit.passage.id)).map(hit => hit.passage.resource));
      for (const hit of batch) {
        if (!allowed.has(hit.passage.id) || !matches(hit.passage.resource, hit.passage.id)) continue;
        if (shared) {
          const source = `${hit.passage.resource.type}\u0000${hit.passage.resource.id}`;
          if (!weighed.has(source)) {
            if (weighed.size === AUDIENCE_DEFAULTS.candidates) return page();
            weighed.add(source);
          }
          if (!await shared.readable(hit.passage.resource)) continue;
        }
        if (kept.length === limit) {
          const payload = Buffer.from(JSON.stringify({ ...kept[kept.length - 1].cursor, model })).toString("base64url");
          return page(payload + "." + signature(queryKey, payload).toString("base64url"));
        }
        kept.push(hit);
        // A shared answer consumes the top readable passages and never requests a continuation cursor.
        if (shared && kept.length === limit) return page();
      }
      if (batch.length < batchSize) return page();
      if (shared && ++batches === SHARED_BATCHES) return page();
      after = batch[batch.length - 1].cursor;
      if (!ranked && !vector && !shared && !narrowed && allowed.size === 0 && store.lexicalResources) {
        narrowed = [];
        const resources = await store.lexicalResources(rankedQuery);
        for (const [type, source] of sources) {
          if (rankedQuery.type && rankedQuery.type !== type || rankedQuery.module && source.module !== rankedQuery.module) continue;
          const matching = resources.filter(entry => entry.resource.type === type);
          for (let offset = 0; offset < matching.length; offset += 512) {
            const page = matching.slice(offset, offset + 512);
            const revisions = await readableSourceRevisions(source, context, page.map(entry => entry.resource), authorization, mode, entityType);
            for (const [i, entry] of page.entries()) {
              if (revisions[i] !== undefined && (entry.revision === undefined || entry.revision === revisions[i])) narrowed.push(entry.resource);
            }
          }
        }
        if (!narrowed.length) return page();
      }
    }
  }
  async function clues(input: KnowledgeSearchInput, context: ExecutionContext, seeds: KnowledgePassage[],
    targets: { id: string; type: string; relation: string; resources: ReadonlyMap<string, ResourceRef> }[]) {
    const found: NonNullable<KnowledgeSearchPage["relatedClues"]> = [];
    if (!targets.length) return found;
    const filter = await entityFilter(input.entityType, context);
    const seen = new Set(seeds.map(hit => hit.id));
    const rankers = await external?.rankers(context) ?? [];
    for (const { id, type, relation, resources } of targets) {
      const query = { workspace: context.workspace, words: [], about: id, entityType: filter.type, module: input.module,
        type: input.type, field: input.field, person: input.person, place: input.place, from: input.from, to: input.to, limit: 40 };
      let rows: IndexCandidate[] | undefined;
      for (const ranker of rankers) {
        rows = await ranker.rank(query).catch(() => undefined);
        if (rows) break;
      }
      rows ??= await store.search(query);
      const candidates = rows.map(row => row.passage).filter(p => !seen.has(p.id) && resources.has(placeKey(p.resource)));
      const allowed = await visible(context, candidates, undefined, undefined, filter.type);
      const matches = await filter.matches(candidates.filter(p => allowed.has(p.id)).map(p => p.resource));
      for (const passage of candidates) {
        if (!allowed.has(passage.id) || !matches(passage.resource, passage.id)) continue;
        seen.add(passage.id);
        found.push({ passage, viaEntity: { id, type }, relation });
        if (found.length === 10) return found;
      }
    }
    return found;
  }
  async function get(id: string, context: ExecutionContext) {
    const passage = await store.passage(context.workspace, id);
    if (!passage || !(await visible(context, [passage])).has(id)) throw notFound();
    return passage;
  }
  const timings = { search_calls: 0, search_ms: 0, search_within_one_second: 0 };
  async function measuredSearch(...args: Parameters<typeof search>) {
    const start = performance.now();
    try { return await search(...args); }
    finally {
      const elapsed = performance.now() - start;
      timings.search_calls++;
      timings.search_ms += Math.round(elapsed);
      if (elapsed < 1000) timings.search_within_one_second++;
    }
  }
  return { index, search: measuredSearch, entityFilter, clues, get, visible, visibleHistorical, readableResources, measures: () => ({ ...timings }) };
}
