import type { CatalogEntry } from "@open-workspace/core/capability";
import type { EventDefinition } from "@open-workspace/core/event";
import { approvalRequest, clauseBreak, createObject, draftKeywords, eventBoundary, eventClause, humanDecision, negativeAction, negativeBoundary, quotedMaterial, readOnlyRequest, resultOnly } from "./starter-words.zh-CN.ts";

export const draftFunctionLimit = 12;

const words = (text: string) => text.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().match(/[a-z0-9]+/g) ?? [];
const canonical = (word: string) => word.replace(/ies$/, "y").replace(/([^s])s$/, "$1");
const aliases: Record<string, string> = {
  doc: "document", task: "todo", email: "mail", lookup: "get", fetch: "get", read: "get", detail: "get", find: "search",
  assign: "assigned", complete: "completed", submit: "submitted", create: "created", new: "created", notify: "notification", summary: "summarize",
  tell: "send", inform: "send", post: "send", chat: "message", compose: "write", approval: "decision", approve: "decision", translate: "translation",
};

function concepts(text: string) {
  const terms = new Set(words(text.replace(/\bto[- ]dos?\b/gi, "todo")).map(canonical));
  for (const [keyword, value] of Object.entries(draftKeywords)) {
    if (text.includes(keyword)) for (const word of words(value)) terms.add(canonical(word));
  }
  for (const term of [...terms]) {
    if (Object.hasOwn(aliases, term)) terms.add(aliases[term]);
  }
  return terms;
}

const negative = (part: string) => negativeAction.test(part) || /^(?:please )?(?:do not|don't|never|without|no)\b/i.test(part);
const creation = (text: string) => text.split(createObject).at(-1)!.split(/\b(?:create|make)\b/i).at(-1)!;
const ignored = /^(?:the|my|for|with|from|to|in|on|an|it|of|and|when|each|this|then|me|is|be|as|by|at|if|that|a|or|do|not|flow)$/;

// A capability can create a file even if its public name describes a different task.
// Keep each exclusion paired with its own target, including possible conditional acts.
function excludedOperations(clauses: string[], entries: CatalogEntry[]) {
  const forbidden = new Set<string>();
  if (!clauses.length) return forbidden;
  const operations = entries.flatMap(entry => {
    const parts = words(entry.id).map(canonical);
    const verb = parts.at(-1)!;
    const pairs = [{ verb, targets: parts.slice(0, -1) }];
    for (const { act, resource } of entry.acts) {
      if (act === "spend" || (entry.effect !== "none" && act === "read")) continue;
      const resourceTerms = words(resource).map(canonical);
      pairs.push({ verb: act, targets: [...parts, ...resourceTerms] }, { verb, targets: resourceTerms });
    }
    return pairs.map(pair => ({ ...pair, id: entry.id }));
  });
  for (const clause of clauses) {
    const terms = concepts(clause);
    // Documents are stored as Drive files, including reports made by AI steps.
    if (terms.has("document")) terms.add("file");
    const verbs = new Set(terms);
    if (terms.has("created") || terms.has("make") || terms.has("creating")) verbs.add("create");
    if (terms.has("save") || terms.has("saving") || terms.has("persist")) {
      verbs.add("create");
      verbs.add("edit");
    }
    if (terms.has("update") || terms.has("modify")) verbs.add("edit");
    if (terms.has("send") || terms.has("sending")) {
      verbs.add("send");
      verbs.add("post");
    }
    // An explicit resource narrows the ban. With no matching resource, exclude the
    // operation across the catalog rather than guessing which target was intended.
    const matching = operations.filter(op => verbs.has(op.verb));
    const targeted = matching.filter(op => op.targets.some(term => term !== op.verb && terms.has(term) && !ignored.test(term)));
    for (const op of targeted.length ? targeted : matching) forbidden.add(op.id);
  }
  return forbidden;
}

/** Score a resource separately from its operation. A common verb alone must not crowd out a different clause. */
function candidate(id: string, detail: string, fields: string[] = []) {
  const parts = words(id).map(canonical);
  const verb = parts.pop()!;
  const resource = [...new Set(parts)];
  const hints = new Set(words(detail.slice(0, 240)).map(canonical));
  const properties = [...new Set(fields.flatMap(words).map(canonical))];
  const score = (terms: Set<string>) => {
    const target = resource.filter(word => terms.has(word)).length;
    const action = terms.has(verb);
    const filters = properties.filter(word => terms.has(word)).length;
    let description = 0;
    for (const word of hints) if (terms.has(word) && !ignored.test(word)) description++;
    return target * 12 + (action ? (target ? 15 : 3) : 0) + Math.min(filters, 4) * (target ? 4 : 1) + Math.min(description, 6);
  };
  return { id, score };
}

export function draftIntent(description: string, entries: CatalogEntry[], events: EventDefinition[], starter?: "event" | "manual" | "schedule") {
  // Quoted data can contain an imperative. It is never evidence of permission to change another resource.
  const text = description.replace(quotedMaterial, " ");
  const clauses = text.split(eventBoundary).flatMap(part => part.split(clauseBreak)).flatMap(part => part.split(negativeBoundary))
    .flatMap(part => part.split(/[,;\n]|\.\s+|\b(?:and then|then)\b/i)).map(part => part.trim()).filter(Boolean);
  const eventAt = clauses.findIndex(part => eventClause.test(part) ||
    /^(?:when|whenever|each time|once|upon|after)\b(?! (?:I|we|you) (?:run|start|trigger)\b)/i.test(part));
  const triggered = starter ? starter === "event" : eventAt >= 0;
  const triggerIndex = triggered ? Math.max(0, eventAt) : -1;
  const triggers = concepts(clauses[triggerIndex] ?? "");
  const priority = new Map<string, number>();
  const prefer = (id: string, weight: number) => priority.set(id, Math.max(priority.get(id) ?? 0, weight));
  const exactEvents: string[] = [];
  if (triggered) {
    for (const event of events) {
      const parts = words(event.type).map(canonical);
      if (parts.length >= 2 && parts.every(term => triggers.has(term) || term === "item")) exactEvents.push(event.type);
      const rank = candidate(event.type, event.description).score(triggers);
      prefer(event.type, rank * 4);
    }
  }
  // An event supplies the subject for lookups. Its verb must never become a required mutation.
  const directives = clauses.filter((_, index) => index !== triggerIndex)
    .flatMap(part => part.split(/\s+(?=(?:and )?(?:do not|don't|never|without)\b)/i))
    .map(part => part.replace(/^and\s+/i, "").trim()).filter(Boolean);
  const actions = directives.filter(part => !negative(part));
  const all = concepts(actions.join(" "));
  const subject = new Set([...triggers].filter(word => !["create", "delete", "update", "send", "add"].includes(word)));
  const evidence = new Set([...all, ...subject]);
  const functions = entries.map(entry => {
    const fn = candidate(entry.id, entry.description, Object.keys(entry.input.properties ?? {}));
    return { ...fn, overall: fn.score(evidence) };
  });
  const forbidden = excludedOperations(directives.filter(negative), entries);
  for (const fn of functions) {
    if (fn.overall > 0) prefer(fn.id, fn.overall);
  }
  const required = new Set<string>();
  const requirePerson = actions.some(part => humanDecision.test(part) || /\b(?:human approval|(?:ask|have) me (?:personally )?to (?:confirm|approve)|my (?:explicit )?approval)\b/i.test(part));
  const humanReview = requirePerson || actions.some(part => approvalRequest.test(part) || /\b(?:ask (?:me|someone) to (?:approve|confirm)|(?:request|seek|await|for|human) approval)\b/i.test(part));
  const approval = "automation.decision.ask";
  if (humanReview && entries.some(entry => entry.id === approval)) prefer(approval, 400);
  // Reserve data sources independently of mutations and text processing.
  for (const entry of entries) {
    if (entry.effect !== "none") continue;
    const parts = words(entry.id).map(canonical);
    const operation = parts.pop()!;
    if (!parts.some(word => evidence.has(word))) continue;
    if (all.has(operation) && ["list", "get", "search"].includes(operation)) prefer(entry.id, 150);
  }
  const writes = entries.filter(entry => entry.effect !== "none" && entry.id.endsWith(".create"));
  // Further clauses still contribute to overall relevance, but cannot each reserve a schema slot.
  for (const part of actions.slice(0, draftFunctionLimit)) {
    const terms = concepts(part);
    let best = 0;
    let matches: string[] = [];
    for (const fn of functions) {
      const score = fn.score(terms);
      if (score > 0) prefer(fn.id, score + fn.overall);
      if (score > best) { best = score; matches = []; }
      if (score === best && score > 0) matches.push(fn.id);
    }
    // Reserve room for the highest scoring operation of each clause before expanding any schemas.
    if (matches.length === 1) prefer(matches[0], 120 + best);
    const object = creation(part);
    if (object === part) continue;
    const target = concepts(object);
    const choices = writes.filter(entry => {
      const parts = entry.id.split(".").slice(0, -1).map(canonical);
      return parts.every(word => target.has(word) || (word === "item" && parts.length > 1));
    });
    // People often name the type without naming the module. Only infer it when unique.
    const exact = choices.length ? choices : writes.filter(entry => {
      const type = canonical(entry.id.split(".").at(-2)!);
      return type !== "item" && target.has(type);
    });
    if (exact.length === 1) required.add(exact[0].id);
  }
  for (const id of required) prefer(id, 400);
  if (triggered) {
    for (const entry of entries) {
      const resource = entry.id.split(".").slice(0, -1).map(canonical);
      const related = resource.length && resource.every(word => subject.has(word) || word === "item");
      if (!related) continue;
      if (entry.effect === "none" && entry.id.endsWith(".get")) prefer(entry.id, 130);
      if (entry.id.endsWith(".create") && triggers.has("created") && !all.has("create") && !all.has("created")) forbidden.add(entry.id);
    }
  }
  const approvalRequired = humanReview && entries.some(entry => entry.id === approval);
  // A result confined to the run cannot create a document, post a message or change a record.
  // Use declared effects, including writers with verbs other than "create".
  const confined = actions.some(part => resultOnly.test(part) ||
    /\b(?:(?:only (?:return|display|show)|(?:return|display|show) only)|(?:in (?:the )?)?run results? only|only in (?:the )?run results?)\b/i.test(part));
  const readOnly = readOnlyRequest.test(text) || /\bread[- ]only\b/i.test(text) || (confined && !required.size && !humanReview);
  const expectedEvent = exactEvents.length === 1 ? exactEvents[0] : undefined;
  if (expectedEvent) prefer(expectedEvent, 400);
  return { description, priority, required, approvalRequired, requirePerson, expectedEvent, forbidden, readOnly, actions, triggered, trigger: clauses[triggerIndex] };
}

export function allowedByIntent(intent: ReturnType<typeof draftIntent>, entry: CatalogEntry) {
  return !intent.forbidden.has(entry.id) && (!intent.readOnly || entry.effect === "none");
}
