import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { officeMentionCapabilities, officeMentionSchema, type OfficeMention, type OfficeMentions } from "@open-workspace/core/office-mention";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import { commentMentionAnchor, commentMentions } from "../comment-mentions.ts";
import type { OfficeComments } from "../comments.ts";
import { listedMentions, mentionsOf, type FoundMention, type MentioningKind } from "../mentions.ts";
import { capability, command, id, kinds, query, ToolInputError } from "./define.ts";
import { emptySmartDocument, newDocument, openDocument, previewOf as docPreview } from "./docs.ts";
import type { ToolKit } from "./kit.ts";
import { mentionable, type MentionableOptions } from "./mentionable.ts";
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
 * 0094, point 6): the call is refused and says so, and the caller chooses. `withoutNotifying` keeps the mention quiet;
 * `share` gives the person access through Drive after checking where the mention will be written.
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
/** A smart table and a board keep no mentions in their text yet; their comments do. */
const COMMENTED = ["base", "board"];
const mentioningKind = (kind: string): MentioningKind => kind === "sheet" ? "sheet" : kind === "slide" ? "slide" : "doc";

interface MentionCreate {
  id: string; person: string;
  sheetId?: string; cell?: string; pageId?: string; elementId?: string;
  replace?: string; text?: string;
  withoutNotifying?: boolean;
  share?: "viewer" | "commenter" | "editor";
}

export interface MentionToolsOptions extends MentionableOptions {
  kit: ToolKit;
  published: Pick<Documents, "read">;
  prepareShare(context: ExecutionContext, file: string, person: string, role: NonNullable<MentionCreate["share"]>): Promise<() => Promise<void>>;
  snapshots: Pick<Documents, "read">;
  /** The comments of the documents; absent without collaboration, where there are none. */
  comments?: OfficeComments;
}

export function mentionTools({ kit, authorization, snapshots, names, findable, comments, published, prepareShare }: MentionToolsOptions): Capability[] {
  const named = mentionable({ authorization, names, findable });
  return [
    capability<{ id: string }>({
      ...query, id: officeMentionCapabilities.list,
      acts: [{ act: "read", resource: "drive.file", target: "id" }],
      description: "Lists the people mentioned in the text of a doc, a smart doc, a spreadsheet or a presentation, and in the comments of any document of the editors, as they are saved: for each mention the person's id and their name now, its anchor as office.mention.created and office.mention.removed name it, and where it is (the segment of a document; the sheet's id and the cell of a spreadsheet; the slide and the element of a presentation; the shape in any of them; for a comment, its thread and its own id). A mention is one picked with @ in the editor, or written with office.mention.create or the office.comment capabilities; text that only looks like one is not listed.",
      input: { type: "object", required: ["id"], properties: { id } },
      output: { type: "object", required: ["id", "revision", "mentions"], properties: { id: { type: "string" }, revision: { type: "integer" }, mentions: { type: "array", items: officeMentionSchema } } },
    }, async ({ id: given }, context): Promise<OfficeMentions> => {
      const file = await kit.fileOf(context, given, ...KINDS, ...COMMENTED);
      const { snapshot, revision } = await snapshots.read(callerOf(context), file.id);
      const found: FoundMention[] = KINDS.includes(file.kind) ? mentionsOf(mentioningKind(file.kind), file.id, snapshot) : [];
      for (const thread of await comments?.threads(context, file.id) ?? []) {
        for (const comment of thread.comments) {
          for (const { person, label, withoutNotifying } of commentMentions(file.id, comment.content).values()) {
            found.push({ person, label, anchor: commentMentionAnchor(file.id, comment.commentId), threadId: thread.threadId, commentId: comment.commentId, ...(withoutNotifying ? { withoutNotifying } : {}) });
          }
        }
      }
      return { id: file.id, revision: revision ?? 0, mentions: await listedMentions(await names(context, found.map((mention) => mention.person)), found) };
    }),
    capability<MentionCreate>({
      ...command, id: officeMentionCapabilities.create, idempotent: false,
      acts: [{ act: "edit", resource: "drive.file", target: "id" }, { act: "share", resource: "drive.file", target: "id", when: "share", reaches: ["people"] }],
      description: "Mentions a person in the text of a doc, a smart doc, a spreadsheet's cell, or a shape, text box or placeholder of a document, a sheet or a slide, as picking them after an @ does. Give the person's id, from organization.people.search. The mention takes the place of `replace`, its first occurrence in that text, or goes at the end, after `text`. The person is told once, after the organization's delay; notifications.mention.undo takes the telling back before. A person who cannot read the document is refused with the reason person_cannot_read and nothing is written: give their role in share, or mention them with withoutNotifying. Not possible in a formula. Answers with the mention as office.mention.list gives it.",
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
          share: { enum: ["viewer", "commenter", "editor"], description: "If the person cannot read the file, grant them this role through Drive once the mention is published. A review draft cannot grant access." },
          withoutNotifying: { type: "boolean", description: "Mention the person and tell them nothing, now or later." },
        },
      },
      output: { type: "object", required: ["id", "mention"], properties: { id: { type: "string" }, mention: officeMentionSchema } },
    }, async (input, context): Promise<{ id: string; mention: OfficeMention }> => {
      if (input.replace !== undefined && input.text !== undefined) throw new ToolInputError("Give either `replace` or `text`.");
      const file = await kit.fileOf(context, input.id, ...KINDS);
      if (input.share && input.withoutNotifying) throw new ToolInputError("Choose either share or withoutNotifying.");
      const role = input.share;
      const { name, needsShare } = await named(context, file.id, input.person, input.withoutNotifying, Boolean(role));
      const mentionId = randomUUID();
      const mention: MentionToPlace = {
        person: { id: input.person, name }, writing: { unit: file.id, mentionId, ...(input.withoutNotifying ? { withoutNotifying: true } : {}) },
        ...(input.replace !== undefined ? { replace: input.replace } : {}), ...(input.text !== undefined ? { text: input.text } : {}),
      };
      const kind = mentioningKind(file.kind);
      const misplaced = kind === "doc" ? input.sheetId ?? input.cell ?? input.pageId : kind === "sheet" ? input.pageId : input.sheetId ?? input.cell;
      if (misplaced !== undefined) throw new ToolInputError(kind === "doc" ? "A document's text has no sheets, cells or slides: give `elementId` for a shape, or neither." : kind === "sheet" ? "A spreadsheet has no slides: give `cell` or `elementId`." : "A presentation has no cells: give `pageId` and `elementId`.");
      const grant = needsShare && role ? await prepareShare(context, file.id, input.person, role) : undefined;
      const kept = (data: unknown) => mentionsOf(kind, file.id, data).find((entry) => entry.anchor.mentionId === mentionId);
      const capabilityId = officeMentionCapabilities.create;
      const found = kind === "doc"
        ? await kit.change(context, capabilityId, file, documentsOfText, async (api, document) => { await mentionInDocument(api, document, input.elementId, mention); return kept(document.save()); })
        : kind === "sheet"
          ? await kit.change(context, capabilityId, file, workbooks, (api, workbook) => { mentionInWorkbook(api, workbook, input, mention); return kept(workbook.save()); })
          : await kit.change(context, capabilityId, file, presentations, (api, deck) => { mentionInPresentation(api, deck, input, mention); return kept(deck.save()); });
      if (!found) throw new WorkspaceError("internal", "The document did not keep the mention.");
      if (grant) {
        // The routed write may have been held for review since it was checked. Only a published mention grants access.
        const stored = await published.read(callerOf(context), file.id);
        if (!kept(stored.snapshot)) throw new WorkspaceError("precondition_failed", "The mention was not published. The file was not shared.", {
          detail: { reason: "mention_not_published", mentionId }, retryable: false,
        });
        try { await grant(); }
        catch (error) {
          throw new WorkspaceError(error instanceof WorkspaceError ? error.code : "unavailable", "The mention was saved, but sharing could not be confirmed. Check access before retrying the grant.", {
            detail: { reason: "mention_saved_share_unconfirmed", mentionId, file: file.id, person: input.person },
            hint: "Check the person's role and use `drive.access.grant` if needed.", hintCapabilities: ["drive.access.grant"], retryable: false,
          });
        }
      }
      const [listed] = await listedMentions(new Map([[input.person, name]]), [found]);
      return { id: file.id, mention: listed };
    }),
  ];
}
