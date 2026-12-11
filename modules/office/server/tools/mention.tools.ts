import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import { MENTION_CANNOT_READ, officeMentionCapabilities, officeMentionSchema, writableMentionName, type OfficeMention, type OfficeMentions } from "@open-workspace/core/office-mention";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import { listedMentions, mentionsOf, type MentioningKind } from "../mentions.ts";
import { capability, command, id, kinds, query, ToolInputError } from "./define.ts";
import { emptySmartDocument, newDocument, openDocument, previewOf as docPreview } from "./docs.ts";
import type { ToolKit } from "./kit.ts";
import { mentionInDocument, mentionInPresentation, mentionInWorkbook, type MentionToPlace } from "./mention-place.ts";
import type { UnitKind } from "./session.ts";
import { openWorkbook, previewOf as sheetPreview, type Workbook } from "./sheets.ts";
import { presentations } from "./slide.tools.ts";

/*
 * Mentions for programs (MN2): the people a document's text names, and naming one. A program that writes a mention is
 * an author picking the person: they are told after the organization's delay like anyone a person picks, and the
 * caller can undo it meanwhile (`notifications.mention.undo`). The document tools that write plain text never make a
 * mention of an "@" in it: only this capability names a person by id.
 *
 * Someone who cannot read the document is not written without a word, as the page asks before it writes (decision
 * 0094, point 6): the call is refused and says so, and the caller chooses. `withoutNotifying` is the one choice there is
 * so far; `share`, which gives the person access as drive.access.grant does, comes with OD4 and belongs beside it.
 */

const documentsOfText: UnitKind<ReturnType<typeof openDocument>> = {
  type: kinds.doc,
  open: (api, file, snapshot) => snapshot === undefined
    ? (file.kind === "smartdoc" ? emptySmartDocument(api, file.id, file.name) : newDocument(api, file.id, file.name, undefined))
    : openDocument(api, file.id, file.name, snapshot),
  save: (document) => document.save(), preview: (document) => docPreview(document.save()),
};
const workbooks: UnitKind<Workbook> = {
  type: kinds.sheet, open: (api, file, snapshot) => openWorkbook(api, file.id, file.name, snapshot), save: (workbook) => workbook.save(), preview: sheetPreview,
};

const KINDS = ["doc", "smartdoc", "sheet", "slide"];
const mentioningKind = (kind: string): MentioningKind => kind === "sheet" ? "sheet" : kind === "slide" ? "slide" : "doc";

interface MentionCreate {
  id: string; person: string;
  sheetId?: string; cell?: string; pageId?: string; elementId?: string;
  replace?: string; text?: string;
  withoutNotifying?: boolean;
}

export interface MentionToolsOptions {
  kit: ToolKit;
  /** Decides whether the person named may read the document, as it is asked again when the mention's delay ends (MN1). */
  authorization(): Pick<Authorization, "check"> | undefined;
  snapshots: Pick<Documents, "read">;
  /** The names the directory has now for the people named, those the caller may find (PAT-05, BP51). */
  names(context: ExecutionContext, people: string[]): Promise<Map<string, string>>;
  /** Of those named, the people the caller may mention, by the same rule the commit's delivery asks. */
  findable(context: ExecutionContext, people: string[]): Promise<Set<string>>;
}

export function mentionTools({ kit, authorization, snapshots, names, findable }: MentionToolsOptions): Capability[] {
  async function mayRead(workspace: string, person: string, file: string) {
    const decides = authorization();
    if (!decides) return true;
    const reader: ExecutionContext = { workspace, actor: { id: person, name: person, kind: "person" }, scopes: ["read"], channel: "automation", requestId: randomUUID() };
    try {
      await decides.check(reader, { workspace, type: FILE_RESOURCE_TYPE, id: file }, "read");
      return true;
    } catch (error) {
      if (error instanceof WorkspaceError && (error.code === "not_found" || error.code === "forbidden")) return false;
      throw error;
    }
  }

  return [
    capability<{ id: string }>({
      ...query, id: officeMentionCapabilities.list,
      acts: [{ act: "read", resource: "drive.file", target: "id" }],
      description: "Lists the people mentioned in the text of a doc, a smart doc, a spreadsheet or a presentation, as the document is saved: for each mention the person's id and their name now, its anchor as office.mention.created and office.mention.removed name it, and where it is (the segment of a document; the sheet's id and the cell of a spreadsheet; the slide and the element of a presentation; the shape in any of them). A mention is a field picked with @ in the editor or written with office.mention.create; text that only looks like one is not listed.",
      input: { type: "object", required: ["id"], properties: { id } },
      output: { type: "object", required: ["id", "revision", "mentions"], properties: { id: { type: "string" }, revision: { type: "integer" }, mentions: { type: "array", items: officeMentionSchema } } },
    }, async ({ id: given }, context): Promise<OfficeMentions> => {
      const file = await kit.fileOf(context, given, ...KINDS);
      const { snapshot, revision } = await snapshots.read(callerOf(context), file.id);
      const found = mentionsOf(mentioningKind(file.kind), file.id, snapshot);
      return { id: file.id, revision: revision ?? 0, mentions: await listedMentions(await names(context, found.map((mention) => mention.person)), found) };
    }),
    capability<MentionCreate>({
      ...command, id: officeMentionCapabilities.create, idempotent: false,
      acts: [{ act: "edit", resource: "drive.file", target: "id" }],
      description: "Mentions a person in the text of a doc, a smart doc, a spreadsheet's cell, or a shape, text box or placeholder of a document, a sheet or a slide, as picking them after an @ does. Give the person's id, from organization.people.search. The mention takes the place of `replace`, its first occurrence in that text, or goes at the end, after `text`. The person is told once, after the organization's delay; notifications.mention.undo takes the telling back before. A person who cannot read the document is refused with the reason person_cannot_read and nothing is written: give them access first with drive.access.grant, or mention them with withoutNotifying. Not possible in a formula. Answers with the mention as office.mention.list gives it.",
      input: {
        type: "object", required: ["id", "person"], additionalProperties: false,
        properties: {
          id, person: { type: "string", minLength: 1, maxLength: 200, description: "The person's directory id." },
          sheetId: { type: "string", minLength: 1, description: "For a spreadsheet: the worksheet's id, as office.range.list gives it. Left out, it is the first sheet." },
          cell: { type: "string", pattern: "^[A-Z]{1,3}[1-9][0-9]{0,6}$", description: "For a spreadsheet: the cell, such as B2." },
          pageId: { type: "string", minLength: 1, description: "For a presentation: the slide's id, as office.slide.read gives it." },
          elementId: { type: "string", minLength: 1, description: "The shape, text box or placeholder to write in: on the slide, on the sheet, or in the document. Left out for a document, the mention goes in its text." },
          replace: { type: "string", minLength: 1, maxLength: 500, description: "Words of that text the mention takes the place of, exactly as they are there. Give this or text." },
          text: { type: "string", minLength: 1, maxLength: 5000, pattern: "^[^\\u0000-\\u001f]*$", description: "Words to write before the mention, at the end of that text, on one line. Give this or replace." },
          withoutNotifying: { type: "boolean", description: "Mention the person and tell them nothing, now or later." },
        },
      },
      output: { type: "object", required: ["id", "mention"], properties: { id: { type: "string" }, mention: officeMentionSchema } },
    }, async (input, context): Promise<{ id: string; mention: OfficeMention }> => {
      if (input.replace !== undefined && input.text !== undefined) throw new ToolInputError("Give either `replace` or `text`.");
      const file = await kit.fileOf(context, input.id, ...KINDS);
      const name = (await findable(context, [input.person])).has(input.person) ? (await names(context, [input.person])).get(input.person) : undefined;
      // Someone the caller may not find and someone who does not exist get one answer (BP51).
      if (name === undefined) throw new WorkspaceError("not_found", "There is no such person in your directory.", { hint: "Find the person's id with `organization.people.search`.", hintCapabilities: ["organization.people.search"] });
      if (!writableMentionName(name)) throw new ToolInputError("This person's name cannot be written in a document.");
      if (!input.withoutNotifying && !await mayRead(context.workspace, input.person, file.id)) {
        throw new WorkspaceError("precondition_failed", `${name} cannot open this document, so nothing was written and nobody was told.`, {
          detail: { reason: MENTION_CANNOT_READ, person: input.person }, retryable: false,
          hint: "Give them access with `drive.access.grant` first, or mention them with withoutNotifying set to true.", hintCapabilities: ["drive.access.grant"],
        });
      }
      const mentionId = randomUUID();
      const mention: MentionToPlace = {
        person: { id: input.person, name }, writing: { unit: file.id, mentionId, ...(input.withoutNotifying ? { withoutNotifying: true } : {}) },
        ...(input.replace !== undefined ? { replace: input.replace } : {}), ...(input.text !== undefined ? { text: input.text } : {}),
      };
      const kind = mentioningKind(file.kind);
      const misplaced = kind === "doc" ? input.sheetId ?? input.cell ?? input.pageId : kind === "sheet" ? input.pageId : input.sheetId ?? input.cell;
      if (misplaced !== undefined) throw new ToolInputError(kind === "doc" ? "A document's text has no sheets, cells or slides: give `elementId` for a shape, or neither." : kind === "sheet" ? "A spreadsheet has no slides: give `cell` or `elementId`." : "A presentation has no cells: give `pageId` and `elementId`.");
      const kept = (data: unknown) => mentionsOf(kind, file.id, data).find((entry) => entry.anchor.mentionId === mentionId);
      const capabilityId = officeMentionCapabilities.create;
      const found = kind === "doc"
        ? await kit.change(context, capabilityId, file, documentsOfText, async (api, document) => { await mentionInDocument(api, document, input.elementId, mention); return kept(document.save()); })
        : kind === "sheet"
          ? await kit.change(context, capabilityId, file, workbooks, (api, workbook) => { mentionInWorkbook(api, workbook, input, mention); return kept(workbook.save()); })
          : await kit.change(context, capabilityId, file, presentations, (api, deck) => { mentionInPresentation(api, deck, input, mention); return kept(deck.save()); });
      if (!found) throw new WorkspaceError("internal", "The document did not keep the mention.");
      const [listed] = await listedMentions(new Map([[input.person, name]]), [found]);
      return { id: file.id, mention: listed };
    }),
  ];
}
