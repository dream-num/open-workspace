import type { JsonSchema } from "./capability.ts";
import type { MentionAnchor } from "./mention.ts";

export const OFFICE_COMMENT_REACTION_CHANGED = "office.comment.reaction.changed";

/*
 * A mention in the text of an Office document (MN2; decision 0094, points 4 and 6; PEO-003 to PEO-007). What the
 * Office editors in the page and the Office module on the server both read, so that both read a mention alike.
 *
 * In a document's body, a cell's text and a shape's text a mention is the Univer SDK's own `FIELD` custom range, as the
 * owner's integration note writes it: the text between its two boundary marks is "@" and the name as it was when the
 * person was picked, and the field's instruction carries the person's id, `APP_MENTION "<id>"`. Only a field picked
 * from the panel is a mention: "@Bob" typed or pasted as text is none (PAT-06). The name shown to programs is drawn
 * from the id when read (PEO-004, PAT-05).
 *
 * The panel gives each field a mention id of its own (`mentionId`), so a mention has an anchor of its own: the
 * document's unit and that id. Two authors' mentions of one person in one document are two mentions, each held and
 * told on its own (MN1's review). Where it stands, a segment, a sheet or a slide's page, is its location and not part of
 * who it is. The SDK gives a pasted field a new range id but copies its properties, so a field copied, pasted or moved
 * within the document keeps its mention id and is the same mention. The server finds a document's mentions in
 * what was committed and compares them before and after each commit: it never takes a page's word for them.
 *
 * A person is told only of a mention someone newly picked for them (MN2, decided for the package): the panel writes
 * the document's unit into the field as `pickedIn`, and a field that arrives from another document, by a copy, a
 * template, an import or a paste, keeps the unit it was picked in and tells nobody. A field without `pickedIn` is
 * taken as picked where it stands when a program's change wrote it (decision 0094, point 6), and as text that came
 * with an import or a paste when an editor's did.
 *
 * Mentions are off inside a formula: a field there is refused by the server, and the page does not offer the panel.
 *
 * In a comment (MN3; decision 0094, point 5) a mention is the SDK's own `MENTION` custom range instead, the person's id
 * as its `rangeId`, in the comment's text. It is named by the comment and the person: however often one comment names
 * someone, they are told once. Its `properties` carry the same `pickedIn`, `mentionId` and `withoutNotifying`.
 */

/** The field type, and the start of the instruction, that make a `FIELD` custom range a mention of a person. */
export const OFFICE_MENTION_FIELD = "APP_MENTION";

/** The field's property naming the unit the mention was picked in: only there does it tell anyone. */
export const OFFICE_MENTION_PICKED_IN = "pickedIn";
/** The field's property holding the mention's own id, which copies of the field keep; its range id where absent. */
export const OFFICE_MENTION_ID = "mentionId";

/**
 * The field's property, `true`, of a mention its author chose to make without notifying the person (the owner,
 * 2026-12-11): it is a mention like any other to read, and tells nobody, now or when it is taken out and put back.
 */
export const OFFICE_MENTION_WITHOUT_NOTIFYING = "withoutNotifying";

/** The field's instruction for a person, by their directory id. */
export const officeMentionInstruction = (person: string) => `${OFFICE_MENTION_FIELD} "${encodeURIComponent(person)}"`;

/** The most letters a mention's own id, or the unit a field names, may have; what the editors write has 36. */
const MOST_ID = 128;
/**
 * Whether a value of a field can stand as an id: a short string of whole characters, with no control characters. A
 * document's fields are whatever its editors wrote, and an id becomes part of an address and of a key: a field whose
 * id is none is no mention, and says nothing about the others.
 */
export const isOfficeMentionId = (value: unknown, most = MOST_ID): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= most && !/[\u0000-\u001f\u007f]/.test(value) && !/\p{Surrogate}/u.test(value);

/** The person a field's instruction names; `undefined` when it is not a mention's instruction. */
export function officeMentionPerson(instruction: unknown): string | undefined {
  if (typeof instruction !== "string") return undefined;
  const match = /^APP_MENTION "([^"]+)"$/.exec(instruction.trim());
  if (!match) return undefined;
  try {
    const person = decodeURIComponent(match[1]);
    return isOfficeMentionId(person, 256) ? person : undefined;
  } catch {
    return undefined;
  }
}

/** What whoever writes a mention, the panel in the page or the capability, says of it beside the person. */
export interface OfficeMentionWriting {
  /** The document's unit it is picked in. */
  unit: string;
  mentionId: string;
  withoutNotifying?: boolean;
}

/** The properties of the `FIELD` range a mention is. */
export const officeMentionProperties = (person: string, writing: OfficeMentionWriting): Record<string, unknown> => ({
  fieldType: OFFICE_MENTION_FIELD, instruction: officeMentionInstruction(person), sourceKind: "complex",
  [OFFICE_MENTION_PICKED_IN]: writing.unit, [OFFICE_MENTION_ID]: writing.mentionId,
  ...(writing.withoutNotifying ? { [OFFICE_MENTION_WITHOUT_NOTIFYING]: true } : {}),
});

/**
 * How a mention looks in the text: the color and the tint of Google's person chip, since the SDK draws a field as
 * text only (docs/ui/editor.md, "Mentions in the text"). Kept in the document, so it reads the same for everyone.
 */
export const OFFICE_MENTION_STYLE = { cl: { rgb: "#0b57d0" }, bg: { rgb: "#e9eef6" } } as const;

/** Whether a name can be written in a field: not empty, and without control characters or line separators. */
export const writableMentionName = (name: string) => Boolean(name.trim()) && !/[\u0000-\u001f\u007f\u2028\u2029]/.test(name);

/** The kind of place a mention is in: a document's text, a cell's text, the text of a shape, wherever the shape is, or a comment. */
export type OfficeMentionPlace = "text" | "cell" | "shape" | "comment";
export const officeMentionPlaces: readonly OfficeMentionPlace[] = ["text", "cell", "shape", "comment"];

/** Which mention it is, in a document of the editors, by ids that stay through edits, copies within it and moves. */
export interface OfficeMentionAnchor {
  place: OfficeMentionPlace;
  /** The document's unit, which is the file's id. */
  unit: string;
  /** The mention's own id: the field's `mentionId`, or its range id where it has none. In a comment, the comment's id. */
  mentionId: string;
}

/** The properties of the `MENTION` range a mention in a comment is. The person is its `rangeId`, not among them. */
export const officeCommentMentionProperties = (writing: Pick<OfficeMentionWriting, "unit" | "mentionId" | "withoutNotifying">): Record<string, unknown> => ({
  [OFFICE_MENTION_PICKED_IN]: writing.unit, [OFFICE_MENTION_ID]: writing.mentionId,
  ...(writing.withoutNotifying ? { [OFFICE_MENTION_WITHOUT_NOTIFYING]: true } : {}),
});

/** Where a mention stands now, besides who it is: a document's segment (`body`, or a header's or footer's id), or a sheet's id. */
export interface OfficeMentionLocation extends OfficeMentionAnchor {
  subUnit: string;
}

/** The segment a document's main text is named by in an anchor. */
export const OFFICE_MENTION_BODY = "body";

/** A mention's anchor as `MentionAnchor` carries it: its place as the kind, the unit and the mention's id as one. */
export function officeMentionAnchor(anchor: OfficeMentionAnchor): MentionAnchor {
  return { kind: anchor.place, id: [anchor.unit, anchor.mentionId].map(encodeURIComponent).join("/") };
}

/** The anchor a `MentionAnchor` names, when it is one of Office's. */
export function officeMentionAnchorOf(anchor: MentionAnchor | undefined): OfficeMentionAnchor | undefined {
  if (!anchor || !officeMentionPlaces.includes(anchor.kind as OfficeMentionPlace)) return undefined;
  const parts = anchor.id.split("/");
  if (parts.length !== 2) return undefined;
  try {
    const [unit, mentionId] = parts.map(decodeURIComponent);
    return unit && mentionId ? { place: anchor.kind as OfficeMentionPlace, unit, mentionId } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The kind a mention's notification is kept under, by its anchor's kind. The kinds of text of a document are one: a
 * mention moved from the text to a shape is the same mention, so what takes it out there finds what was held here.
 */
export const mentionKeyKind = (kind: string): string => kind === "cell" || kind === "shape" ? "text" : kind;

/** The capabilities for programs: a document's mentions listed, and one written. */
export const officeMentionCapabilities = { list: "office.mention.list", create: "office.mention.create" } as const;

/** One mention in a document, as a program reads it. */
export interface OfficeMention {
  /** Whom it names: the id, and the name as the directory has it now; a former member keeps the name written. */
  person: { id: string; name: string };
  /** Its anchor, as the mention events name it. */
  anchor: MentionAnchor;
  place: OfficeMentionPlace;
  /** For text, the segment; for a cell, the sheet's id and the cell's address, such as B2; for a shape, its id, and the slide's page or the sheet it is on; for a comment, its thread's id and its own. */
  segment?: string;
  sheetId?: string;
  cell?: string;
  pageId?: string;
  elementId?: string;
  threadId?: string;
  commentId?: string;
  /** The author chose to tell nobody of it. */
  withoutNotifying?: true;
}

/** Why `office.mention.create` wrote nothing, in the refusal's detail: the person cannot read the document. */
export const MENTION_CANNOT_READ = "person_cannot_read";

/** What `office.mention.list` answers. */
export interface OfficeMentions {
  id: string;
  revision: number;
  mentions: OfficeMention[];
}

const string = { type: "string" } as const;

export const officeMentionSchema: JsonSchema = {
  type: "object", required: ["person", "anchor", "place"],
  properties: {
    person: { type: "object", required: ["id", "name"], properties: { id: string, name: string }, description: "Whom it names: the directory id and the current name." },
    anchor: { type: "object", required: ["kind", "id"], properties: { kind: string, id: string }, description: "The mention's anchor, as office.mention.created names it." },
    place: { type: "string", enum: [...officeMentionPlaces], description: "text in a document, cell in a sheet, shape for the text of a shape or a text box, comment for a comment, in any of them." },
    segment: { type: "string", description: "For text: body, or the header's or footer's id." },
    sheetId: { type: "string", description: "For a cell, and for a shape on a sheet: the worksheet's stable id." },
    cell: { type: "string", description: "For a cell: its address, such as B2." },
    pageId: { type: "string", description: "For a shape on a slide: the slide's id." },
    elementId: { type: "string", description: "For a shape: its id. For a table on a slide, the table's." },
    threadId: { type: "string", description: "For a comment: its thread's id, as office.comment.list gives it." },
    commentId: { type: "string", description: "For a comment: its own id." },
    withoutNotifying: { type: "boolean", description: "Set when its author chose to tell nobody of it." },
  },
};
