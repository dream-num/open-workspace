import { randomUUID } from "node:crypto";
import { UnitObject } from "@univerjs/protocol";
import type { IDocumentData, IMutationInfo } from "@univerjs/core";
import type { Subject } from "@open-workspace/core/access";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Part, PartLine } from "@open-workspace/core/parts";
import { REQUEST_RESOURCE } from "@open-workspace/core/request";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Requests } from "@open-workspace/server-core/requests";
import type { Collaboration } from "../collaboration.ts";
import { getBaseDashboardPermissionObjectId, getBaseFieldPermissionObjectId, getBaseRecordPermissionObjectId, getBaseTablePermissionObjectId, getBaseViewPermissionObjectId } from "@univerjs-pro/bases";
import { getBoardElementPermissionObjectId } from "@univerjs-pro/boards";
import { getSlideElementPermissionObjectId, getSlidePagePermissionObjectId, PageTypeEnum, SLIDE_MASTER_VIEW_PERMISSION_OBJECT_ID } from "@univerjs-pro/slides";
import { getTopLevelSectionBreaks, getDocumentEntityPermissionObjectId, getDocumentParagraphPermissionObjectId, getDocumentSectionPermissionObjectId } from "@univerjs/docs";
import { heldIn } from "../parts-content.ts";
import { bindingsOf, objectTypeOf, PART_TYPE, permissionPrefix, rebinding, type Binding } from "../parts.ts";
import { parsedReference } from "./ranges.ts";
import { capability, command, query } from "./define.ts";

/*
 * Protected parts for programs (PP1, decision 0095): what the editors' protection panels do, as capabilities on every
 * channel (the owner's decision 3 of 2026-12-11), each authorized by the authorization service and audited by the
 * pipeline. A program protects a range or a sheet of a workbook, or an object of another document by its id, names
 * people on a part, takes them off, removes a protection, and asks for access to a part it may not change, which the
 * one who protected it and the file's owner receive and grant.
 */

const file = { type: "string", description: "The document's file id, as drive.file.list gives it." };
const partId = { type: "string", description: "The protected part's id, as office.part.list gives it." };
const subject = {
  type: "object", required: ["kind"], additionalProperties: false,
  description: "Who: a person or service account as user, a group, members for everyone in the organization, or a set of people a module keeps, such as organization.role.",
  properties: { kind: { type: "string", description: "user, group, members, organization.role, organization.audience, chat.conversation." }, id: { type: "string" } },
};
const reach = { enum: ["all", "named"], description: "all: everyone who may edit the document; named: only whoever protected it, the people the protection names and the file's owner." };
const partView = {
  type: "object", required: ["id", "kind", "name", "line", "createdBy", "version", "you"],
  properties: {
    id: { type: "string" }, kind: { type: "string", description: "sheet.range, sheet, doc.section, slide.page, slide.element, board.element, base.table, ..." },
    name: { type: "string" }, line: { type: "object", description: "Who passes it: `edit` for changing it, `actions` for its own actions such as sort." },
    where: { type: "object", description: "Where the document holds it: a sheet's name and its range, or an object's id." },
    createdBy: { type: "string" }, createdAt: { type: "integer" }, version: { type: "integer" },
    you: { type: "object", description: "What the caller may do with it: view, edit, manage, and whether they pass its line." },
    people: { type: "array", description: "Who it names, where the caller may see who has access.", items: { type: "object" } },
  },
};
const subjectOf = (given: { kind: string; id?: string }): Subject => given.kind === "members" ? { kind: "members" } : { kind: given.kind, id: String(given.id ?? "") } as Subject;

/** A sheet's name and its id in a workbook's content. */
const sheetsOf = (snapshot: unknown) => {
  const workbook = snapshot as { sheetOrder?: string[]; sheets?: Record<string, { id: string; name: string }> } | undefined;
  return (workbook?.sheetOrder ?? Object.keys(workbook?.sheets ?? {})).map((id) => workbook!.sheets![id]).filter(Boolean);
};
const columnName = (index: number) => { let name = ""; for (let left = index + 1; left > 0; left = Math.floor((left - 1) / 26)) name = String.fromCharCode(65 + ((left - 1) % 26)) + name; return name; };
const a1 = (range: { startRow: number; endRow: number; startColumn: number; endColumn: number }) =>
  `${columnName(range.startColumn)}${range.startRow + 1}:${columnName(range.endColumn)}${range.endRow + 1}`;

/** Where the content holds a part, in words a program uses again. */
function whereOf(binding: Binding | undefined, snapshot: unknown) {
  if (!binding) return undefined;
  const sheet = binding.subUnitId ? sheetsOf(snapshot).find((entry) => entry.id === binding.subUnitId)?.name : undefined;
  const ranges = Array.isArray(binding.ranges) ? (binding.ranges as { startRow: number; endRow: number; startColumn: number; endColumn: number }[]).map(a1) : undefined;
  return { ...(sheet ? { sheet } : {}), ...(ranges?.length ? { ranges } : {}), ...(binding.objectId ? { object: binding.objectId } : {}) };
}

/** An object a program names: its kind, its own id, and what it is in, where its id alone does not find it. */
interface Named { kind: string; id?: string; in?: string; entity?: string; on?: "slide" | "master" | "layout" }
type Content = Record<string, Record<string, Record<string, Record<string, unknown> | undefined> | undefined> | undefined>;
/** What each editor calls the objects of it that can be protected, and for one inside a page or a table, where those are kept. */
const objects: Record<string, { in: string; id(named: Named & { id: string; in: string }): string; kept?: (named: Named) => [pages: string, own: string] }> = {
  "doc.section": { in: "doc", id: ({ id, in: segment }) => getDocumentSectionPermissionObjectId(segment, id) },
  "doc.paragraph": { in: "doc", id: ({ id, in: segment }) => getDocumentParagraphPermissionObjectId(segment, id) },
  "doc.entity": { in: "doc", id: ({ id, in: segment, entity = "drawing" }) => getDocumentEntityPermissionObjectId(segment, entity, id) },
  "slide.page": { in: "slide", id: ({ id }) => getSlidePagePermissionObjectId(id) },
  "slide.element": { in: "slide", kept: ({ on }) => [on === "master" ? "masterPages" : on === "layout" ? "layoutPages" : "slides", "elements"],
    id: ({ id, in: page, on }) => getSlideElementPermissionObjectId(on === "master" ? PageTypeEnum.Master : on === "layout" ? PageTypeEnum.Layout : PageTypeEnum.Slide, page, id) },
  "slide.master": { in: "slide", id: () => SLIDE_MASTER_VIEW_PERMISSION_OBJECT_ID },
  "base.table": { in: "base", id: ({ id }) => getBaseTablePermissionObjectId(id) },
  "base.field": { in: "base", kept: () => ["tables", "fields"], id: ({ id, in: table }) => getBaseFieldPermissionObjectId(table, id) },
  "base.record": { in: "base", kept: () => ["tables", "records"], id: ({ id, in: table }) => getBaseRecordPermissionObjectId(table, id) },
  "base.view": { in: "base", kept: () => ["tables", "views"], id: ({ id, in: table }) => getBaseViewPermissionObjectId(table, id) },
  "base.dashboard": { in: "base", id: ({ id }) => getBaseDashboardPermissionObjectId(id) },
  "board.element": { in: "board", kept: () => ["pages", "elements"], id: ({ id, in: page }) => getBoardElementPermissionObjectId(page, id) },
};
function objectOf(documentKind: string, named: Named, snapshot: unknown): Pick<Binding, "kind" | "resource" | "objectId" | "objectType"> {
  const found = objects[named.kind];
  if (!found || found.in !== permissionPrefix[documentKind]) throw new WorkspaceError("invalid_input", `A ${documentKind} has no ${named.kind} to protect.`);
  let id = named.id ?? "";
  if (!id && named.kind !== "slide.master") throw new WorkspaceError("invalid_input", `Name the ${named.kind} by its id.`);
  let holder = named.in ?? "";
  if (found.kept && !holder) {
    const [pages, own] = found.kept(named);
    holder = Object.entries((snapshot as Content | undefined)?.[pages] ?? {}).find(([, page]) => page?.[own]?.[id] !== undefined)?.[0] ?? "";
  }
  // Nothing lists the paragraphs and sections of a document by their ids: a program counts them, as it reads them.
  if ((named.kind === "doc.paragraph" || named.kind === "doc.section") && !holder && /^\d{1,6}$/.test(id)) {
    const body = (snapshot as IDocumentData | undefined)?.body;
    id = (named.kind === "doc.paragraph" ? body?.paragraphs?.[Number(id) - 1]?.paragraphId : body && getTopLevelSectionBreaks(body)[Number(id) - 1]?.sectionId) ?? id;
  }
  const object = { kind: named.kind, resource: "", objectId: found.id({ ...named, id, in: holder }), objectType: objectTypeOf(named.kind) };
  if (!heldIn(snapshot, { ...object, permissionId: "", rule: {} })) throw new WorkspaceError("not_found", `There is no such ${named.kind} in this document.`);
  return object;
}

export interface PartToolsOptions {
  authorization: () => Authorization | undefined;
  collaboration: () => Collaboration | undefined;
  documents: Documents;
  requests: () => Requests | undefined;
}

export function partTools(options: PartToolsOptions): Capability[] {
  const service = () => {
    const found = options.authorization();
    const main = options.collaboration();
    if (!found?.createPart || !main?.parts) throw new WorkspaceError("not_configured", "Protected parts need the authorization service and the editors' collaboration.");
    return { authorization: found as Required<Authorization>, main, parts: main.parts };
  };
  const ref = (context: ExecutionContext, id: string) => ({ workspace: context.workspace, type: PART_TYPE, id });
  async function documentOf(context: ExecutionContext, id: string) {
    const found = await options.documents.find(callerOf(context), id);
    if (!found) throw new WorkspaceError("not_found", "There is no such file, or it has not been shared with you.");
    if (!(found.kind in permissionPrefix) && found.kind !== "sheet") throw new WorkspaceError("invalid_input", `${found.name} is not a document of the editors that protects parts.`);
    return found;
  }
  /** The part, when it is one of this file's. */
  async function partOf(context: ExecutionContext, fileId: string, id: string) {
    const [found] = await service().authorization.partsOf(context, PART_TYPE, fileId, { ids: [id], removed: true });
    if (!found) throw new WorkspaceError("not_found", "There is no such protected part in this document.");
    return found;
  }
  async function view(context: ExecutionContext, part: Part, binding: Binding | undefined, snapshot: unknown) {
    const { authorization, parts } = service();
    const decided = (await authorization.decideParts(context, PART_TYPE, part.parent, [part.id], ["view", "edit", "manage"])).get(part.id)!;
    const people = await authorization.partGrants(context, ref(context, part.id)).then((grants) => parts.named(context, grants), () => undefined);
    const where = whereOf(binding, snapshot);
    return {
      id: part.id, kind: part.kind, name: part.name, line: part.line, ...(where ? { where } : {}), createdBy: part.createdBy, createdAt: part.createdAt, version: part.version,
      you: { view: decided.answers.view.allowed, edit: decided.answers.edit.allowed, manage: decided.answers.manage.allowed, passes: decided.passes },
      ...(people ? { people } : {}),
    };
  }

  return [
    capability<{ file: string }>({
      ...query, id: "office.part.list",
      acts: [{ act: "read", resource: "drive.file", target: "file" }],
      description: "Lists the protected parts of a document: protected ranges and sheets of a spreadsheet, protected sections, slides and elements of other documents. Each has its id, its kind, where the document holds it, who passes its line, what the caller may do with it, and, where the caller may see who has access, whom it names. The file's owner passes every part, and whoever protected one passes that; others change a part only when it names them or is open to every editor.",
      input: { type: "object", required: ["file"], additionalProperties: false, properties: { file } },
      output: { type: "object", required: ["parts"], properties: { parts: { type: "array", items: partView } } },
    }, async ({ file: id }, context) => {
      const { authorization, main } = service();
      await documentOf(context, id);
      const { snapshot } = await main.read(callerOf(context), id);
      const bindings = bindingsOf(snapshot);
      const found = await authorization.partsOf(context, PART_TYPE, id);
      return { parts: await Promise.all(found.map((part) => view(context, part, bindings.find((entry) => entry.permissionId === part.id), snapshot))) };
    }),

    capability<{ file: string; sheet?: string; range?: string; object?: Named; name?: string; edit?: PartLine["edit"]; people?: { kind: string; id?: string }[] }>({
      ...command, id: "office.part.protect", idempotent: false,
      acts: [{ act: "edit", resource: "drive.file", target: "file" }],
      description: "Protects a part of a document so that only the caller, the people it names and the file's owner change it: a range of a spreadsheet (`sheet` and `range`, as A1:C10), a whole sheet (`sheet` alone), or an object of a document, presentation, smart table or whiteboard by its kind and id (`object`). It narrows what editors of the file may do there and gives nobody more than the file does: a viewer named on it still only views. `edit: all` keeps it a marked part every editor still changes. Needs an editor's access to the file. The part is then the caller's for as long as they may edit the file: they change and remove its protection and name people on it. Answers the part.",
      input: {
        type: "object", required: ["file"], additionalProperties: false,
        properties: {
          file, sheet: { type: "string", description: "A worksheet's name." }, range: { type: "string", description: "Cells on that sheet, such as A1:C10. Left out with a sheet, the whole sheet is protected." },
          object: { type: "object", required: ["kind"], additionalProperties: false, description: "An object of a document other than a spreadsheet.", properties: {
            kind: { enum: Object.keys(objects) }, id: { type: "string", description: "The object's own id, as office.slide.read, office.base.read and office.board.read give it, or the number of a paragraph or section of a document, counted from 1. slide.master is every master and layout and takes none." },
            in: { type: "string", description: "What holds it, when it is not plain: the page of an element, the table of a field, record or view, or the header, footer or note of an object of a document that is not in its body." },
            entity: { type: "string", description: "For a doc.entity, what it is, such as table, drawing, custom-range, block-range or column-group." },
            on: { enum: ["slide", "master", "layout"], description: "For a slide.element, the kind of page it is on. Left out, a slide." } } },
          name: { type: "string", description: "What it is called in the list of protected parts." }, edit: reach,
          people: { type: "array", items: subject, description: "Whom it names beside the caller." },
        },
      },
      output: partView,
    }, async (input, context) => {
      const { authorization, main } = service();
      const document = await documentOf(context, input.file);
      const { snapshot, revision } = await main.read(callerOf(context), input.file);
      let mutation: IMutationInfo;
      const made = async (partKind: string, objectType: number) => authorization.createPart(context, {
        type: PART_TYPE, parent: document.id, kind: partKind, name: input.name ?? "", line: { edit: input.edit ?? "named" }, detail: { objectType },
        named: (input.people ?? []).map(subjectOf),
      });
      let part: Part;
      if (document.kind === "sheet") {
        const sheet = input.sheet ? sheetsOf(snapshot).find((entry) => entry.name === input.sheet) : sheetsOf(snapshot)[0];
        if (!sheet) throw new WorkspaceError("invalid_input", `There is no sheet ${input.sheet ?? ""} in ${document.name}.`);
        if (input.range) {
          const block = parsedReference(`'${sheet.name.replaceAll("'", "''")}'!${input.range}`)?.block;
          if (!block) throw new WorkspaceError("invalid_input", `${input.range} is not a range of cells such as A1:C10.`);
          part = await made("sheet.range", UnitObject.SelectRange);
          mutation = { id: "sheet.mutation.add-range-protection", params: { unitId: document.id, subUnitId: sheet.id, rules: [{
            ranges: [{ startRow: block.top, endRow: block.bottom, startColumn: block.left, endColumn: block.right, rangeType: 0 }], permissionId: part.id, id: randomUUID().slice(0, 8),
            unitType: UnitObject.SelectRange, unitId: document.id, subUnitId: sheet.id, viewState: "othersCanView", editState: "designedUserCanEdit", ...(input.name ? { description: input.name } : {}),
          }] } };
        } else {
          if (bindingsOf(snapshot).some((entry) => entry.kind === "sheet" && entry.subUnitId === sheet.id && entry.resource === "SHEET_WORKSHEET_PROTECTION_PLUGIN")) {
            throw new WorkspaceError("conflict", `The sheet ${sheet.name} is protected already.`);
          }
          part = await made("sheet", UnitObject.Worksheet);
          mutation = { id: "sheet.mutation.add-worksheet-protection", params: { unitId: document.id, subUnitId: sheet.id, rule: {
            permissionId: part.id, unitType: UnitObject.Worksheet, unitId: document.id, subUnitId: sheet.id, viewState: "othersCanView", editState: "designedUserCanEdit", ...(input.name ? { description: input.name } : {}),
          } } };
        }
      } else {
        if (!input.object) throw new WorkspaceError("invalid_input", "Name the object to protect: its kind and id.");
        const { kind, objectId, objectType } = objectOf(document.kind, input.object, snapshot);
        if (bindingsOf(snapshot).some((entry) => entry.objectId === objectId)) throw new WorkspaceError("conflict", "That object is protected already.");
        part = await made(kind, objectType!);
        mutation = { id: `${permissionPrefix[document.kind]}.mutation.set-permission-rule`, params: {
          unitId: document.id, objectId, objectType, rule: { objectId, objectType, permissionId: part.id },
        } };
      }
      // The part is in effect from the change that binds it: one its document did not take keeps nobody out.
      await main.submit(callerOf(context), document.id, [mutation], revision, { submissionId: `part:${part.id}` });
      const after = await main.read(callerOf(context), document.id);
      return view(context, (await authorization.partsOf(context, PART_TYPE, document.id, { ids: [part.id], removed: true }))[0] ?? part,
        bindingsOf(after.snapshot).find((entry) => entry.permissionId === part.id), after.snapshot);
    }),

    capability<{ file: string; part: string; name?: string; edit?: PartLine["edit"]; expectedVersion?: number }>({
      ...command, id: "office.part.update", idempotent: false,
      acts: [{ act: "edit", resource: "drive.file", target: "file" }],
      description: "Changes a protected part's name or line: `edit: named` lets only whoever protected it, the people it names and the file's owner change it; `edit: all` lets every editor of the file. For whoever protected it and the file's owner and managers. `expectedVersion` refuses the change when someone changed the part since it was read.",
      input: { type: "object", required: ["file", "part"], additionalProperties: false, properties: { file, part: partId, name: { type: "string" }, edit: reach, expectedVersion: { type: "integer", minimum: 1 } } },
      output: partView,
    }, async (input, context) => {
      const { authorization, main, parts } = service();
      const part = await partOf(context, input.file, input.part);
      const changed = await authorization.changePart(context, ref(context, part.id), {
        ...(input.name !== undefined ? { name: input.name } : {}), ...(input.edit ? { line: { ...part.line, edit: input.edit } } : {}),
        ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
      });
      await parts.changed(input.file, [part.id]);
      const { snapshot } = await main.read(callerOf(context), input.file);
      return view(context, changed, bindingsOf(snapshot).find((entry) => entry.permissionId === part.id), snapshot);
    }),

    capability<{ file: string; part: string }>({
      ...command, id: "office.part.unprotect", effect: "destructive", idempotent: true,
      acts: [{ act: "edit", resource: "drive.file", target: "file" }],
      description: "Removes a protection from a document: the part is then changed by every editor of the file again. For whoever protected it and the file's owner and managers. Undoing it in the editor, or restoring a version that had it, puts it back with whom it names then. Answers whether it was in the document.",
      input: { type: "object", required: ["file", "part"], additionalProperties: false, properties: { file, part: partId } },
      output: { type: "object", required: ["removed"], properties: { removed: { type: "boolean" } } },
    }, async (input, context) => {
      const { authorization, main } = service();
      const part = await partOf(context, input.file, input.part);
      await authorization.checkPart(context, ref(context, part.id), "manage");
      const { snapshot, revision } = await main.read(callerOf(context), input.file);
      const bound = bindingsOf(snapshot).filter((entry) => entry.permissionId === part.id);
      if (!bound.length) return { removed: false };
      await documentOf(context, input.file);
      await main.submit(callerOf(context), input.file, bound.flatMap((entry) => rebinding(input.file, entry, null)), revision, { submissionId: `unprotect:${part.id}:${revision}` });
      return { removed: true };
    }),

    capability<{ file: string; part: string; subject: { kind: string; id?: string } }>({
      ...command, id: "office.part.grant", idempotent: true,
      acts: [{ act: "share", resource: "drive.file", target: "file", reaches: ["people"], undo: "office.part.revoke" }],
      description: "Names a person, a group, everyone in the organization or a set of people such as an organization role on a protected part, so that they change it. It gives nothing beyond the file: someone who may not edit the file still may not change the part. For whoever protected it and the file's owner and managers. Answers whom it names.",
      input: { type: "object", required: ["file", "part", "subject"], additionalProperties: false, properties: { file, part: partId, subject } },
      output: { type: "object", required: ["people"], properties: { people: { type: "array", items: { type: "object" } } } },
    }, async (input, context) => {
      const { authorization, parts } = service();
      const part = await partOf(context, input.file, input.part);
      const people = await authorization.grantPart(context, ref(context, part.id), subjectOf(input.subject));
      await parts.changed(input.file, [part.id]);
      return { people: await parts.named(context, people) };
    }),

    capability<{ file: string; part: string; subject: { kind: string; id?: string } }>({
      ...command, id: "office.part.revoke", idempotent: true,
      acts: [{ act: "revoke", resource: "drive.file", target: "file", reaches: ["people"] }],
      description: "Takes a person or a set of people off a protected part: they no longer change it. For whoever protected it and the file's owner and managers. Anyone may take themselves off, but whoever protected it, whose it stays while they may edit the file. Answers whom it names.",
      input: { type: "object", required: ["file", "part", "subject"], additionalProperties: false, properties: { file, part: partId, subject } },
      output: { type: "object", required: ["people"], properties: { people: { type: "array", items: { type: "object" } } } },
    }, async (input, context) => {
      const { authorization, parts } = service();
      const part = await partOf(context, input.file, input.part);
      const people = await authorization.revokePart(context, ref(context, part.id), subjectOf(input.subject));
      await parts.changed(input.file, [part.id]);
      return { people: await parts.named(context, people) };
    }),

    capability<{ file: string; part: string }>({
      ...query, id: "office.part.explain",
      acts: [{ act: "read", resource: "drive.file", target: "file" }],
      description: "Says why the caller may or may not change a protected part: their role on the file first, which the part can only narrow, then whether the part names them, its line, and for each action what drew the line.",
      input: { type: "object", required: ["file", "part"], additionalProperties: false, properties: { file, part: partId } },
      output: { type: "object", required: ["part", "actions"], properties: { part: { type: "object" }, role: { type: ["string", "null"] }, owner: { type: "boolean" }, maker: { type: "boolean" }, passes: { type: "boolean" }, sources: { type: "array" }, parent: { type: "object" }, actions: { type: "object" } } },
    }, async (input, context) => {
      const { authorization } = service();
      const part = await partOf(context, input.file, input.part);
      // Whether its maker still may edit the file is for routing a request, and is not told to whoever reads the file.
      const { held: _held, ...explained } = await authorization.explainPart(context, ref(context, part.id));
      return explained;
    }),

    capability<{ file: string; part: string; message?: string }>({
      ...command, id: "office.part.request", idempotent: true,
      // The asking reaches people; reading the file does not, or every grant to read a file would need an audience.
      acts: [{ act: "read", resource: "drive.file", target: "file" }, { act: "create", resource: REQUEST_RESOURCE, reaches: ["people"] }],
      description: "Asks for access to a protected part the caller may not change, as the refusal of a change or of a copy of the file suggests: whoever protected the part and the file's owner, or a shared drive's managers, receive the request and may grant it with workspace.request.decide, which names the caller on the part. Answers the request, or nothing to ask when the caller passes the part already.",
      input: { type: "object", required: ["file", "part"], additionalProperties: false, properties: { file, part: partId, message: { type: "string", maxLength: 1000 } } },
      output: { type: "object", properties: { request: { type: ["object", "null"] } } },
    }, async (input, context) => {
      const requests = options.requests();
      if (!requests) throw new WorkspaceError("not_configured", "Requests for access need the requests service.");
      const part = await partOf(context, input.file, input.part);
      const request = await requests.askAccess(context, { type: PART_TYPE, id: part.id }, "edit", { ...(input.message ? { message: input.message } : {}) });
      return { request: request ?? null };
    }),
  ];
}

/**
 * Routes a request for access to a protected part: to whoever protected it, while they may edit the file, and to the
 * file's owner, or in a shared drive, which nobody owns, its managers (the owner, 2026-12-12). It is granted by naming
 * the asker on the part, as the decider, whose own right to do so the authorization service checks then.
 */
export function partRequests(options: Pick<PartToolsOptions, "authorization" | "documents">): Parameters<Requests["registerAccess"]>[0] {
  return {
    type: PART_TYPE,
    async route(context, resource) {
      const authorization = options.authorization();
      if (!authorization?.explainPart) return undefined;
      const explained = await authorization.explainPart(context, { workspace: context.workspace, type: PART_TYPE, id: resource.id });
      if (explained.passes) return undefined;
      const entry = await options.documents.entry(context.workspace, explained.part.parent);
      if (!entry) return undefined;
      const owner = entry.sharedDriveId ? undefined : entry.owner;
      const people = [...new Set([...(explained.held ? [explained.part.createdBy] : []), ...(owner ? [owner] : [])])].filter((id) => id !== context.actor.id);
      const stage = [...people.map((id) => ({ kind: "person" as const, id })), ...(entry.sharedDriveId ? [{ kind: "managers" as const, type: "drive.drive", id: entry.sharedDriveId }] : [])];
      if (!stage.length) return undefined;
      return { route: [stage], name: explained.part.name || `A protected part of ${entry.name}`, payload: { file: explained.part.parent } };
    },
    // The grant is the authorization service's own transaction, so it is given before the request ends, outside the
    // requests' transaction: a decider who may not admit anybody to it is refused and the request keeps waiting.
    async withDecision(request, decider, decision, change) {
      if (decision === "approve") {
        const authorization = options.authorization();
        if (!authorization?.grantPart || !request.resource) throw new WorkspaceError("not_configured", "Protected parts need the authorization service.");
        await authorization.grantPart(decider, { workspace: decider.workspace, type: PART_TYPE, id: request.resource.id }, { kind: "user", id: request.asker.id });
      }
      return change();
    },
    async approve() {},
  };
}
