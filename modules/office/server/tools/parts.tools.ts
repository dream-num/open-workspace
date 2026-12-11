import { randomUUID } from "node:crypto";
import { UnitObject } from "@univerjs/protocol";
import type { IMutationInfo } from "@univerjs/core";
import type { Subject } from "@open-workspace/core/access";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { partRoles, type Part, type PartLine } from "@open-workspace/core/parts";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Requests } from "@open-workspace/server-core/requests";
import type { Collaboration } from "../collaboration.ts";
import { bindingsOf, objectTypeOf, PART_TYPE, type Binding } from "../parts.ts";
import { parsedReference } from "./ranges.ts";
import { capability, command, query } from "./define.ts";

/*
 * Protected parts for programs (PP1, decision 0095): what the editors' protection panels do, as capabilities on every
 * channel (the owner's decision 3 of 2026-12-11), each authorized by the authorization service and audited by the
 * pipeline. A program protects a range or a sheet of a workbook, or an object of another document by its id, names
 * people on a part, takes them off, removes a protection, and asks for access to a part it may not change, which the
 * part's author or the file's owner or managers receive and grant.
 */

const file = { type: "string", description: "The document's file id, as drive.file.list gives it." };
const partId = { type: "string", description: "The protected part's id, as office.part.list gives it." };
const subject = {
  type: "object", required: ["kind"], additionalProperties: false,
  description: "Who: a person or service account as user, a group, members for everyone in the organization, or a set of people a module keeps, such as organization.role.",
  properties: { kind: { type: "string", description: "user, group, members, organization.role, organization.audience, chat.conversation." }, id: { type: "string" } },
};
const reach = { enum: ["all", "named"], description: "all: everyone who may edit the document; named: only the people the protection names, and the file's owner." };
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

/** The mutation prefix of each kind of document's object permissions. */
const prefixOf: Record<string, string> = { doc: "doc", smartdoc: "doc", slide: "slide", base: "base", board: "board" };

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
    if (!(found.kind in prefixOf) && found.kind !== "sheet") throw new WorkspaceError("invalid_input", `${found.name} is not a document of the editors that protects parts.`);
    return found;
  }
  /** The part, when it is one of this file's. */
  async function partOf(context: ExecutionContext, fileId: string, id: string) {
    const [found] = await service().authorization.partsOf(context, PART_TYPE, fileId, { ids: [id], removed: true });
    if (!found) throw new WorkspaceError("not_found", "There is no such protected part in this document.");
    return found;
  }
  async function view(context: ExecutionContext, part: Part, binding: Binding | undefined, snapshot: unknown) {
    const { authorization } = service();
    const decided = (await authorization.decideParts(context, PART_TYPE, part.parent, [part.id], ["view", "edit", "manage"])).get(part.id)!;
    const people = await authorization.partGrants(context, ref(context, part.id)).catch(() => undefined);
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
      description: "Lists the protected parts of a document: protected ranges and sheets of a spreadsheet, protected sections, slides and elements of other documents. Each has its id, its kind, where the document holds it, who passes its line, what the caller may do with it, and, where the caller may see who has access, whom it names. Only the file's owner passes every part; others change a part only when it names them or is open to every editor.",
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

    capability<{ file: string; sheet?: string; range?: string; object?: { kind: string; id: string }; name?: string; edit?: PartLine["edit"]; people?: { subject: { kind: string; id?: string }; role: "editor" | "manager" }[] }>({
      ...command, id: "office.part.protect", idempotent: false,
      acts: [{ act: "edit", resource: "drive.file", target: "file" }],
      description: "Protects a part of a document so that only the people it names, and the file's owner, change it: a range of a spreadsheet (`sheet` and `range`, as A1:C10), a whole sheet (`sheet` alone), or an object of a document, presentation, smart table or whiteboard by its kind and id (`object`). It narrows what editors of the file may do there and gives nobody more than the file does: a viewer named on it still only views. `edit: all` keeps it a marked part every editor still changes. Needs an editor's access to the file; the caller manages what they protect. Answers the part.",
      input: {
        type: "object", required: ["file"], additionalProperties: false,
        properties: {
          file, sheet: { type: "string", description: "A worksheet's name." }, range: { type: "string", description: "Cells on that sheet, such as A1:C10. Left out with a sheet, the whole sheet is protected." },
          object: { type: "object", required: ["kind", "id"], additionalProperties: false, description: "An object of a document other than a spreadsheet.", properties: {
            kind: { enum: ["doc.section", "doc.paragraph", "doc.entity", "slide.page", "slide.element", "base.table", "base.field", "base.record", "base.view", "board.element"] }, id: { type: "string" } } },
          name: { type: "string", description: "What it is called in the list of protected parts." }, edit: reach,
          people: { type: "array", items: { type: "object", required: ["subject", "role"], additionalProperties: false, properties: { subject, role: { enum: [...partRoles] } } } },
        },
      },
      output: partView,
    }, async (input, context) => {
      const { authorization, main, parts } = service();
      const document = await documentOf(context, input.file);
      const { snapshot, revision } = await main.read(callerOf(context), input.file);
      let mutation: IMutationInfo;
      let kind: string;
      const made = async (partKind: string, objectType: number) => authorization.createPart(context, {
        type: PART_TYPE, parent: document.id, kind: partKind, name: input.name ?? "", line: { edit: input.edit ?? "named" }, detail: { objectType },
        grants: (input.people ?? []).map(({ subject: who, role }) => ({ subject: subjectOf(who), role })),
      });
      let part: Part;
      if (document.kind === "sheet") {
        const sheet = input.sheet ? sheetsOf(snapshot).find((entry) => entry.name === input.sheet) : sheetsOf(snapshot)[0];
        if (!sheet) throw new WorkspaceError("invalid_input", `There is no sheet ${input.sheet ?? ""} in ${document.name}.`);
        if (input.range) {
          const block = parsedReference(`'${sheet.name.replaceAll("'", "''")}'!${input.range}`)?.block;
          if (!block) throw new WorkspaceError("invalid_input", `${input.range} is not a range of cells such as A1:C10.`);
          kind = "sheet.range";
          part = await made(kind, UnitObject.SelectRange);
          mutation = { id: "sheet.mutation.add-range-protection", params: { unitId: document.id, subUnitId: sheet.id, rules: [{
            ranges: [{ startRow: block.top, endRow: block.bottom, startColumn: block.left, endColumn: block.right, rangeType: 0 }], permissionId: part.id, id: randomUUID().slice(0, 8),
            unitType: UnitObject.SelectRange, unitId: document.id, subUnitId: sheet.id, viewState: "othersCanView", editState: "designedUserCanEdit", ...(input.name ? { description: input.name } : {}),
          }] } };
        } else {
          if (bindingsOf(snapshot).some((entry) => entry.kind === "sheet" && entry.subUnitId === sheet.id && entry.resource === "SHEET_WORKSHEET_PROTECTION_PLUGIN")) {
            throw new WorkspaceError("conflict", `The sheet ${sheet.name} is protected already.`);
          }
          kind = "sheet";
          part = await made(kind, UnitObject.Worksheet);
          mutation = { id: "sheet.mutation.add-worksheet-protection", params: { unitId: document.id, subUnitId: sheet.id, rule: {
            permissionId: part.id, unitType: UnitObject.Worksheet, unitId: document.id, subUnitId: sheet.id, viewState: "othersCanView", editState: "designedUserCanEdit", ...(input.name ? { description: input.name } : {}),
          } } };
        }
      } else {
        if (!input.object) throw new WorkspaceError("invalid_input", "Name the object to protect: its kind and id.");
        const objectType = objectTypeOf(input.object.kind);
        kind = input.object.kind;
        part = await made(kind, objectType);
        mutation = { id: `${prefixOf[document.kind]}.mutation.set-permission-rule`, params: {
          unitId: document.id, objectId: input.object.id, objectType, rule: { objectId: input.object.id, objectType, permissionId: part.id },
        } };
      }
      try {
        await main.submit(callerOf(context), document.id, [mutation], revision, { submissionId: `part:${part.id}` });
      } finally {
        // A part its document did not take is kept out of effect, not left as a protection nobody sees.
        await parts.settle(context.workspace, document.id).catch(() => undefined);
      }
      await parts.changed(document.id, [part.id]);
      const after = await main.read(callerOf(context), document.id);
      return view(context, (await authorization.partsOf(context, PART_TYPE, document.id, { ids: [part.id], removed: true }))[0] ?? part,
        bindingsOf(after.snapshot).find((entry) => entry.permissionId === part.id), after.snapshot);
    }),

    capability<{ file: string; part: string; name?: string; edit?: PartLine["edit"]; expectedVersion?: number }>({
      ...command, id: "office.part.update", idempotent: false,
      acts: [{ act: "edit", resource: "drive.file", target: "file" }],
      description: "Changes a protected part's name or line: `edit: named` lets only the people it names, and the file's owner, change it; `edit: all` lets every editor of the file. For the file's owner and managers and whom the part names as its managers. `expectedVersion` refuses the change when someone changed the part since it was read.",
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
      description: "Removes a protection from a document: the part is then changed by every editor of the file again. For the file's owner and managers and whom the part names as its managers. Undoing it in the editor, or restoring a version that had it, puts it back with whom it names then. Answers whether it was in the document.",
      input: { type: "object", required: ["file", "part"], additionalProperties: false, properties: { file, part: partId } },
      output: { type: "object", required: ["removed"], properties: { removed: { type: "boolean" } } },
    }, async (input, context) => {
      const { authorization, main, parts } = service();
      const part = await partOf(context, input.file, input.part);
      await authorization.checkPart(context, ref(context, part.id), "manage");
      const { snapshot, revision } = await main.read(callerOf(context), input.file);
      const binding = bindingsOf(snapshot).find((entry) => entry.permissionId === part.id);
      if (!binding) return { removed: false };
      const document = await documentOf(context, input.file);
      let mutation: IMutationInfo;
      if (binding.resource === "SHEET_RANGE_PROTECTION_PLUGIN") {
        const rule = (JSON.parse((snapshot as { resources: { name: string; data: string }[] }).resources.find((entry) => entry.name === binding.resource)!.data) as Record<string, { id: string; permissionId: string }[]>)[binding.subUnitId!]
          ?.find((entry) => entry.permissionId === part.id);
        mutation = { id: "sheet.mutation.delete-range-protection", params: { unitId: input.file, subUnitId: binding.subUnitId, ruleIds: rule ? [rule.id] : [] } };
      } else if (binding.resource === "SHEET_WORKSHEET_PROTECTION_PLUGIN") {
        mutation = { id: "sheet.mutation.delete-worksheet-protection", params: { unitId: input.file, subUnitId: binding.subUnitId } };
      } else if (binding.objectId && prefixOf[document.kind]) {
        mutation = { id: `${prefixOf[document.kind]}.mutation.set-permission-rule`, params: { unitId: input.file, objectId: binding.objectId, objectType: binding.objectType, rule: null } };
      } else throw new WorkspaceError("unsupported", "This protection is removed in the editor.");
      await main.submit(callerOf(context), input.file, [mutation], revision, { submissionId: `unprotect:${part.id}:${revision}` });
      await parts.settle(context.workspace, input.file);
      await parts.changed(input.file, [part.id]);
      return { removed: true };
    }),

    capability<{ file: string; part: string; subject: { kind: string; id?: string }; role: "editor" | "manager" }>({
      ...command, id: "office.part.grant", idempotent: true,
      acts: [{ act: "share", resource: "drive.file", target: "file", reaches: ["people"], undo: "office.part.revoke" }],
      description: "Names a person, a group, everyone in the organization or a set of people such as an organization role on a protected part: as editor they change it, as manager they also change its protection and whom it names. It gives nothing beyond the file: someone who may not edit the file still may not change the part. For the file's owner and managers and the part's managers. Answers whom it names.",
      input: { type: "object", required: ["file", "part", "subject", "role"], additionalProperties: false, properties: { file, part: partId, subject, role: { enum: [...partRoles] } } },
      output: { type: "object", required: ["people"], properties: { people: { type: "array", items: { type: "object" } } } },
    }, async (input, context) => {
      const { authorization, parts } = service();
      const part = await partOf(context, input.file, input.part);
      const people = await authorization.grantPart(context, ref(context, part.id), subjectOf(input.subject), input.role);
      await parts.changed(input.file, [part.id]);
      return { people };
    }),

    capability<{ file: string; part: string; subject: { kind: string; id?: string } }>({
      ...command, id: "office.part.revoke", idempotent: true,
      acts: [{ act: "revoke", resource: "drive.file", target: "file", reaches: ["people"] }],
      description: "Takes a person or a set of people off a protected part: they no longer change it, unless the file's owner. For the file's owner and managers and the part's managers; anyone may take themselves off. Answers whom it names.",
      input: { type: "object", required: ["file", "part", "subject"], additionalProperties: false, properties: { file, part: partId, subject } },
      output: { type: "object", required: ["people"], properties: { people: { type: "array", items: { type: "object" } } } },
    }, async (input, context) => {
      const { authorization, parts } = service();
      const part = await partOf(context, input.file, input.part);
      const people = await authorization.revokePart(context, ref(context, part.id), subjectOf(input.subject));
      await parts.changed(input.file, [part.id]);
      return { people };
    }),

    capability<{ file: string; part: string }>({
      ...query, id: "office.part.explain",
      acts: [{ act: "read", resource: "drive.file", target: "file" }],
      description: "Says why the caller may or may not change a protected part: their role on the file first, which the part can only narrow, then whether the part names them, its line, and for each action what drew the line.",
      input: { type: "object", required: ["file", "part"], additionalProperties: false, properties: { file, part: partId } },
      output: { type: "object", required: ["part", "actions"], properties: { part: { type: "object" }, role: { type: ["string", "null"] }, owner: { type: "boolean" }, passes: { type: "boolean" }, sources: { type: "array" }, parent: { type: "object" }, actions: { type: "object" } } },
    }, async (input, context) => {
      const { authorization } = service();
      const part = await partOf(context, input.file, input.part);
      return authorization.explainPart(context, ref(context, part.id));
    }),

    capability<{ file: string; part: string; message?: string }>({
      ...command, id: "office.part.request", idempotent: true,
      acts: [{ act: "read", resource: "drive.file", target: "file", reaches: ["people"] }],
      description: "Asks for access to a protected part the caller may not change, as the refusal of a change or of a copy of the file suggests: the part's author and the file's owner, or a shared drive's managers, receive the request and may grant it with workspace.request.decide, which names the caller on the part as editor. Answers the request, or nothing to ask when the caller passes the part already.",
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
 * Routes a request for access to a protected part (the owner's decision 4): to its author and the file's owner, or a
 * shared drive's managers, and grants it by naming the asker on the part as editor, as the decider, whose own right to
 * manage the part the authorization service checks then.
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
      const people = [...new Set([explained.part.createdBy, ...(entry.owner && !entry.sharedDriveId ? [entry.owner] : [])])].filter((id) => id !== context.actor.id);
      const stage = [...people.map((id) => ({ kind: "person" as const, id })), ...(entry.sharedDriveId ? [{ kind: "managers" as const, type: "drive.drive", id: entry.sharedDriveId }] : [])];
      if (!stage.length) return undefined;
      return { route: [stage], name: explained.part.name || `A protected part of ${entry.name}`, payload: { file: explained.part.parent } };
    },
    // The grant is the authorization service's own transaction, so it is given before the request ends, outside the
    // requests' transaction: a decider who may not manage the part is refused and the request keeps waiting.
    async withDecision(request, decider, decision, change) {
      if (decision === "approve") {
        const authorization = options.authorization();
        if (!authorization?.grantPart || !request.resource) throw new WorkspaceError("not_configured", "Protected parts need the authorization service.");
        await authorization.grantPart(decider, { workspace: decider.workspace, type: PART_TYPE, id: request.resource.id }, { kind: "user", id: request.asker.id }, "editor");
      }
      return change();
    },
    async approve() {},
  };
}
