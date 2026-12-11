import { CollabError, type RequiredUnitPermission } from "@univerjs-pro/collaboration-service";
import { ErrorCode, ObjectScope, UnitAction, UnitObject, UnitRole } from "@univerjs/protocol";
import { ORGANIZATION_ROLE_SUBJECT, type Subject } from "@open-workspace/core/access";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { Part, PartDecision, PartLine, PartRole } from "@open-workspace/core/parts";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Memberships } from "@open-workspace/server-core/memberships";

/*
 * Protected parts of the editors' documents (PP1, decision 0095). The SDK keeps which part is protected, inside the
 * document: a range or sheet rule of a workbook, an object binding of a document, presentation, smart table or board,
 * each naming a permission object by its id. The authorization service keeps everything else: the part under its file,
 * its line and who is named on it, decided as a narrowing under the file. This file translates between the two:
 *
 * - the SDK's authorization client asks eleven routes (`/universer-api/authz/...`); each is answered here from the
 *   service, so that the editors' panels make, change, list and check protections in the workspace;
 * - every change to a document, from an editor, an agent or a program, is checked against the parts it touches: the
 *   collaboration service's permission analysis names them, and the changes that bind, rebind or unbind a part, which it
 *   does not fully name, are checked by hand from the content as it was;
 * - content new to a file, a copy's or an import's, brings rules whose ids are no parts of this file: they become parts
 *   of it before its document is made, named on nobody but whoever opened it.
 */

/** The authorization service's kind of part for the editors' protected parts, under a Drive file. */
export const PART_TYPE = "office.part";
const OK = { code: ErrorCode.OK, message: "" };

/** The workspace's word for each kind of object the SDK protects. */
const kinds: Partial<Record<number, string>> = {
  [UnitObject.Workbook]: "sheet.workbook", [UnitObject.Worksheet]: "sheet", [UnitObject.SelectRange]: "sheet.range",
  [UnitObject.Document]: "doc", [UnitObject.DocumentSection]: "doc.section", [UnitObject.DocumentParagraph]: "doc.paragraph", [UnitObject.DocumentEntity]: "doc.entity",
  [UnitObject.Slide]: "slide", [UnitObject.SlidePage]: "slide.page", [UnitObject.SlideElement]: "slide.element", [UnitObject.SlideMaster]: "slide.master",
  [UnitObject.Base]: "base", [UnitObject.BaseTable]: "base.table", [UnitObject.BaseField]: "base.field", [UnitObject.BaseRecord]: "base.record",
  [UnitObject.BaseView]: "base.view", [UnitObject.BaseDashboard]: "base.dashboard", [UnitObject.Board]: "board", [UnitObject.BoardElement]: "board.element",
  [UnitObject.Pdf]: "pdf",
};
export const kindOf = (objectType: number) => kinds[objectType] ?? "part";
export const objectTypeOf = (kind: string) => Number(Object.entries(kinds).find(([, word]) => word === kind)?.[0] ?? UnitObject.Unkonwn) as UnitObject;

/** The part's action an SDK action on a protected object is: viewing, changing it, managing its protection, or its own. */
export function partActionOf(action: UnitAction): string {
  if (action === UnitAction.View || action === UnitAction.SelectProtectedCells || action === UnitAction.SelectUnProtectedCells) return "view";
  if (action === UnitAction.ManageCollaborator || action === UnitAction.Delete) return "manage";
  if (action === UnitAction.Edit) return "edit";
  const name = (UnitAction as unknown as Record<number, string>)[action];
  return typeof name === "string" ? name.toLowerCase() : `action-${action}`;
}

/** The line a panel's choice draws: everyone who may edit the document, or only the people it names. */
function lineOf(scope: { edit?: ObjectScope } | undefined, strategies: { role: UnitRole; action: UnitAction }[] = []): PartLine {
  const edit = scope?.edit === ObjectScope.AllCollaborator ? "all" : "named";
  const actions: Record<string, "all" | "named"> = {};
  for (const { role, action } of strategies) {
    const name = partActionOf(action);
    if (name === "view" || name === "manage") continue;
    // A strategy says which role may do the action: an editor's opens it to every editor of the file.
    if (role === UnitRole.Editor || role === UnitRole.Reader) actions[name] = "all";
    else actions[name] ??= "named";
  }
  return { edit, ...(Object.keys(actions).length ? { actions } : {}) };
}
const scopeOf = (line: PartLine) => ({ edit: line.edit === "all" ? ObjectScope.AllCollaborator : ObjectScope.SomeCollaborator, read: ObjectScope.AllCollaborator });

/** The subject a collaborator of the SDK names: a person by id, or a set of people by its kind and id. */
export function subjectOf(id: string): Subject {
  const at = id.indexOf(":");
  if (at > 0) {
    const kind = id.slice(0, at);
    if (kind === "group") return { kind: "group", id: id.slice(at + 1) };
    if (kind === "user") return { kind: "user", id: id.slice(at + 1) };
    if (kind === "members") return { kind: "members" };
    if (kind.includes(".")) return { kind: kind as `${string}.${string}`, id: id.slice(at + 1) };
  }
  return { kind: "user", id };
}
const collaboratorId = (subject: Subject) => subject.kind === "user" ? subject.id : subject.kind === "members" ? "members:" : `${subject.kind}:${subject.id}`;
const roleOfCollaborator = (role: UnitRole | undefined): PartRole | undefined => role === UnitRole.Owner ? "manager" : role === UnitRole.Editor ? "editor" : undefined;

/* ---- what a document's content says of its parts ---- */

/** A permission object a document's content binds, and where. */
export interface Binding { permissionId: string; kind: string; resource: string; subUnitId?: string; objectId?: string; objectType?: number; ranges?: unknown }

/** The SDK's resources that bind protected parts; the mock's own store of browser-only objects is not one. */
const bindingResource = (name: string) => /PROTECTION|OBJECT_PERMISSION/.test(name) && !name.includes("AuthzIoMock");
const MOCK_RESOURCE = /AuthzIoMock/;

function walk(value: unknown, visit: (object: Record<string, unknown>) => void) {
  if (Array.isArray(value)) { for (const item of value) walk(item, visit); return; }
  if (!value || typeof value !== "object") return;
  visit(value as Record<string, unknown>);
  for (const item of Object.values(value)) walk(item, visit);
}
const resourcesOf = (snapshot: unknown) => {
  const resources = (snapshot as { resources?: unknown } | undefined)?.resources;
  return Array.isArray(resources) ? resources as { name: string; data: string }[] : [];
};
const parsed = (data: unknown) => {
  if (typeof data !== "string" || !data) return undefined;
  try { return JSON.parse(data) as unknown; } catch { return undefined; }
};

/** Every part a document's content binds, by the permission id each names. */
export function bindingsOf(snapshot: unknown): Binding[] {
  const found: Binding[] = [];
  for (const resource of resourcesOf(snapshot)) {
    if (!bindingResource(resource.name)) continue;
    walk(parsed(resource.data), (object) => {
      if (typeof object.permissionId !== "string" || !object.permissionId) return;
      const objectType = typeof object.objectType === "number" ? object.objectType : typeof object.unitType === "number" ? object.unitType : undefined;
      const kind = resource.name === "SHEET_RANGE_PROTECTION_PLUGIN" ? "sheet.range"
        : resource.name.startsWith("SHEET_WORKSHEET_PROTECTION") ? "sheet" : objectType !== undefined ? kindOf(objectType) : "part";
      found.push({
        permissionId: object.permissionId, kind, resource: resource.name,
        ...(typeof object.subUnitId === "string" ? { subUnitId: object.subUnitId } : {}),
        ...(typeof object.objectId === "string" ? { objectId: object.objectId } : {}),
        ...(objectType !== undefined ? { objectType } : {}), ...(object.ranges ? { ranges: object.ranges } : {}),
      });
    });
  }
  return found;
}

/**
 * The content with each bound id replaced by its new one, the unit's id in each rule by the file's, and the SDK's
 * browser-only store of permission objects left out: its objects are no part of the workspace.
 */
export function rebound<T>(snapshot: T, ids: Map<string, string>, unitId: string): T {
  const resources = resourcesOf(snapshot);
  if (!resources.length) return snapshot;
  const rewrite = (value: unknown, units: Set<string>): unknown => {
    if (Array.isArray(value)) return value.map((item) => rewrite(item, units));
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      const name = units.has(key) ? unitId : key;
      if (key === "permissionId" && typeof item === "string") return [name, ids.get(item) ?? item];
      if (key === "unitId" && typeof item === "string") return [name, unitId];
      return [name, rewrite(item, units)];
    }));
  };
  const next = resources.filter((resource) => !MOCK_RESOURCE.test(resource.name)).map((resource) => {
    if (!bindingResource(resource.name)) return resource;
    const data = parsed(resource.data);
    if (data === undefined) return resource;
    // A worksheet rule is kept under its unit's id: the unit it came from is this file now.
    const units = new Set<string>();
    walk(data, (object) => { if (typeof object.unitId === "string") units.add(object.unitId); });
    return { ...resource, data: JSON.stringify(rewrite(data, units)) };
  });
  return { ...(snapshot as object), resources: next } as T;
}

/* ---- changes that bind, rebind or unbind a part ---- */

/** The mutations that bind a permission id into the content, by id. */
const binding = new Set([
  "sheet.mutation.add-range-protection", "sheet.mutation.set-range-protection", "sheet.mutation.add-worksheet-protection",
  "sheet.mutation.set-worksheet-protection", "sheet.mutation.set-worksheet-permission-points",
  "doc.mutation.set-permission-rule", "doc.mutation.set-permission-rules", "slide.mutation.set-permission-rule", "slide.mutation.set-permission-rules",
  "base.mutation.set-permission-rule", "base.mutation.set-permission-rules", "board.mutation.set-permission-rule", "board.mutation.set-permission-rules",
]);
const adding = new Set(["sheet.mutation.add-range-protection", "sheet.mutation.add-worksheet-protection"]);
/** Changes that take bindings out of the content without naming the permission ids: found in the content as it was. */
const unbinding = new Set(["sheet.mutation.delete-worksheet-protection", "sheet.mutation.remove-sheet"]);
export const REVERT = "collaboration.mutation.revert-revision";
/** Whether a change may touch protected parts at all, so that only those changes cost more than the SDK's analysis. */
export const touchesParts = (mutations: readonly { id: string }[]) =>
  mutations.some(({ id }) => binding.has(id) || unbinding.has(id) || id === REVERT || id.endsWith(".delete-range-protection"));

/** A mutation as a changeset carries it: its params, or their serialized form. */
export type CarriedMutation = { id: string; data?: string; params?: unknown };
const paramsOf = (mutation: CarriedMutation) => mutation.params ?? parsed(mutation.data);

/** What a change does to bindings: the ids it binds, whether it makes new ones, and the ids it unbinds. */
function bindingChanges(mutations: readonly CarriedMutation[], before: Binding[]) {
  const bound = new Set<string>();
  const unbound = new Set<string>();
  let adds = false;
  for (const mutation of mutations) {
    const { id } = mutation;
    const params = paramsOf(mutation);
    if (binding.has(id)) {
      if (adding.has(id)) adds = true;
      walk(params, (object) => { if (typeof object.permissionId === "string") bound.add(object.permissionId); });
      // Setting an object's rule to none unbinds whatever it bound.
      walk(params, (object) => {
        if ("rule" in object && object.rule === null && typeof object.objectId === "string") {
          for (const entry of before) if (entry.objectId === object.objectId) unbound.add(entry.permissionId);
        }
      });
    }
    if (unbinding.has(id)) {
      const subUnitId = (params as { subUnitId?: string } | undefined)?.subUnitId;
      // Deleting a sheet takes its protections with it: whoever may not remove them may not delete it.
      for (const entry of before) if (entry.subUnitId === subUnitId && (id === "sheet.mutation.remove-sheet" || entry.resource !== "SHEET_RANGE_PROTECTION_PLUGIN")) unbound.add(entry.permissionId);
    }
  }
  return { bound, unbound, adds };
}

/* ---- the service behind the routes, the checks and the capabilities ---- */

export interface OfficePartsOptions {
  authorization: Authorization;
  memberships?: Memberships;
  people(workspace: string, ids: string[], context?: ExecutionContext): Promise<{ id: string; name: string; picture?: string }[]>;
  /** The content of a file's document at a revision, the newest when none is given; `undefined` when it has none. */
  content(unitID: string, revision?: number): Promise<unknown>;
  /** What the caller may do to the file itself, as the editors are answered. */
  mayFile(context: ExecutionContext, unitID: string, action: "protect" | "edit" | "manage_access"): Promise<boolean>;
  /** Told after a part's line or who it names changed, for the people who have the document open. */
  changed?(unitID: string, parts: string[]): Promise<void>;
}

/** A refusal at the collaboration service, as its clients understand it. */
const denied = (message: string) => new CollabError("PERMISSION_DENIED", message, { retryable: false });
const asDenied = (error: unknown) => {
  if (isWorkspaceError(error)) return denied(error.message);
  return error;
};

export function officeParts(options: OfficePartsOptions) {
  const { authorization } = options;
  const supported = () => {
    if (!authorization.createPart || !authorization.decideParts) throw new WorkspaceError("not_configured", "Protected parts need the authorization service.");
    return authorization as Required<Pick<Authorization, "createPart" | "changePart" | "partsOf" | "decideParts" | "checkPart" | "explainPart" | "partGrants" | "grantPart" | "revokePart" | "unpassedParts" | "boundParts" | "adoptParts">> & Authorization;
  };
  const ref = (context: ExecutionContext, id: string) => ({ workspace: context.workspace, type: PART_TYPE, id });

  /** The part, when it is one of this file's: an id the SDK sends is never trusted to name the file it is in. */
  async function partIn(context: ExecutionContext, unitID: string, id: string) {
    const [part] = await supported().partsOf(context, PART_TYPE, unitID, { ids: [id], removed: true });
    if (!part) throw new WorkspaceError("not_found", "There is no such protection in this document.");
    return part;
  }

  /** Names the subjects a part's collaborators name, and back. */
  async function collaboratorsOf(context: ExecutionContext, grants: { subject: Subject; role: PartRole }[]) {
    const users = grants.filter(({ subject }) => subject.kind === "user").map(({ subject }) => (subject as { id: string }).id);
    const people = new Map((await options.people(context.workspace, users, context)).map((person) => [person.id, person]));
    const groups = grants.filter(({ subject }) => subject.kind === "group").map(({ subject }) => (subject as { id: string }).id);
    const groupNames = groups.length ? await options.memberships?.groupNames?.(context.workspace, groups) ?? new Map<string, string>() : new Map<string, string>();
    return grants.map(({ subject, role }) => {
      const id = collaboratorId(subject);
      const person = subject.kind === "user" ? people.get(subject.id) : undefined;
      const name = person?.name ?? (subject.kind === "group" ? groupNames.get(subject.id) : undefined) ?? (subject.kind === ORGANIZATION_ROLE_SUBJECT ? `Role ${subject.id}` : id);
      return { id, role: role === "manager" ? UnitRole.Owner : UnitRole.Editor, subject: { userID: id, name, avatar: person?.picture ?? "" } };
    });
  }

  /** Names exactly these collaborators on a part as editors or managers; managers named before stay. */
  async function name(context: ExecutionContext, part: Part, collaborators: { id: string; role?: UnitRole }[], mode: "put" | "add") {
    const service = supported();
    const wanted = new Map<string, { subject: Subject; role: PartRole }>();
    for (const collaborator of collaborators) {
      if (!collaborator?.id) continue;
      const subject = subjectOf(collaborator.id);
      wanted.set(collaboratorId(subject), { subject, role: roleOfCollaborator(collaborator.role) ?? "editor" });
    }
    const current = await service.partGrants(context, ref(context, part.id));
    if (mode === "put") {
      for (const grant of current) {
        if (grant.role === "manager" || wanted.has(collaboratorId(grant.subject))) continue;
        await service.revokePart(context, ref(context, part.id), grant.subject);
      }
    }
    for (const { subject, role } of wanted.values()) {
      const there = current.find((grant) => collaboratorId(grant.subject) === collaboratorId(subject));
      if (there && (there.role === role || there.role === "manager")) continue;
      // Naming the file's owner says nothing: they pass every line already.
      await service.grantPart(context, ref(context, part.id), subject, role).catch((error: unknown) => {
        if (isWorkspaceError(error) && error.code === "conflict") return;
        throw error;
      });
    }
  }

  /** The SDK's actions on objects of this file, answered per object: the file's own by `fileAnswer`, a part's here. */
  async function answers(context: ExecutionContext, unitID: string, requests: { objectID: string; actions: UnitAction[] }[], viewing: boolean) {
    const ids = [...new Set(requests.map((request) => request.objectID))];
    const asked = [...new Set(requests.flatMap((request) => request.actions.map(partActionOf)))];
    let decided: Map<string, PartDecision> | undefined;
    try {
      decided = await supported().decideParts(context, PART_TYPE, unitID, ids, asked);
    } catch (error) {
      if (!isWorkspaceError(error)) throw error;
    }
    return requests.map(({ objectID, actions }) => ({
      objectID,
      actions: actions.map((action) => {
        const name = partActionOf(action);
        const allowed = Boolean(decided?.get(objectID)?.answers[name]?.allowed) && (!viewing || name === "view");
        return { action, allowed };
      }),
    }));
  }

  const service = {
    answers,
    /** Tells whoever has the document open that these parts changed. */
    changed: (unitID: string, ids: string[]) => options.changed?.(unitID, ids) ?? Promise.resolve(),

    /* ---- the SDK's routes ---- */
    async create(context: ExecutionContext, objectType: number, body: Record<string, unknown>) {
      const payload = (body.selectRangeObject ?? body.worksheetObject ?? body.documentObject ?? body.slideObject ?? body.baseObject ?? body.boardObject) as
        { unitID?: string; name?: string; collaborators?: { id: string; role?: UnitRole }[]; strategies?: { role: UnitRole; action: UnitAction }[]; scope?: { edit?: ObjectScope } } | undefined;
      if (!payload?.unitID) throw new WorkspaceError("invalid_input", "A protection is made in a document.");
      const type = Number(body.objectType ?? objectType);
      const part = await supported().createPart(context, {
        type: PART_TYPE, parent: payload.unitID, kind: kindOf(type), name: payload.name ?? "", line: lineOf(payload.scope, payload.strategies),
        detail: { objectType: type, ...(payload.strategies?.length ? { strategies: payload.strategies } : {}) },
      });
      if (payload.collaborators?.length) await name(context, part, payload.collaborators, "add");
      await options.changed?.(part.parent, [part.id]);
      return { error: OK, objectID: part.id };
    },
    async update(context: ExecutionContext, objectID: string, body: Record<string, unknown>) {
      const unitID = String(body.unitID ?? "");
      const part = await partIn(context, unitID, objectID);
      const strategies = body.strategies as { role: UnitRole; action: UnitAction }[] | undefined;
      const scope = body.scope as { edit?: ObjectScope } | undefined;
      if (scope || strategies?.length || typeof body.name === "string") {
        await supported().changePart(context, ref(context, part.id), {
          ...(typeof body.name === "string" ? { name: body.name } : {}),
          ...(scope || strategies?.length ? { line: lineOf(scope ?? scopeOf(part.line), strategies ?? (part.detail?.strategies as never)) } : {}),
          ...(strategies?.length ? { detail: { ...part.detail, strategies } } : {}),
        });
      }
      const collaborators = (body.collaborators as { collaborators?: { id: string; role?: UnitRole }[] } | undefined)?.collaborators;
      if (collaborators) await name(context, part, collaborators, "put");
      await options.changed?.(part.parent, [part.id]);
      return { error: OK };
    },
    async list(context: ExecutionContext, body: { unitID?: string; objectIDs?: string[]; actions?: UnitAction[] }) {
      const unitID = String(body.unitID ?? "");
      const ids = (body.objectIDs ?? []).filter((id) => id !== unitID);
      const found = ids.length ? await supported().partsOf(context, PART_TYPE, unitID, { ids, removed: true }) : [];
      const actions = body.actions?.length ? body.actions : [UnitAction.View, UnitAction.Edit, UnitAction.ManageCollaborator, UnitAction.Delete];
      const decided = await answers(context, unitID, found.map((part) => ({ objectID: part.id, actions })), false);
      const creators = new Map((await options.people(context.workspace, [...new Set(found.map((part) => part.createdBy))], context)).map((person) => [person.id, person]));
      return {
        error: OK,
        objects: found.map((part) => {
          const creator = creators.get(part.createdBy);
          return {
            objectID: part.id, unitID, objectType: Number(part.detail?.objectType ?? objectTypeOf(part.kind)), name: part.name, shareOn: false,
            shareRole: UnitRole.Editor, shareScope: 0, creator: { userID: part.createdBy, name: creator?.name ?? part.createdBy, avatar: creator?.picture ?? "" },
            strategies: (part.detail?.strategies as unknown[]) ?? [], scope: scopeOf(part.line),
            actions: decided.find((entry) => entry.objectID === part.id)?.actions ?? [],
          };
        }),
      };
    },
    roles() {
      return {
        error: OK,
        roles: [{ role: UnitRole.Reader, name: "Viewer" }, { role: UnitRole.Editor, name: "Editor" }, { role: UnitRole.Owner, name: "Manager" }],
        actions: [UnitAction.View, UnitAction.Edit, UnitAction.ManageCollaborator, UnitAction.Delete],
        defaultStrategies: [],
      };
    },
    /**
     * Who may be named on a part of this file, for the editors' panels (`objectID` is the file's id), or who a part
     * names. The candidates are the people and sets of people the file's access list gives editing or more, as the
     * directory names them; someone who may not see who has access is offered themselves alone.
     */
    async collaborators(context: ExecutionContext, objectID: string, unitID: string) {
      if (objectID && objectID !== unitID) {
        const part = await partIn(context, unitID, objectID);
        const grants = await supported().partGrants(context, ref(context, part.id)).catch(() => []);
        return { error: OK, collaborators: await collaboratorsOf(context, grants), cfgEnableObjInherit: true };
      }
      const file = { workspace: context.workspace, type: "drive.file", id: unitID };
      const list = await authorization.access(context, file).catch(() => undefined);
      const candidates: { subject: Subject; role: PartRole }[] = [];
      if (list) {
        if (list.owner) candidates.push({ subject: { kind: "user", id: list.owner }, role: "manager" });
        for (const grant of list.grants) {
          if (grant.role !== "editor" && grant.role !== "manager") continue;
          if (candidates.some((entry) => collaboratorId(entry.subject) === collaboratorId(grant.subject))) continue;
          candidates.push({ subject: grant.subject, role: grant.role === "manager" ? "manager" : "editor" });
        }
      } else candidates.push({ subject: { kind: "user", id: context.actor.id }, role: "editor" });
      return { error: OK, collaborators: await collaboratorsOf(context, candidates), cfgEnableObjInherit: true };
    },
    async changeCollaborators(context: ExecutionContext, how: "create" | "put" | "update" | "delete", body: Record<string, unknown>) {
      const part = await partIn(context, String(body.unitID ?? ""), String(body.objectID ?? ""));
      if (how === "delete") await supported().revokePart(context, ref(context, part.id), subjectOf(String(body.collaboratorID ?? "")));
      else {
        const given = how === "update" ? [body.collaborator] : (body.collaborators as unknown[] | undefined) ?? [];
        await name(context, part, given.filter(Boolean) as { id: string; role?: UnitRole }[], how === "put" ? "put" : "add");
      }
      await options.changed?.(part.parent, [part.id]);
      return { error: OK };
    },

    /* ---- every change, from every way in ---- */
    /**
     * The checks the SDK's analysis does not fully make, before a change is applied: binding a part needs it to be one
     * of this file's that the caller manages; unbinding one, by deleting a sheet, a sheet's protection or an object's
     * rule, or by restoring a version, needs managing each part it takes away or puts back.
     */
    async checkSubmitted(context: ExecutionContext, unitID: string, mutations: readonly CarriedMutation[], baseRevision: number) {
      if (!touchesParts(mutations)) return;
      try {
        const before = bindingsOf(await options.content(unitID, baseRevision));
        const { bound, unbound, adds } = bindingChanges(mutations, before);
        if (adds && !await options.mayFile(context, unitID, "protect")) throw denied("Protecting a part of this document needs an editor's access.");
        for (const mutation of mutations) {
          if (mutation.id !== REVERT) continue;
          // A restored version must not lift a protection, or put back one, that the caller may not manage.
          const target = Number((paramsOf(mutation) as { revision?: number } | undefined)?.revision);
          const then = new Set(bindingsOf(await options.content(unitID, target)).map((entry) => entry.permissionId));
          const now = new Set(before.map((entry) => entry.permissionId));
          for (const id of now) if (!then.has(id)) unbound.add(id);
          for (const id of then) if (!now.has(id)) bound.add(id);
        }
        const touched = [...new Set([...bound, ...unbound])];
        if (!touched.length) return;
        const decided = await supported().decideParts(context, PART_TYPE, unitID, touched, ["manage"]);
        for (const id of touched) {
          const decision = decided.get(id)!;
          // An id the content does not bind yet must be a part made for this file: never another file's, never invented.
          if (bound.has(id) && !decision.known && !before.some((entry) => entry.permissionId === id)) throw denied("That protection was not made for this document.");
          if (!decision.answers.manage.allowed) {
            const [part] = decision.known ? await supported().partsOf(context, PART_TYPE, unitID, { ids: [id], removed: true }) : [];
            throw denied(`Changing the protection${part?.name ? ` "${part.name}"` : ""} is for the file's owner and managers and whom the protection names as its managers.`);
          }
        }
      } catch (error) { throw asDenied(error); }
    },
    /** The parts the SDK's analysis found a change needs, each as the caller may do it. */
    async checkRequired(context: ExecutionContext, unitID: string, required: readonly RequiredUnitPermission[]) {
      const onParts = required.filter((entry) => entry.unitID === unitID && entry.objectID && entry.objectID !== unitID);
      try {
        if (required.some((entry) => entry.objectID === unitID && entry.action === UnitAction.CreatePermissionObject) && !await options.mayFile(context, unitID, "protect")) {
          throw denied("Protecting a part of this document needs an editor's access.");
        }
        if (!onParts.length) return;
        const ids = [...new Set(onParts.map((entry) => entry.objectID))];
        const decided = await supported().decideParts(context, PART_TYPE, unitID, ids, [...new Set(onParts.map((entry) => partActionOf(entry.action)))]);
        for (const entry of onParts) {
          const action = partActionOf(entry.action);
          const decision = decided.get(entry.objectID)!;
          if (decision.answers[action]?.allowed) continue;
          const [part] = decision.known ? await supported().partsOf(context, PART_TYPE, unitID, { ids: [entry.objectID], removed: true }) : [];
          const named = part?.name ? `"${part.name}"` : "This part of the document";
          throw denied(action === "manage" ? `Changing the protection of ${part?.name ? named : "this part"} is for the file's owner and managers and whom the protection names as its managers.`
            : `${named} is protected: only the people its protection names, and the file's owner, change it. Ask its author or a manager of the file for access to it.`);
        }
      } catch (error) { throw asDenied(error); }
    },
    /** After a change that may have bound or unbound parts: which parts the content holds now. */
    async settle(workspace: string, unitID: string) {
      const content = await options.content(unitID);
      if (content === undefined) return;
      await supported().boundParts(workspace, PART_TYPE, unitID, bindingsOf(content).map((entry) => entry.permissionId));
    },
    /**
     * Content about to become a file's document, a copy's, an import's or a browser-only document's: each rule whose id
     * is no part of this file becomes one, and the content names the new id.
     */
    async adopt<T>(workspace: string, unitID: string, content: T, by: string): Promise<T> {
      const found = bindingsOf(content);
      const hasMock = resourcesOf(content).some((resource) => MOCK_RESOURCE.test(resource.name));
      if (!found.length && !hasMock) return content;
      const ids = await supported().adoptParts(workspace, PART_TYPE, unitID,
        found.map((entry) => ({ id: entry.permissionId, kind: entry.kind, detail: entry.objectType !== undefined ? { objectType: entry.objectType } : undefined })), by);
      return rebound(content, ids, unitID);
    },
  };
  return service;
}
export type OfficeParts = ReturnType<typeof officeParts>;
