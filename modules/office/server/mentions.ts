import { CustomRangeType, type ICellData, type IDocumentBody, type IDocumentData, type IMutationInfo, type IWorkbookData } from "@univerjs/core";
import type { IBoardData, IBoardPageElement } from "@univerjs-pro/boards";
import { RevertRevisionMutation } from "@univerjs-pro/collaboration";
import type { ISlideData } from "@univerjs-pro/slides";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { MOST_MENTION_DELAY_SECONDS, mentionCreatedEvent, mentionRemovedEvent, type MentionCreated, type MentionRef, type MentionRemoved } from "@open-workspace/core/mention";
import {
  OFFICE_MENTION_BODY, OFFICE_MENTION_FIELD, OFFICE_MENTION_ID, OFFICE_MENTION_PICKED_IN, OFFICE_MENTION_WITHOUT_NOTIFYING, isOfficeMentionId, officeMentionAnchor,
  officeMentionPerson, type OfficeMention, type OfficeMentionAnchor, type OfficeMentionPlace,
} from "@open-workspace/core/office-mention";
import { GET_LIMIT, peopleCapabilities } from "@open-workspace/core/people";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { visibleBoardPages } from "./knowledge-comments.ts";

/*
 * Mentions in the text of Office documents, read on the server (MN2; decision 0094, points 4 and 6). A mention is a
 * `FIELD` whose instruction names a person (platform/core/src/office-mention.ts). The server finds a document's
 * mentions in what was committed, compares them with the revision before after every commit of the main document, and
 * publishes `office.mention.created` and `office.mention.removed` for each person and anchor; the notifications module
 * holds each for the organization's delay and drops it when it is removed first (MN1). Nothing the page says about a
 * mention is taken for it: the page only writes the field, as it writes any text.
 *
 * The same form is read wherever the editors keep text: a document's segments, a workbook's cells, and the text of shapes,
 * which Slides and Boards keep in page elements and Docs and Sheets in a resource of the snapshot.
 *
 * Before anyone is told, the person named must be a member of the organization and may read the document; the
 * notifications module asks the second again when the delay ends. A field forced into a formula is refused where a
 * change is submitted (`formulaMentionProblem`), and one that is in a formula all the same is no mention.
 */

const PEOPLE_GET = peopleCapabilities.get.id;

/** The events, declared by the document tools' module with the rest of Office's. */
export const officeMentionEvents = {
  created: mentionCreatedEvent("office", "drive.file", "Someone picked a person with @ in the text of a document, a cell, a shape, a slide or a comment of the editors, or a program wrote such a mention: the person by id, the document, the mention's own anchor (its unit and the mention's id, or the comment's), who wrote it, and, for the text, the revision as its order. Published from the committed content of a revision in which the mention appears, and from a comment as it is kept; a copy or a paste within the document, which keeps the mention's id, publishes nothing, and neither does what an import, a template, a copied file or a version brings, or a mention made withoutNotifying. One taken out of the text and put back within 30 seconds of being written is published again as its author's, with putBackAfter. The person is told once, when the organization's delay ends, if they may read the document then, unless it is undone or removed first (notifications.mention.dropped, office.mention.removed)."),
  removed: mentionRemovedEvent("office", "drive.file", "A mention is no longer in the text of a document, a cell, a shape, a slide or a comment: a committed revision took it out, given as its order, or the comment was edited or deleted. Whoever it named is not told of it when they were not told yet."),
};

/** What a mention's field says of it, wherever the text is. */
interface FoundField {
  person: string;
  mentionId: string;
  /** The text the field shows, "@" and the name as it was written. */
  label: string;
  /** The unit it was picked in, empty where it names none it could be. Only a mention picked in the document itself tells anyone there. */
  pickedIn?: string;
  /** Its author chose to tell nobody. */
  withoutNotifying?: true;
}

/** One mention found in a document's committed content. */
export interface FoundMention extends Omit<FoundField, "mentionId"> {
  /** Who it is: the unit and the mention's id. */
  anchor: OfficeMentionAnchor;
  segment?: string;
  sheetId?: string;
  row?: number;
  column?: number;
  pageId?: string;
  elementId?: string;
  /** For a mention in a comment (comment-mentions.ts). */
  threadId?: string;
  commentId?: string;
}

/** The name a mention shows, from its place in a text: its first 300 letters, without marks and broken characters. */
export const shownName = (text: string, start: number, end: number) =>
  text.slice(start, end + 1).replace(/[\u0000-\u001f]/g, "").slice(0, 300).replace(/\p{Surrogate}/gu, "");

/**
 * What a range says as a mention; nothing where it is none. A document's content is what its editors wrote, so each
 * value is read by itself: a field whose id or person is not well formed is no mention and keeps no other from being read.
 */
function mentionOfRange(value: unknown): Omit<FoundField, "label"> | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const range = value as { rangeType?: unknown; rangeId?: unknown; properties?: unknown };
  if (range.rangeType !== CustomRangeType.FIELD || range.properties === null || typeof range.properties !== "object") return undefined;
  const properties = range.properties as Record<string, unknown>;
  if (properties.fieldType !== OFFICE_MENTION_FIELD) return undefined;
  const person = officeMentionPerson(properties.instruction);
  // A pasted field has a range id of its own and the mention's id of the field it was copied from.
  const mentionId = properties[OFFICE_MENTION_ID] ?? range.rangeId;
  if (!person || !isOfficeMentionId(mentionId)) return undefined;
  // The range's id changes with every paste: only a field with an id of its own can say where it was picked.
  const pickedIn = properties[OFFICE_MENTION_PICKED_IN];
  return {
    person, mentionId, ...(pickedIn !== undefined ? { pickedIn: isOfficeMentionId(pickedIn) && properties[OFFICE_MENTION_ID] !== undefined ? pickedIn : "" } : {}),
    ...(properties[OFFICE_MENTION_WITHOUT_NOTIFYING] === true ? { withoutNotifying: true as const } : {}),
  };
}

/** The ranges of a text, and the text, as far as they are ones. */
const rangesOf = (body: IDocumentBody | undefined) => Array.isArray(body?.customRanges) ? body.customRanges : [];

/** The mention fields of one text in its order, with what each shows. */
export function mentionFields(body: IDocumentBody | undefined): FoundField[] {
  const text = typeof body?.dataStream === "string" ? body.dataStream : "";
  return rangesOf(body).flatMap((range) => {
    const said = mentionOfRange(range);
    return said ? [{ range, said }] : [];
  }).sort((left, right) => left.range.startIndex - right.range.startIndex).map(({ range, said }) => ({ ...said, label: shownName(text, range.startIndex, range.endIndex) }));
}

/** The mentions of one text, at the place given. */
const mentionsIn = (unit: string, body: IDocumentBody | undefined, place: OfficeMentionPlace, where: Pick<FoundMention, "segment" | "sheetId" | "row" | "column" | "pageId" | "elementId">): FoundMention[] =>
  mentionFields(body).map(({ mentionId, ...field }) => ({ ...field, ...where, anchor: { place, unit, mentionId } }));

/**
 * The mentions in the texts of shapes and tables in a value of the SDK's: a text is the document it is kept as, however
 * deep the element keeps it. Each is named by the nearest element around it, by the key `named` reads.
 */
function shapeMentions(unit: string, value: unknown, where: Pick<FoundMention, "sheetId" | "pageId" | "elementId">, named: (element: Record<string, unknown>) => unknown, depth = 0): FoundMention[] {
  if (depth > 40 || value === null || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.flatMap((part) => shapeMentions(unit, part, where, named, depth + 1));
  const element = value as Record<string, unknown>;
  if (typeof element.dataStream === "string" && Array.isArray(element.customRanges)) return mentionsIn(unit, element as unknown as IDocumentBody, "shape", where);
  const name = named(element);
  const at = typeof name === "string" && name ? { ...where, elementId: name } : where;
  return Object.values(element).flatMap((part) => shapeMentions(unit, part, at, named, depth + 1));
}

/** The resources of a snapshot that hold the text of shapes, read; a plugin keeps its resource as a JSON string. */
const DOC_SHAPES = "DOC_SHAPE_PLUGIN", SHEET_SHAPES = "SHEET_SHAPE_PLUGIN", SLIDE_TABLES = "SLIDE_TABLE_PLUGIN";
function resourceOf(snapshot: { resources?: { name: string; data?: string }[] } | undefined, name: string): unknown {
  const data = snapshot?.resources?.find((resource) => resource.name === name)?.data;
  // Most have no mention, and a large one is then not read at all.
  if (typeof data !== "string" || !data.includes(OFFICE_MENTION_FIELD)) return undefined;
  try { return JSON.parse(data); } catch { return undefined; }
}
const shapeId = (element: Record<string, unknown>) => element.shapeData ? element.id : undefined;

/** The mentions in a document's body, headers and footers, and in the text of its shapes. */
export function documentMentions(unit: string, data: IDocumentData | undefined): FoundMention[] {
  if (!data) return [];
  const segments: [string, IDocumentBody | undefined][] = [
    [OFFICE_MENTION_BODY, data.body],
    ...Object.entries(data.headers ?? {}).map(([id, header]) => [id, header?.body] as [string, IDocumentBody | undefined]),
    ...Object.entries(data.footers ?? {}).map(([id, footer]) => [id, footer?.body] as [string, IDocumentBody | undefined]),
  ];
  return [...segments.flatMap(([segment, body]) => mentionsIn(unit, body, "text", { segment })), ...shapeMentions(unit, resourceOf(data, DOC_SHAPES), {}, shapeId)];
}

/** Whether a cell holds a formula: whatever text it carries is the formula's, never a mention. */
const formulaCell = (cell: ICellData) => Boolean(cell.f || cell.si);

/** The mentions in the text of a workbook's cells and shapes. A cell with a formula has none. */
export function workbookMentions(unit: string, data: IWorkbookData | undefined): FoundMention[] {
  const found: FoundMention[] = [];
  for (const [sheetId, sheet] of Object.entries(data?.sheets ?? {})) {
    for (const [row, cells] of Object.entries((sheet?.cellData ?? {}) as Record<string, Record<string, ICellData | null | undefined>>)) {
      for (const [column, cell] of Object.entries(cells ?? {})) {
        if (!cell?.p?.body || formulaCell(cell)) continue;
        found.push(...mentionsIn(unit, cell.p.body, "cell", { sheetId, row: Number(row), column: Number(column) }));
      }
    }
  }
  for (const [sheetId, shapes] of Object.entries((resourceOf(data, SHEET_SHAPES) ?? {}) as Record<string, unknown>)) {
    if (data?.sheets?.[sheetId]) found.push(...shapeMentions(unit, shapes, { sheetId }, shapeId));
  }
  return found;
}

/** The mentions in the text of a presentation's slides: its shapes, text boxes, placeholders and tables. */
export function presentationMentions(unit: string, data: ISlideData | undefined): FoundMention[] {
  const found: FoundMention[] = [];
  const tables = (resourceOf(data, SLIDE_TABLES) as { tables?: Record<string, unknown> } | undefined)?.tables ?? {};
  for (const [pageId, page] of Object.entries(data?.slides ?? {})) {
    for (const [elementId, element] of Object.entries(page?.elements ?? {})) {
      found.push(...shapeMentions(unit, element, { pageId, elementId }, () => undefined));
      // A table's cells are kept apart from its place on the slide, under the table's id.
      const table = (element as { tableId?: string }).tableId ?? elementId;
      if (tables[table]) found.push(...shapeMentions(unit, tables[table], { pageId, elementId }, () => undefined));
    }
  }
  return found;
}

/** Board text boxes and shape labels keep their rich text in different places. */
export function boardTextBody(element: IBoardPageElement | null): IDocumentBody | undefined {
  if (element?.type === "text") return element.textData?.body;
  if (element?.type === "shape") {
    const text = element.shapeData?.shapeText;
    if (text && typeof text === "object" && "dataModel" in text) return text.dataModel?.doc?.body;
  }
}

/** Only the rich text of visible board shapes and text boxes can hold a picked mention. */
function boardMentions(unit: string, data: IBoardData | undefined): FoundMention[] {
  if (!data) return [];
  const found: FoundMention[] = [];
  for (const [pageId, page] of visibleBoardPages(data)) {
    for (const elementId of page.elementOrder ?? []) {
      const element = page.elements?.[elementId];
      if (!element || element.visible === false) continue;
      const body = boardTextBody(element);
      if (body) found.push(...mentionsIn(unit, body, "shape", { pageId, elementId }));
    }
  }
  return found;
}

/** The kinds of document whose text is read for mentions. */
export type MentioningKind = "doc" | "sheet" | "slide" | "board";
/** A document's mentions, of the kind its unit is. */
export function mentionsOf(kind: MentioningKind, unit: string, data: unknown): FoundMention[] {
  switch (kind) {
    case "doc": return documentMentions(unit, data as IDocumentData);
    case "sheet": return workbookMentions(unit, data as IWorkbookData);
    case "slide": return presentationMentions(unit, data as ISlideData);
    case "board": return boardMentions(unit, data as IBoardData);
  }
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
  "sheet.mutation.move-range", "sheet.mutation.remove-shape", "sheet.mutation.update-shape-data"]);
const DOC_REMOVALS = new Set(["doc.mutation.remove-shape", "doc.mutation.update-shape-data"]);
const BOARD_REMOVALS = new Set(["board.mutation.update-element", "board.mutation.remove-element", "board.mutation.remove-element-only"]);
/** A presentation's mutations that touch no text of an element: where it is, what is in view, how the deck looks. */
const SLIDE_ASIDE = new Set(["slide.mutation.add-slide-page", "slide.mutation.move-slide-page", "slide.mutation.set-element-order", "slide.mutation.set-group", "slide.mutation.cancel-group",
  "slide.mutation.set-slide-page-size", "slide.mutation.set-slide-speaker-notes", "slide.mutation.set-theme", "slide.mutation.set-slide-transition",
  "slide.mutation.update-slide-page-background", "slide.mutation.set-presentation-background-graphics", "slide.mutation.set-permission-rule", "slide.mutation.set-permission-rules"]);

/**
 * Whether a commit's mutations may have added or taken out a mention, so that its content is worth comparing: a field
 * is written, or something that can remove one is. Typing alone, which only inserts plain text, never does. A version
 * restored in the editor is one mutation that names only its revision, and may do either.
 */
export function mayChangeMentions(kind: MentioningKind, mutations: readonly IMutationInfo[]): boolean {
  for (const mutation of mutations) {
    if (mutation.id === RevertRevisionMutation.id) return true;
    const text = JSON.stringify(mutation.params ?? {});
    if (text.includes(OFFICE_MENTION_FIELD)) return true;
    if (kind === "sheet" && SHEET_REMOVALS.has(mutation.id)) return true;
    if (kind === "doc" && DOC_REMOVALS.has(mutation.id)) return true;
    if (kind === "board" && BOARD_REMOVALS.has(mutation.id)) return true;
    // A document's edits: a deletion, or a JSON1 removal or replacement of a part of the document.
    if (kind === "doc" && mutation.id === "doc.mutation.rich-text-editing" && /"t":"d"|"r":/.test(text)) return true;
    if (kind === "slide" && !SLIDE_ASIDE.has(mutation.id)) {
      // An element's change names the parts it changes: one that only moves or recolors it names no text.
      if (mutation.id !== "slide.mutation.set-drawing-apply" || /"(?:shapeText|textData|textConfig|text|body)"|"r":true|"r":\{"element"/.test(text)) return true;
    }
  }
  return false;
}

/** Whether a commit's mutations write a mention's field themselves. */
export const writesMention = (mutations: readonly IMutationInfo[]) => mutations.some((mutation) => JSON.stringify(mutation.params ?? {}).includes(OFFICE_MENTION_FIELD));
/** Whether one of them brings an earlier version back, which may put a mention in without writing it. */
export const bringsVersionBack = (mutations: readonly IMutationInfo[]) => mutations.some((mutation) => mutation.id === RevertRevisionMutation.id);

/** Who committed a change, beside the person the collaboration database keeps: kept on a change that writes a mention. */
export interface ChangeMaker { kind: ExecutionContext["actor"]["kind"]; channel: ExecutionContext["channel"]; agent?: ExecutionContext["actor"]["agent"] }
const MADE_BY = "madeBy";
/** What a commit that writes a mention keeps of its maker in the change's metadata, which the SDK sends to no client. */
export const changeMaker = (context: Pick<ExecutionContext, "actor" | "channel">): Record<string, unknown> =>
  ({ [MADE_BY]: { kind: context.actor.kind, channel: context.channel, ...(context.actor.agent ? { agent: context.actor.agent } : {}) } satisfies ChangeMaker });

/** A change of the document's history, as the collaboration database keeps it. */
export interface PastChange { revision: number; userID: string; createTime?: number; mutations: readonly { data?: string }[]; metadata?: Record<string, unknown> }
/** How many changes of the history are read at once, and how many a commit looks back over at most. */
const HISTORY_PAGE = 200;
export const HISTORY_READ = 10_000;

/** The revision a document begins with. What it holds then came with it, by an import, a template or a copy. */
const FIRST_REVISION = 1;
/** How many revisions a commit reads, at most, to see how the mentions it put back were first written. */
const CHECKED = 20;

/**
 * Content without the escapes JSON writes, so that a text is found in it however it was written: a change is kept as
 * JSON, and a plugin's resource as JSON within that.
 */
function unescaped(text: string): string {
  for (let depth = 0; depth < 2 && text.includes("\\"); depth++) {
    text = text.replace(/\\+(?:u([0-9a-fA-F]{4})|([^\\]))/g, (_escape, code: string | undefined, letter: string) => code ? String.fromCharCode(parseInt(code, 16)) : letter);
  }
  return text;
}
/** Which of these ids a content names anywhere, as whatever it was written there. */
function idsIn(content: string, ids: ReadonlySet<string>): string[] {
  const plain = unescaped(content);
  return [...ids].filter((id) => plain.includes(unescaped(id)));
}

/**
 * The first change of a document's history, up to `to`, that names each of these mention ids, whatever it names them
 * as. An id is made up when somebody picks a person, so that change is its author's; whoever moves, pastes, restores
 * or completes the mention afterwards is not the first. Read once for all of them, over the changes after `from`.
 */
export async function firstNamed(mentionIds: Iterable<string>, from: number, to: number, changes: MentionCommit["changes"]): Promise<Map<string, PastChange>> {
  const found = new Map<string, PastChange>(), sought = new Set(mentionIds);
  for (; sought.size && from < to; from += HISTORY_PAGE) {
    const page = [...await changes(from, Math.min(from + HISTORY_PAGE, to)) ?? []].sort((left, right) => left.revision - right.revision);
    for (const change of page) {
      if (change.revision > to) break;
      for (const { data } of change.mutations) {
        for (const id of data && sought.size ? idsIn(data, sought) : []) { found.set(id, change); sought.delete(id); }
      }
    }
  }
  return found;
}

/**
 * Why a change cannot be taken: it edits a text inside a document's data letter by letter. The editors never do, they
 * write such a text whole, and what is written whole can be found again in the history.
 */
export function partialTextProblem(mutations: readonly { data?: string; params?: unknown }[]): string | undefined {
  for (const mutation of mutations) {
    let params = mutation.params;
    if (typeof mutation.data === "string") {
      if (!/"es"|"et"\s*:\s*(?!"text-x")|\\u/.test(mutation.data)) continue;
      try { params = JSON.parse(mutation.data); } catch { continue; }
    }
    if (params === null || typeof params !== "object") continue;
    if (Object.values(params).some((value) => Array.isArray(value) && editsText(value))) return "A text in a document's data is written whole, not letter by letter.";
  }
  return undefined;
}
/** Whether an operation on a document's JSON holds an edit of a string; the SDK's edits of a document's text are of another kind. */
function editsText(operation: readonly unknown[], depth = 0): boolean {
  if (depth > 200) return true;
  return operation.some((part) => {
    if (Array.isArray(part)) return editsText(part, depth + 1);
    if (part === null || typeof part !== "object") return false;
    const { es, et } = part as { es?: unknown; et?: unknown };
    return Array.isArray(es) || (typeof et === "string" && et !== "text-x" && "e" in part);
  });
}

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
    if (typeof mutation.data === "string") {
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
export async function findable(telling: Omit<MentionTelling, "events">, author: Omit<ExecutionContext, "scopes">, people: string[], kind: "person" | "group" = "person"): Promise<Set<string>> {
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
        for (const card of cards) if ((card.kind ?? "person") === kind) found.add(card.id);
      }
      return found;
    } catch (error) {
      // The author's own reach refused the directory: nobody they name can be told.
      if (error instanceof WorkspaceError && (error.code === "forbidden" || error.code === "not_found")) return new Set();
      throw error;
    }
  }
  if (kind === "group" || !telling.memberships) return new Set();
  return new Set((await telling.memberships.people(author.workspace, people)).map((person) => person.id));
}

/** The commit whose mentions are published, and the document's history up to it. */
export interface MentionCommit {
  revision: number;
  /** When it was committed, in seconds, as the collaboration database keeps it. */
  createTime?: number;
  kind: MentioningKind;
  /** The changes after one revision up to another, the commit's own among them. */
  changes(from: number, to: number): Promise<readonly PastChange[] | null | undefined>;
  /** The document's content at an earlier revision. */
  contentAt(revision: number): Promise<unknown>;
}

/** Whether a field tells its person in this document: picked in it, or by a program that did not say where. */
const tells = (field: Pick<FoundField, "pickedIn" | "withoutNotifying">, file: string, channel: ExecutionContext["channel"] | undefined) =>
  !field.withoutNotifying && (field.pickedIn === undefined ? channel !== undefined && channel !== "page" : field.pickedIn === file);

/**
 * Publishes what a committed revision changed in a document's mentions, with the revision as the order of the
 * mention's events (MN1 takes it over the outbox's, so a removal delivered before its mention still wins).
 *
 * - A person is told only of a mention someone picked for them in this document, and once. `office.mention.created` is
 *   published for a revision in which the mention appears, picked here (`pickedIn`), and `office.mention.removed` for
 *   one from which it went, each once per revision. A copy or a paste within the document adds no mention, since it
 *   keeps the mention's id; one from another document was picked there.
 * - Its author is whoever committed the first change of the history that names its id, as anything at all. One whose
 *   id the document had when it began was picked by nobody here.
 * - One taken out and put back, by a cut and paste, an Undo and Redo or an earlier version, is the same mention, and
 *   still its author's, whoever puts it back: the event says how long ago they wrote it (`putBackAfter`), and the
 *   notifications module holds it again where the delay still runs. After the longest delay there is nothing to hold.
 * - It is told only when it told as its author first wrote it, and tells as it stands now. Where the first change
 *   that names the id did not write this mention, nobody is named and nobody told.
 * - A program that writes a mention is an author picking it. `office.mention.create` says where, like the panel; a
 *   field another program wrote without saying so counts as picked here. From an editor's session such a field is
 *   what an import, a template or a paste brought, and tells nobody (the owner, 2026-12-11).
 * - Of a long history only the last `HISTORY_READ` changes are read, and the document as it was before them.
 * - What cannot be read fails the delivery, which is tried again; its events are published once by their ids.
 * - Only people the author may find in the directory are named. A removal is published for whoever it names, whoever
 *   removes it. Whether they may read the document is not asked
 *   here: the event reaches every reader of the file and must not tell them who else may read it. MN1 asks when the
 *   delay ends, and someone who cannot read it is not told (the owner, 2026-12-11; decision 0094's amendment).
 */
export async function publishMentionChanges(telling: MentionTelling, actor: Omit<ExecutionContext, "scopes">, file: string, commit: MentionCommit,
  change: ReturnType<typeof compareMentions>, eventId: (type: string, key: string, revision: number) => string) {
  const { workspace } = actor;
  const { revision } = commit;
  const context: ExecutionContext = { ...actor, scopes: [] };
  // A removal reveals nothing the text and the mention's own event did not, and must not wait on the remover's view of
  // the directory: whoever takes a mention out, it tells nobody.
  for (const mention of change.removed) {
    const data: MentionRemoved = { mention: mentionRefOf(workspace, file, mention), reason: "removed", order: revision };
    await telling.events.publish(context, officeMentionEvents.removed.type, data, { subject: file, id: eventId(officeMentionEvents.removed.type, mentionKeyOf(mention), revision) });
  }
  const told: { mention: FoundMention; author: ExecutionContext["actor"]; putBackAfter?: number }[] = [];
  const begin = Math.max(FIRST_REVISION, revision - 1 - HISTORY_READ);
  const idOf = (mention: FoundMention) => mention.anchor.mentionId;
  const first = await firstNamed(change.created.map(idOf), begin, revision, commit.changes);
  const makerOf = (by: PastChange) => by.metadata?.[MADE_BY] as ChangeMaker | undefined;
  // The database keeps whole seconds.
  const since = (by: PastChange) => Math.max(0, (commit.createTime ?? 0) - (by.createTime ?? 0)) * 1000;
  let candidates = change.created.filter((mention) => {
    const by = first.get(idOf(mention));
    if (!by) return false;
    return by.revision === revision ? tells(mention, file, actor.channel) : since(by) <= MOST_MENTION_DELAY_SECONDS * 1000 && tells(mention, file, makerOf(by)?.channel);
  });
  if (candidates.length) {
    const there = new Set(idsIn(JSON.stringify(await commit.contentAt(begin)) ?? "", new Set(candidates.map(idOf))));
    candidates = candidates.filter((mention) => !there.has(idOf(mention)));
  }
  // How each was first written, the newest first: those are the ones whose delay may still run.
  const written = new Map<number, Promise<Map<string, FoundMention>>>();
  for (const mention of candidates.sort((left, right) => first.get(idOf(right))!.revision - first.get(idOf(left))!.revision)) {
    const by = first.get(idOf(mention))!;
    if (by.revision === revision) { told.push({ mention, author: actor.actor }); continue; }
    if (!written.has(by.revision)) {
      if (written.size >= CHECKED) break;
      written.set(by.revision, commit.contentAt(by.revision).then((content) => new Map(mentionsOf(commit.kind, file, content).map((each) => [mentionKeyOf(each), each]))));
    }
    const was = (await written.get(by.revision)!).get(mentionKeyOf(mention)), made = makerOf(by);
    if (!was || !tells(was, file, made?.channel)) continue;
    told.push({ mention, putBackAfter: since(by), author: { id: by.userID, name: by.userID, kind: made?.kind ?? "person", ...(made?.agent ? { agent: made.agent } : {}) } });
  }
  // Only who is told depends on what the mention's author may find in the directory.
  const named = new Map<string, Set<string>>();
  for (const author of new Map(told.map((entry) => [entry.author.id, entry.author])).values()) {
    named.set(author.id, await findable(telling, { ...actor, actor: author }, [...new Set(told.filter((entry) => entry.author.id === author.id).map((entry) => entry.mention.person))]));
  }
  for (const { mention, author, putBackAfter } of told) {
    if (!named.get(author.id)?.has(mention.person)) continue;
    const data: MentionCreated = { mention: mentionRefOf(workspace, file, mention), author: authorOf(author), readable: true, order: revision, ...(putBackAfter !== undefined ? { putBackAfter } : {}) };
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
      ...(mention.sheetId !== undefined ? { sheetId: mention.sheetId } : {}),
      ...(mention.row !== undefined && mention.column !== undefined ? { cell: cellAddress(mention.row, mention.column) } : {}),
      ...(mention.pageId !== undefined ? { pageId: mention.pageId } : {}),
      ...(mention.elementId !== undefined ? { elementId: mention.elementId } : {}),
      ...(mention.threadId !== undefined ? { threadId: mention.threadId } : {}),
      ...(mention.commentId !== undefined ? { commentId: mention.commentId } : {}),
      ...(mention.withoutNotifying ? { withoutNotifying: true as const } : {}),
    }];
  });
}

/**
 * A text with each mention's name as the directory has it now, for a program reading the text (PEO-004, PAT-05): the
 * field's own text is "@" and the name as it was written.
 */
export function withCurrentNames(body: IDocumentBody | undefined, names: ReadonlyMap<string, string>): IDocumentBody | undefined {
  if (!body || !names.size) return body;
  const fields = rangesOf(body).flatMap((range) => { const said = mentionOfRange(range); return said ? [{ range, person: said.person }] : []; })
    .sort((left, right) => right.range.startIndex - left.range.startIndex);
  if (!fields.length) return body;
  let stream = body.dataStream;
  let paragraphs = (body.paragraphs ?? []).map((paragraph) => ({ ...paragraph }));
  for (const { range, person } of fields) {
    const name = names.get(person);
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
