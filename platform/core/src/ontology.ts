import type { EventDefinition } from "./event.ts";

/*
 * The ontology of the organization's knowledge (KNO-010, KNO-011; decision 0031): the types of entity and relation the
 * knowledge graph may hold, settled beforehand so that an agent can ask what exists before it explores. The core's
 * types and relations are here, mapped to schema.org where it has them. A module adds types and relations of its own
 * and says which of its events state which facts, in its manifest (`knowledge`); the ontology a caller sees is the
 * core's and what the modules installed and turned on for its organization declare.
 *
 * A fact is a relation between two entities, taken from a source: a resource some module offers to the content
 * index. It is shown only to who may read that source, and it leaves the graph with it.
 */

/** Something an entity of a type may carry. Only `name` is served so far; the others say what the type means. */
export interface OntologyProperty {
  id: string;
  description: string;
  /** The schema.org property it corresponds to, where there is one. */
  sameAs?: string;
}

export interface OntologyType {
  /** The core's are one word in Pascal case, `Person`; a module's start with its id, `minutes.Agenda`. */
  id: string;
  /** What an entity of this type is, written for a person and for a model. */
  description: string;
  /** The schema.org type it corresponds to, where there is one. */
  sameAs?: string;
  /** The type it is a kind of: it may stand wherever that type may. */
  kindOf?: string;
  properties?: OntologyProperty[];
}

export interface OntologyRelation {
  /** The core's are one word in camel case, `memberOf`; a module's start with its id, `minutes.recordedIn`. */
  id: string;
  /** What it says of its two ends, read from the first to the second. */
  description: string;
  /** The schema.org property it corresponds to, where there is one. */
  sameAs?: string;
  /** The schema.org property that says the same from the second end to the first. */
  inverseOf?: string;
  /** The types its first end may have. Absent: any. */
  from?: string[];
  /** The types its second end may have. Absent: any. */
  to?: string[];
}

const schema = (name: string) => "https://schema.org/" + name;
const name: OntologyProperty = { id: "name", description: "What it is called, as its source shows it to the reader.", sameAs: schema("name") };
const due: OntologyProperty = { id: "due", description: "When it is to be done by." };
const type = (id: string, description: string, sameAs?: string, properties: OntologyProperty[] = [name]): OntologyType =>
  ({ id, description, ...(sameAs ? { sameAs: schema(sameAs) } : {}), properties });

/** Who can act or belong: the only types a fact may name by an account's, a group's or an agent's id. */
export const PRINCIPAL_TYPES: readonly string[] = ["Person", "Group", "Agent", "Organization"];

export const coreTypes: readonly OntologyType[] = [
  type("Person", "A person: a member or a guest of the organization, or someone it writes to.", "Person"),
  type("Group", "A group of the organization's members."),
  type("Organization", "An organization: the caller's own, or a company it deals with.", "Organization"),
  type("Agent", "A program that acts with an account of its own or for a person.", "SoftwareApplication"),
  type("Document", "A file with content: a document, a sheet, a slide deck, an upload.", "DigitalDocument"),
  type("Folder", "A folder of files.", "Collection"),
  type("Drive", "A shared drive: files that belong to a team instead of a person."),
  type("Site", "A site made of pages, with drafts and releases.", "WebSite"),
  type("Conversation", "A direct message, a group conversation or a space.", "Conversation"),
  type("Message", "A message in a conversation, in its main timeline or in a thread.", "Message"),
  type("Mail", "A mail in a person's mailbox.", "EmailMessage"),
  type("Meeting", "A meeting with audio or video, and what was recorded of it."),
  type("Event", "An entry in a calendar.", "Event"),
  type("Todo", "Something a person noted to do.", undefined, [name, due]),
  type("ActionItem", "Something a meeting or a conversation asked someone to do.", undefined, [name, due]),
  type("Decision", "Something that was decided, with where and by whom."),
  type("Project", "Work several people share over time, with a goal.", "Project"),
  type("Customer", "A company or a person the organization sells to."),
  type("Topic", "A subject people write about that fits no other type."),
  type("Policy", "An approved rule or policy in force with effective dates for an organization, department, or decision type."),
];

const acting = ["Person", "Group", "Agent"];
const relation = (id: string, description: string, ends: Pick<OntologyRelation, "from" | "to"> = {}, same: Pick<OntologyRelation, "sameAs" | "inverseOf"> = {}): OntologyRelation =>
  ({ id, description, ...same, ...ends });

export const coreRelations: readonly OntologyRelation[] = [
  relation("memberOf", "The first belongs to the second: a person to a group, an organization, a conversation or a project.",
    { from: acting, to: ["Group", "Organization", "Conversation", "Project", "Drive"] }, { sameAs: schema("memberOf") }),
  relation("authorOf", "The first wrote or made the second.", { from: acting }, { inverseOf: schema("author") }),
  relation("mentions", "The first names the second in its content.", {}, { sameAs: schema("mentions") }),
  relation("about", "The first is about the second: a document about a project, a message about a customer.", {}, { sameAs: schema("about") }),
  relation("decidedIn", "The first, a decision, was made in the second: a meeting, a conversation, a document.",
    { from: ["Decision"], to: ["Meeting", "Conversation", "Message", "Mail", "Document", "Event"] }),
  relation("owns", "The first owns the second or answers for it.", { from: [...acting, "Organization"] }, { sameAs: schema("owns") }),
  relation("assignedTo", "The first, something to do, is the second's to do.", { from: ["Todo", "ActionItem"], to: acting }),
  relation("partOf", "The first is a part of the second: a message of a conversation, a file of a folder, a decision of a project.", {}, { sameAs: schema("isPartOf") }),
  relation("followsFrom", "The first came out of the second: an action item out of a meeting, a document out of another.", {}, { sameAs: schema("isBasedOn") }),
  relation("appliesTo", "The first, a policy, applies to the second: an organization, a department, a group, or a decision type.",
    { from: ["Policy"] }),
  relation("supersedes", "The first, a policy, supersedes an earlier version of the same policy.",
    { from: ["Policy"], to: ["Policy"] }),
];

/** Where a fact takes one of its two ends from. */
export type FactEnd =
  /** Whoever caused the event: a Person, or an Agent when a program did. An event of the workspace's own states nothing. */
  | { actor: true }
  /** A member, group or agent, by the id in a field of the event's data. `type` is one of `PRINCIPAL_TYPES` or a kind of one. */
  | { type: string; principal: string }
  /** A resource, `<module>.<type>`, by the id in a field of the event's data. */
  | { type: string; resource: string; id: string };

/** The facts one kind of event states, and the resource they are taken from. */
export interface FactDeclaration {
  /** One of the events the module declares. */
  event: string;
  /**
   * The resource the facts are taken from: its type, `<module>.<type>`, and the field of the event's data that holds
   * its id. The type has to be one some module offers to the content index, which answers whether a caller may read
   * it. A fact is kept only while its source is indexed, and shown only to who may read the source.
   */
  source: { resource: string; id: string };
  /** States the facts only when this field of the event's data is, or is not, one of these values. */
  when?: { field: string; in?: string[]; notIn?: string[] };
  relations: { type: string; from: FactEnd; to: FactEnd }[];
}

/** What a module adds to the ontology and how its events feed the graph: the `knowledge` field of its manifest. */
export interface KnowledgeDeclaration {
  types?: OntologyType[];
  relations?: OntologyRelation[];
  facts?: FactDeclaration[];
  /** Resources and lifecycle events, including federated sources with no stored facts. */
  bindings?: { type: string; resource: string; events: string[] }[];
}

const CORE_TYPE = /^[A-Z][A-Za-z0-9]*$/;
const CORE_RELATION = /^[a-z][A-Za-z0-9]*$/;
const RESOURCE_TYPE = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/;

/** The type a type is in the end a kind of, following `kindOf`. */
function rootOf(id: string, types: ReadonlyMap<string, OntologyType>) {
  const seen = new Set<string>();
  for (let current = id; ;) {
    const parent = types.get(current)?.kindOf;
    if (!parent || seen.has(current)) return current;
    seen.add(current);
    current = parent;
  }
}

/** Whether a type, or what it is a kind of, is among `allowed`. Absent: any type is. */
export function typeFits(id: string, allowed: readonly string[] | undefined, types: ReadonlyMap<string, OntologyType>) {
  if (!allowed) return true;
  const seen = new Set<string>();
  for (let current: string | undefined = id; current && !seen.has(current); current = types.get(current)?.kindOf) {
    if (allowed.includes(current)) return true;
    seen.add(current);
  }
  return false;
}

/**
 * What is wrong in one module's declaration, each reason starting with the module's id: a type or a relation outside
 * the module's own name or declared twice, a type that is a kind of nothing known, a fact of an event the module does
 * not declare, a field the event's data does not have, an end whose type the relation does not take. A module uses the
 * core's types and relations and its own, never another module's: what two modules both need belongs to the core.
 */
export function declarationProblems(module: string, declaration: KnowledgeDeclaration, events: readonly EventDefinition[]): string[] {
  const problems: string[] = [];
  const say = (problem: string) => { problems.push(`${module}: ${problem}`); };
  const types = new Map(coreTypes.map(entry => [entry.id, entry]));
  const relations = new Map(coreRelations.map(entry => [entry.id, entry]));
  const own = (id: string, form: RegExp) => id.startsWith(module + ".") && form.test(id.slice(module.length + 1));

  for (const entry of declaration.types ?? []) {
    if (!own(entry.id, CORE_TYPE)) say(`the type ${entry.id} is not ${module}.<Name>, a name of its own in Pascal case`);
    else if (types.has(entry.id)) say(`the type ${entry.id} is declared twice`);
    if (!entry.description?.trim()) say(`the type ${entry.id} says what it is in its description`);
    types.set(entry.id, entry);
  }
  for (const entry of declaration.types ?? []) {
    if (entry.kindOf !== undefined && (!types.has(entry.kindOf) || entry.kindOf === entry.id)) say(`the type ${entry.id} is a kind of ${entry.kindOf}, which is neither a core type nor one of its own`);
  }
  for (const entry of declaration.relations ?? []) {
    if (!own(entry.id, CORE_RELATION)) say(`the relation ${entry.id} is not ${module}.<name>, a name of its own in camel case`);
    else if (relations.has(entry.id)) say(`the relation ${entry.id} is declared twice`);
    if (!entry.description?.trim()) say(`the relation ${entry.id} says what it means in its description`);
    for (const end of [...entry.from ?? [], ...entry.to ?? []]) {
      if (!types.has(end)) say(`the relation ${entry.id} links ${end}, which is neither a core type nor one of its own`);
    }
    relations.set(entry.id, entry);
  }

  const declared = new Map(events.map(event => [event.type, event]));
  for (const binding of declaration.bindings ?? []) {
    if (!types.has(binding.type)) say(`unknown bound type ${binding.type}`);
    if (!RESOURCE_TYPE.test(binding.resource) || !binding.resource.startsWith(module + ".")) say(`invalid bound resource ${binding.resource}`);
    for (const event of binding.events) if (!declared.has(event)) say(`unknown bound event ${event}`);
  }
  (declaration.facts ?? []).forEach((fact, position) => {
    const where = `fact ${position + 1} (${fact.event})`;
    const event = declared.get(fact.event);
    if (!event) { say(`${where} is fed by an event the module does not declare`); return; }
    const fields = (event.data.properties ?? {}) as Record<string, unknown>;
    const field = (value: string, what: string) => {
      if (!Object.hasOwn(fields, value)) say(`${where} reads ${what} from ${value}, which is not a field of the event's data`);
    };
    if (!RESOURCE_TYPE.test(fact.source?.resource ?? "")) say(`${where} names its source's resource type as <module>.<type>`);
    field(fact.source?.id ?? "", "its source's id");
    if (fact.when) {
      field(fact.when.field, "its condition");
      if (!fact.when.in?.length === !fact.when.notIn?.length) say(`${where} has a condition with either in or notIn, a list of values`);
    }
    if (!fact.relations?.length) say(`${where} states no relation`);
    for (const stated of fact.relations ?? []) {
      const known = relations.get(stated.type);
      if (!known) say(`${where} states ${stated.type}, which is neither a core relation nor one of its own`);
      for (const [side, end] of [["from", stated.from], ["to", stated.to]] as const) {
        let ends: string[];
        if ("actor" in end) ends = ["Person", "Agent"];
        else {
          if (!types.has(end.type)) { say(`${where} names ${end.type}, which is neither a core type nor one of its own`); continue; }
          const principal = PRINCIPAL_TYPES.includes(rootOf(end.type, types));
          if ("principal" in end) {
            field(end.principal, "a principal's id");
            if (!principal) say(`${where} names a ${end.type} by a principal's id; only ${PRINCIPAL_TYPES.join(", ")} and their kinds are`);
          } else {
            field(end.id, "a resource's id");
            if (!RESOURCE_TYPE.test(end.resource)) say(`${where} names a resource type as <module>.<type>`);
            if (principal) say(`${where} names a ${end.type} as a resource; it is named by a principal's id`);
          }
          ends = [end.type];
        }
        // Whoever caused an event may be a person or an agent: the relation has to take one of them.
        if (known && !ends.some(candidate => typeFits(candidate, known[side], types))) {
          say(`${where} states ${stated.type} ${side} a ${ends.join(" or ")}, which the relation does not take`);
        }
      }
    }
  });
  return problems;
}
