import { randomUUID } from "node:crypto";
import { CustomRangeType, type ICellData, type IDocumentBody, type IDocumentData, type IMutationInfo, type IWorkbookData } from "@univerjs/core";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { mentionCreatedEvent, mentionRemovedEvent, type MentionCreated, type MentionRef, type MentionRemoved } from "@open-workspace/core/mention";
import {
  OFFICE_MENTION_BODY, OFFICE_MENTION_FIELD, officeMentionAnchor, officeMentionPerson, type OfficeMention, type OfficeMentionAnchor,
} from "@open-workspace/core/office-mention";
import type { Authorization } from "@open-workspace/server-core/authorization";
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

/** The events, declared by the document tools' module with the rest of Office's. */
export const officeMentionEvents = {
  created: mentionCreatedEvent("office", "drive.file", "Someone was mentioned in the text of a document, a cell or a shape of the editors: the person by id, the document, the mention's own anchor (its unit, segment, sheet or slide, and range id), who wrote it, and whether they could read it. Published from the committed content when a revision adds the mention; the person is told when the organization's delay ends, unless it is undone or removed first (notifications.mention.dropped, office.mention.removed)."),
  removed: mentionRemovedEvent("office", "drive.file", "A mention is no longer in the text of a document, a cell or a shape: a committed revision took it out. Whoever it named is not told of it when they were not told yet."),
};

/** One mention found in a document's committed content. */
export interface FoundMention {
  person: string;
  anchor: OfficeMentionAnchor;
  /** The text the field shows, "@" and the name as it was written. */
  label: string;
  segment?: string;
  sheetId?: string;
  row?: number;
  column?: number;
}

/** The mention fields of one text, with what each shows. */
function fieldsOf(body: IDocumentBody | undefined): { person: string; rangeId: string; label: string }[] {
  const found: { person: string; rangeId: string; label: string }[] = [];
  for (const range of body?.customRanges ?? []) {
    if (range.rangeType !== CustomRangeType.FIELD || !range.rangeId) continue;
    const properties = range.properties as { fieldType?: unknown; instruction?: unknown } | undefined;
    if (properties?.fieldType !== OFFICE_MENTION_FIELD) continue;
    const person = officeMentionPerson(properties.instruction);
    if (!person) continue;
    const label = (body?.dataStream ?? "").slice(range.startIndex, range.endIndex + 1).replace(/[\u0000-\u001f]/g, "");
    found.push({ person, rangeId: range.rangeId, label });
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
  return segments.flatMap(([segment, body]) => fieldsOf(body).map(({ person, rangeId, label }) => ({
    person, label, segment, anchor: { place: "text" as const, unit, subUnit: segment, rangeId },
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
        for (const { person, rangeId, label } of fieldsOf(cell.p.body)) {
          found.push({ person, label, sheetId, row: Number(row), column: Number(column), anchor: { place: "cell", unit, subUnit: sheetId, rangeId } });
        }
      }
    }
  }
  return found;
}

/** One mention once per person and anchor: a field copied into a second cell keeps its range id, and is the same mention. */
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

/**
 * Why a change cannot be taken: it puts a field's boundary marks into a cell's formula, where a mention is off. The
 * SDK would keep such a formula with control characters in it and no text to show (the experiment on 1.6.0). Nothing
 * when the change is fine.
 */
export function formulaMentionProblem(mutations: readonly { id?: string; data?: string; params?: unknown }[]): string | undefined {
  for (const mutation of mutations) {
    if (mutation.id !== "sheet.mutation.set-range-values") continue;
    // A changeset as submitted carries each mutation's parameters as JSON; one made here carries them as they are.
    let params = mutation.params;
    if (params === undefined && typeof mutation.data === "string") {
      try { params = JSON.parse(mutation.data); } catch { continue; }
    }
    const cells = (params as { cellValue?: Record<string, Record<string, ICellData | null> | null> } | undefined)?.cellValue;
    for (const row of Object.values(cells ?? {})) {
      for (const cell of Object.values(row ?? {})) {
        if (typeof cell?.f === "string" && /[\u001e\u001f]/.test(cell.f)) {
          return "A mention cannot be put in a formula: remove the mention from the formula, or write the cell as text.";
        }
      }
    }
  }
  return undefined;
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
  /** Asked on use: whoever decides access may start after Office. */
  authorization?(): Authorization | undefined;
}

/**
 * Of the people named, those who are members of the organization, with their names now. Without the directory nobody
 * is taken for one.
 */
async function members(telling: MentionTelling, workspace: string, people: string[]) {
  if (!people.length || !telling.memberships) return new Map<string, string>();
  return new Map((await telling.memberships.people(workspace, people)).map((person) => [person.id, person.name]));
}

/** Whether a person may read the document now. What cannot be asked now is not guessed: the delivery is tried again. */
async function mayRead(telling: MentionTelling, workspace: string, file: string, person: string) {
  const authorization = telling.authorization?.();
  if (!authorization) return false;
  const reader: ExecutionContext = { workspace, actor: { id: person, name: person, kind: "person" }, scopes: ["read"], channel: "automation", requestId: randomUUID() };
  try {
    await authorization.check(reader, { workspace, type: "drive.file", id: file }, "read");
    return true;
  } catch (error) {
    if (error instanceof WorkspaceError && (error.code === "not_found" || error.code === "forbidden")) return false;
    throw error;
  }
}

/**
 * Publishes what a committed revision changed in a document's mentions, once per person and anchor however often the
 * delivery is tried (the event's id is the revision's). A person who is no member, or who may not read the document,
 * is not told: the event is not published for them (decision 0094, point 6; PEO-005; see DESIGN.md, Open).
 */
export async function publishMentionChanges(telling: MentionTelling, actor: Omit<ExecutionContext, "scopes">, file: string,
  change: ReturnType<typeof compareMentions>, eventId: (type: string, key: string) => string) {
  const { workspace } = actor;
  const named = await members(telling, workspace, [...new Set([...change.created, ...change.removed].map((mention) => mention.person))]);
  const context: ExecutionContext = { ...actor, scopes: [] };
  for (const mention of change.removed) {
    if (!named.has(mention.person)) continue;
    const data: MentionRemoved = { mention: mentionRefOf(workspace, file, mention), reason: "removed" };
    await telling.events.publish(context, officeMentionEvents.removed.type, data, { subject: file, id: eventId(officeMentionEvents.removed.type, mentionKeyOf(mention)) });
  }
  for (const mention of change.created) {
    if (!named.has(mention.person) || !await mayRead(telling, workspace, file, mention.person)) continue;
    const data: MentionCreated = { mention: mentionRefOf(workspace, file, mention), author: authorOf(actor.actor), readable: true };
    await telling.events.publish(context, officeMentionEvents.created.type, data, { subject: file, id: eventId(officeMentionEvents.created.type, mentionKeyOf(mention)) });
  }
}

/** A cell's address, such as B2, from its zero-based row and column. */
export function cellAddress(row: number, column: number) {
  let letters = "";
  for (let rest = column + 1; rest > 0; rest = Math.floor((rest - 1) / 26)) letters = String.fromCharCode(65 + ((rest - 1) % 26)) + letters;
  return `${letters}${row + 1}`;
}

/** A document's mentions as programs read them, each with its person's name now (PAT-05). */
export async function listedMentions(memberships: Memberships | undefined, workspace: string, found: readonly FoundMention[]): Promise<OfficeMention[]> {
  const names = new Map<string, string>();
  const people = [...new Set(found.map((mention) => mention.person))];
  if (people.length && memberships) for (const person of await memberships.people(workspace, people)) names.set(person.id, person.name);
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
