import { CustomRangeType, type ICellData, type IDocumentBody, type IDocumentData, type IMutationInfo, type IWorkbookData } from "@univerjs/core";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { mentionCreatedEvent, mentionRemovedEvent, type MentionCreated, type MentionRef, type MentionRemoved } from "@open-workspace/core/mention";
import {
  OFFICE_MENTION_BODY, OFFICE_MENTION_FIELD, OFFICE_MENTION_ID, OFFICE_MENTION_PICKED_IN, officeMentionAnchor, officeMentionPerson, type OfficeMention, type OfficeMentionAnchor,
} from "@open-workspace/core/office-mention";
import { GET_LIMIT, peopleCapabilities } from "@open-workspace/core/people";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";

/*
 * Mentions in the text of Office documents, read on the server (MN2; decision 0094, points 4 and 6). A mention is a
 * `FIELD` whose instruction names a person (platform/core/src/office-mention.ts). The server finds a document's
 * mentions in what was committed, compares them with the revision before after every commit of the main document, and
 * publishes `office.mention.created` and `office.mention.removed` for each person and anchor; the notifications module
 * holds each for the organization's delay and drops it when it is removed first (MN1). Nothing the page says about a
 * mention is taken for it: the page only writes the field, as it writes any text.
 *
 * Before anyone is told, the person named must be a member of the organization and may read the document; the
 * notifications module asks the second again when the delay ends. A field forced into a formula is refused where a
 * change is submitted (`formulaMentionProblem`), and one that is in a formula all the same is no mention.
 */

const PEOPLE_GET = peopleCapabilities.get.id;

/** The events, declared by the document tools' module with the rest of Office's. */
export const officeMentionEvents = {
  created: mentionCreatedEvent("office", "drive.file", "Someone newly picked a person with @ in the text of a document or a cell of the editors: the person by id, the document, the mention's own anchor (its unit and the mention's id), who wrote it, and the revision as its order. Published from the committed content of a revision in which the mention appears; a copy or a paste within the document, which keeps the mention's id, publishes nothing, and one taken out and put back is published again. The person is told once, when the organization's delay ends, if they may read the document then, unless it is undone or removed first (notifications.mention.dropped, office.mention.removed)."),
  removed: mentionRemovedEvent("office", "drive.file", "A mention is no longer in the text of a document or a cell: a committed revision took it out, given as its order. Whoever it named is not told of it when they were not told yet."),
};

/** One mention found in a document's committed content. */
export interface FoundMention {
  person: string;
  /** Who it is: the unit and the mention's id. */
  anchor: OfficeMentionAnchor;
  /** The unit it was picked in. Only a mention picked in the document itself tells anyone there. */
  pickedIn?: string;
  /** The text the field shows, "@" and the name as it was written. */
  label: string;
  segment?: string;
  sheetId?: string;
  row?: number;
  column?: number;
}

/** The mention fields of one text, with what each shows. */
function fieldsOf(body: IDocumentBody | undefined): { person: string; mentionId: string; label: string; pickedIn?: string }[] {
  const found: { person: string; mentionId: string; label: string; pickedIn?: string }[] = [];
  for (const range of body?.customRanges ?? []) {
    if (range.rangeType !== CustomRangeType.FIELD || !range.rangeId) continue;
    const properties = range.properties as Record<string, unknown> | undefined;
    if (properties?.fieldType !== OFFICE_MENTION_FIELD) continue;
    const person = officeMentionPerson(properties.instruction);
    if (!person) continue;
    const label = (body?.dataStream ?? "").slice(range.startIndex, range.endIndex + 1).replace(/[\u0000-\u001f]/g, "");
    const pickedIn = properties[OFFICE_MENTION_PICKED_IN];
    // A pasted field has a range id of its own and the mention's id of the field it was copied from.
    const own = properties[OFFICE_MENTION_ID];
    found.push({ person, mentionId: typeof own === "string" && own ? own : range.rangeId, label, ...(typeof pickedIn === "string" ? { pickedIn } : {}) });
  }
  return found;
}

/** The mentions in a document's body, headers and footers. */
export function documentMentions(unit: string, data: IDocumentData | undefined): FoundMention[] {
  if (!data) return [];
  const segments: [string, IDocumentBody | undefined][] = [
    [OFFICE_MENTION_BODY, data.body],
    ...Object.entries(data.headers ?? {}).map(([id, header]) => [id, header?.body] as [string, IDocumentBody | undefined]),
    ...Object.entries(data.footers ?? {}).map(([id, footer]) => [id, footer?.body] as [string, IDocumentBody | undefined]),
  ];
  return segments.flatMap(([segment, body]) => fieldsOf(body).map(({ person, mentionId, label, pickedIn }) => ({
    person, label, segment, anchor: { place: "text" as const, unit, mentionId }, ...(pickedIn ? { pickedIn } : {}),
  })));
}

/** Whether a cell holds a formula: whatever text it carries is the formula's, never a mention. */
const formulaCell = (cell: ICellData) => Boolean(cell.f || cell.si);

/** The mentions in the text of a workbook's cells. A cell with a formula has none. */
export function workbookMentions(unit: string, data: IWorkbookData | undefined): FoundMention[] {
  const found: FoundMention[] = [];
  for (const [sheetId, sheet] of Object.entries(data?.sheets ?? {})) {
    for (const [row, cells] of Object.entries((sheet?.cellData ?? {}) as Record<string, Record<string, ICellData | null | undefined>>)) {
      for (const [column, cell] of Object.entries(cells ?? {})) {
        if (!cell?.p?.body || formulaCell(cell)) continue;
        for (const { person, mentionId, label, pickedIn } of fieldsOf(cell.p.body)) {
          found.push({ person, label, sheetId, row: Number(row), column: Number(column), anchor: { place: "cell", unit, mentionId }, ...(pickedIn ? { pickedIn } : {}) });
        }
      }
    }
  }
  return found;
}

/**
 * One mention once per person and anchor, the unit and the mention's id: a field copied into a second cell, pasted, put
 * in a duplicated sheet or moved to another segment keeps the mention's id, and is the same mention.
 */
export const mentionKeyOf = (mention: Pick<FoundMention, "person" | "anchor">) => `${mention.person}\u0000${officeMentionAnchor(mention.anchor).id}`;

/** What a commit changed in a document's mentions: those it added and those it took out. */
export function compareMentions(before: readonly FoundMention[], after: readonly FoundMention[]) {
  const was = new Map(before.map((mention) => [mentionKeyOf(mention), mention]));
  const is = new Map(after.map((mention) => [mentionKeyOf(mention), mention]));
  return {
    created: [...is].filter(([key]) => !was.has(key)).map(([, mention]) => mention),
    removed: [...was].filter(([key]) => !is.has(key)).map(([, mention]) => mention),
  };
}

const SHEET_REMOVALS = new Set(["sheet.mutation.set-range-values", "sheet.mutation.remove-rows", "sheet.mutation.remove-col", "sheet.mutation.remove-sheet",
  "sheet.mutation.move-range"]);

/**
 * Whether a commit's mutations may have added or taken out a mention, so that its content is worth comparing: a field
 * is written, or something that can remove one is. Typing alone, which only inserts plain text, never does.
 */
export function mayChangeMentions(kind: "doc" | "sheet", mutations: readonly IMutationInfo[]): boolean {
  for (const mutation of mutations) {
    const text = JSON.stringify(mutation.params ?? {});
    if (text.includes(OFFICE_MENTION_FIELD)) return true;
    if (kind === "sheet" && SHEET_REMOVALS.has(mutation.id)) return true;
    // A document's edits: a deletion, or a JSON1 removal or replacement of a part of the document.
    if (kind === "doc" && mutation.id === "doc.mutation.rich-text-editing" && /"t":"d"|"r":/.test(text)) return true;
  }
  return false;
}

/** Whether a commit's mutations write a mention's field. */
export const writesMention = (mutations: readonly IMutationInfo[]) => mutations.some((mutation) => JSON.stringify(mutation.params ?? {}).includes(OFFICE_MENTION_FIELD));

/**
 * Why a change cannot be taken: it puts a field's boundary marks into a cell's formula, where a mention is off. The
 * SDK would keep such a formula with control characters in it and no text to show (the experiment on 1.6.0). Nothing
 * when the change is fine.
 */
export function formulaMentionProblem(mutations: readonly { id?: string; data?: string; params?: unknown }[]): string | undefined {
  for (const mutation of mutations) {
    if (!mutation.id?.startsWith("sheet.")) continue;
    // A changeset as submitted carries each mutation's parameters as JSON; one made here carries them as they are.
    let params = mutation.params;
    if (params === undefined && typeof mutation.data === "string") {
      if (!/\\u001[ef]|[\u001e\u001f]/.test(mutation.data)) continue;
      try { params = JSON.parse(mutation.data); } catch { continue; }
    }
    // Any cell any sheet mutation carries, wherever in its parameters: written values, a copied or inserted sheet,
    // inserted rows and columns, a moved range.
    if (formulaWithField(params, 0)) return "A mention cannot be put in a formula: remove the mention from the formula, or write the cell as text.";
  }
  return undefined;
}

/** Whether a value holds a cell whose formula carries a field's boundary marks. */
function formulaWithField(value: unknown, depth: number): boolean {
  if (depth > 12 || value === null || typeof value !== "object") return false;
  const cell = value as { f?: unknown };
  if (typeof cell.f === "string" && /[\u001e\u001f]/.test(cell.f)) return true;
  for (const part of Array.isArray(value) ? value : Object.values(value)) if (formulaWithField(part, depth + 1)) return true;
  return false;
}

/** A mention as `MentionRef` names it. */
export const mentionRefOf = (workspace: string, file: string, mention: FoundMention): MentionRef =>
  ({ kind: "person", id: mention.person, resource: { workspace, type: "drive.file", id: file }, anchor: officeMentionAnchor(mention.anchor) });

/** Who wrote a mention: the person, or their agent for them (PEO-008). */
export const authorOf = (actor: ExecutionContext["actor"]): MentionCreated["author"] =>
  actor.agent ? { id: actor.agent.id, kind: "agent", for: actor.id } : { id: actor.id, kind: actor.kind };

export interface MentionTelling {
  events: Events;
  memberships?: Memberships;
  /** Asked on use: the directory's cards, read as the author, say whom the author may find. */
  capabilities?(): CapabilityRegistry | undefined;
}

/**
 * Of the people named, those the author may find in the directory (BP51), by the directory's own card read as the
 * author: a field written by hand with any member's id names nobody the author could not have picked. Without the
 * capability, the members of the organization; without the directory, nobody.
 */
async function findable(telling: MentionTelling, author: Omit<ExecutionContext, "scopes">, people: string[]): Promise<Set<string>> {
  if (!people.length) return new Set();
  const registry = telling.capabilities?.();
  if (registry && registry.definitions().some((definition) => definition.id === PEOPLE_GET)) {
    // The commit keeps who wrote it, not their role: what they may find follows their role now.
    const role = (await telling.memberships?.roles?.(author.workspace, [author.actor.id]))?.get(author.actor.id);
    if (!role) return new Set();
    try {
      // The directory answers a limited number of cards at a time.
      const found = new Set<string>();
      for (let at = 0; at < people.length; at += GET_LIMIT) {
        const { people: cards } = await registry.execute(PEOPLE_GET, { ids: people.slice(at, at + GET_LIMIT) }, { ...author, role, scopes: ["read"], channel: "automation" }) as { people: { id: string; kind?: string }[] };
        for (const card of cards) if (card.kind === undefined || card.kind === "person") found.add(card.id);
      }
      return found;
    } catch (error) {
      // The author's own reach refused the directory: nobody they name can be told.
      if (error instanceof WorkspaceError && (error.code === "forbidden" || error.code === "not_found")) return new Set();
      throw error;
    }
  }
  if (!telling.memberships) return new Set();
  return new Set((await telling.memberships.people(author.workspace, people)).map((person) => person.id));
}

/**
 * Publishes what a committed revision changed in a document's mentions, with the revision as the order of the
 * mention's events (MN1 takes it over the outbox's, so a removal delivered before its mention still wins).
 *
 * - A person is told only of a mention someone newly picked for them in this document, and once. `office.mention.created`
 *   is published for a revision in which the mention appears, picked here (`pickedIn`), and `office.mention.removed`
 *   for one from which it went, each once per revision. A copy or a paste within the document adds no mention, since
 *   it keeps the mention's id; one from another document was picked there. A mention taken out and put back, by a
 *   cut and paste or an Undo and Redo, is held again while it was not told yet, and the notifications module tells
 *   nobody twice under one anchor once it was.
 * - Only people the author may find in the directory are named. A removal is published for whoever it names, whoever
 *   removes it. Whether they may read the document is not asked
 *   here: the event reaches every reader of the file and must not tell them who else may read it. MN1 asks when the
 *   delay ends, and someone who cannot read it is not told (the owner, 2026-12-11; decision 0094's amendment).
 */
export async function publishMentionChanges(telling: MentionTelling, actor: Omit<ExecutionContext, "scopes">, file: string, revision: number,
  change: ReturnType<typeof compareMentions>, eventId: (type: string, key: string, revision: number) => string) {
  const { workspace } = actor;
  // A field that names no document it was picked in was written by a program or an import here: its author picked it
  // (decision 0094, point 6). One that names another document was copied from there.
  const told = change.created.filter((mention) => (mention.pickedIn ?? file) === file);
  // Only who is told depends on the author's view of the directory. A removal reveals nothing the text and the mention's
  // own event did not, and must not wait on the remover's view: whoever takes a mention out, it tells nobody.
  const named = await findable(telling, actor, [...new Set(told.map((mention) => mention.person))]);
  const context: ExecutionContext = { ...actor, scopes: [] };
  for (const mention of change.removed) {
    const data: MentionRemoved = { mention: mentionRefOf(workspace, file, mention), reason: "removed", order: revision };
    await telling.events.publish(context, officeMentionEvents.removed.type, data, { subject: file, id: eventId(officeMentionEvents.removed.type, mentionKeyOf(mention), revision) });
  }
  for (const mention of told) {
    if (!named.has(mention.person)) continue;
    const data: MentionCreated = { mention: mentionRefOf(workspace, file, mention), author: authorOf(actor.actor), readable: true, order: revision };
    await telling.events.publish(context, officeMentionEvents.created.type, data, { subject: file, id: eventId(officeMentionEvents.created.type, mentionKeyOf(mention), revision) });
  }
}

/** A cell's address, such as B2, from its zero-based row and column. */
export function cellAddress(row: number, column: number) {
  let letters = "";
  for (let rest = column + 1; rest > 0; rest = Math.floor((rest - 1) / 26)) letters = String.fromCharCode(65 + ((rest - 1) % 26)) + letters;
  return `${letters}${row + 1}`;
}

/**
 * The names the directory has now for the people named, as the reader may find them (PAT-05, BP51): someone the reader
 * may not find keeps the name the text shows.
 */
export async function namesFor(registry: CapabilityRegistry | undefined, memberships: Memberships | undefined, reader: ExecutionContext, people: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(people)];
  if (!ids.length) return new Map();
  if (registry && registry.definitions().some((definition) => definition.id === PEOPLE_GET)) {
    const names = new Map<string, string>();
    try {
      for (let at = 0; at < ids.length; at += GET_LIMIT) {
        const { people: cards } = await registry.execute(PEOPLE_GET, { ids: ids.slice(at, at + GET_LIMIT) }, { ...reader, scopes: ["read"] }) as { people: { id: string; name: string }[] };
        for (const card of cards) names.set(card.id, card.name);
      }
    } catch {
      // Not asked now: the names the text shows stand.
    }
    return names;
  }
  return memberships ? new Map((await memberships.people(reader.workspace, ids)).map((person) => [person.id, person.name])) : new Map();
}

/** A document's mentions as programs read them, each with its person's name now as the reader may find them (PAT-05). */
export async function listedMentions(names: ReadonlyMap<string, string>, found: readonly FoundMention[]): Promise<OfficeMention[]> {
  const seen = new Set<string>();
  return found.flatMap((mention) => {
    const key = mentionKeyOf(mention);
    if (seen.has(key)) return [];
    seen.add(key);
    const name = names.get(mention.person) ?? mention.label.replace(/^@/, "");
    return [{
      person: { id: mention.person, name }, anchor: officeMentionAnchor(mention.anchor), place: mention.anchor.place,
      ...(mention.segment !== undefined ? { segment: mention.segment } : {}),
      ...(mention.sheetId !== undefined ? { sheetId: mention.sheetId, cell: cellAddress(mention.row ?? 0, mention.column ?? 0) } : {}),
    }];
  });
}

/**
 * A text with each mention's name as the directory has it now, for a program reading the text (PEO-004, PAT-05): the
 * field's own text is "@" and the name as it was written.
 */
export function withCurrentNames(body: IDocumentBody | undefined, names: ReadonlyMap<string, string>): IDocumentBody | undefined {
  if (!body?.customRanges?.length || !names.size) return body;
  const fields = body.customRanges.filter((range) => range.rangeType === CustomRangeType.FIELD
    && (range.properties as { fieldType?: unknown } | undefined)?.fieldType === OFFICE_MENTION_FIELD)
    .sort((left, right) => right.startIndex - left.startIndex);
  let stream = body.dataStream;
  let paragraphs = (body.paragraphs ?? []).map((paragraph) => ({ ...paragraph }));
  for (const range of fields) {
    const person = officeMentionPerson((range.properties as { instruction?: unknown }).instruction);
    const name = person && names.get(person);
    if (!name) continue;
    // The field's marks stay at its ends; only the label between them is the name now.
    const start = stream[range.startIndex] === "\u001f" ? range.startIndex + 1 : range.startIndex;
    const end = stream[range.endIndex] === "\u001e" ? range.endIndex : range.endIndex + 1;
    const label = `@${name}`;
    stream = stream.slice(0, start) + label + stream.slice(end);
    const moved = label.length - (end - start);
    // The paragraphs' ends after it move with the text, so the text still splits into the same paragraphs.
    if (moved) paragraphs = paragraphs.map((paragraph) => paragraph.startIndex >= end ? { ...paragraph, startIndex: paragraph.startIndex + moved } : paragraph);
  }
  // Only the text and its paragraphs are read from what this answers: other ranges' positions no longer hold.
  return { dataStream: stream, paragraphs };
}
