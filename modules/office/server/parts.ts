import { randomUUID } from "node:crypto";
import { RevertRevisionMutation } from "@univerjs-pro/collaboration";
import { CollabError } from "@univerjs-pro/collaboration-service";
import type { IMutationInfo } from "@univerjs/core";
import { ErrorCode, ObjectScope, UnitAction, UnitObject, UnitRole } from "@univerjs/protocol";
import { ORGANIZATION_ROLE_SUBJECT, type Subject } from "@open-workspace/core/access";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { Part, PartDecision, PartLine } from "@open-workspace/core/parts";
import { auditActorAttribution } from "@open-workspace/server-core/agents";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { guardParts, type GuardedChange } from "./parts-guard.ts";

/*
 * Protected parts of the editors' documents (PP1, decision 0095). The SDK keeps which part is protected, inside the
 * document: a range or sheet rule of a workbook, an object binding of a document, presentation, smart table or board,
 * each naming a permission object by its id. The authorization service keeps everything else: the part under its file,
 * its line and who is named on it, decided as a narrowing under the file. This file translates between the two:
 *
 * - the SDK's authorization client asks eleven routes (`/universer-api/authz/...`); each is answered here from the
 *   service, so that the editors' panels make, change, list and check protections in the workspace;
 * - every change to a document, from an editor, an agent or a program, is checked against the parts it touches before
 *   it is applied (parts-guard.ts), and which parts the document holds is settled after it;
 * - content that came with protections of its own, a copy's, an import's or a document's from before its parts were kept
 *   here, brings rules whose ids are no parts of this file: they become parts of it that name nobody, so that only the
 *   file's owner changes what they cover until its managers name people.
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

/* ---- what a document's content says of its parts ---- */

/** A permission object a document's content binds, and where. */
export interface Binding {
  permissionId: string; kind: string; resource: string; subUnitId?: string; objectId?: string; objectType?: number; ranges?: unknown;
  /** The rule's own id, where a sheet has several. */
  ruleId?: string;
  /** What else the rule says, such as its description. */
  rule: Record<string, unknown>;
}

/** The SDK's resources that bind protected parts; the mock's own store of browser-only objects is not one. */
const bindingResource = (name: string) => /PROTECTION|OBJECT_PERMISSION/.test(name) && !name.includes("AuthzIoMock");
const MOCK_RESOURCE = /AuthzIoMock/;

export function walk(value: unknown, visit: (object: Record<string, unknown>) => void) {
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
        ...(typeof object.id === "string" ? { ruleId: object.id } : {}), rule: object,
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

/** Changes that write the document's own protection rules. */
export const isBinding = (id: string) => /\.mutation\.(?:(?:add|set|delete)-(?:range|worksheet)-protection|set-worksheet-permission-points|set-permission-rules?)$/.test(id);
/** A version put back: the SDK makes the document what it was then, its protections included. */
export const REVERT = RevertRevisionMutation.id;

/** A mutation as a changeset carries it: its params, or their serialized form. */
export type CarriedMutation = { id: string; data?: string; params?: unknown };
export const paramsOf = (mutation: CarriedMutation) => mutation.data === undefined ? mutation.params : parsed(mutation.data);

/** What each kind of document calls the changes of its objects' protections. */
export const permissionPrefix: Record<string, string> = { doc: "doc", smartdoc: "doc", slide: "slide", base: "base", board: "board" };

/** The changes that bind a place of the document to another part, or to none. */
export function rebinding(unitId: string, { resource, subUnitId, objectId, objectType, kind, ruleId, rule }: Binding, permissionId: string | null): IMutationInfo[] {
  const next = { ...rule, permissionId };
  if (resource === "SHEET_RANGE_PROTECTION_PLUGIN") {
    return [permissionId ? { id: "sheet.mutation.set-range-protection", params: { unitId, subUnitId, ruleId, rule: next } }
      : { id: "sheet.mutation.delete-range-protection", params: { unitId, subUnitId, ruleIds: [ruleId] } }];
  }
  if (resource === "SHEET_WORKSHEET_PROTECTION_PLUGIN") {
    return [permissionId ? { id: "sheet.mutation.set-worksheet-protection", params: { unitId, subUnitId, rule: next } } : { id: "sheet.mutation.delete-worksheet-protection", params: { unitId, subUnitId } }];
  }
  if (resource === "SHEET_WORKSHEET_PROTECTION_POINT_PLUGIN" && permissionId) return [{ id: "sheet.mutation.set-worksheet-permission-points", params: { unitId, subUnitId, rule: next } }];
  const prefix = permissionPrefix[kind.split(".")[0]];
  if (objectId && prefix) return [{ id: `${prefix}.mutation.set-permission-rule`, params: { unitId, objectId, objectType, rule: permissionId ? next : null } }];
  throw new WorkspaceError("unsupported", "This protection is changed in the editor.");
}

/* ---- the service behind the routes, the checks and the capabilities ---- */

export interface OfficePartsOptions {
  authorization: Authorization;
  memberships?: Memberships;
  people(workspace: string, ids: string[], context?: ExecutionContext): Promise<{ id: string; name: string; picture?: string }[]>;
  /** The content of a file's document and the revision it is at; `undefined` when the file has none yet. */
  content(unitID: string): Promise<{ data: unknown; revision: number } | undefined>;
  /** The newest revision of a file's document. */
  revision(unitID: string): Promise<number | undefined>;
  /** The content Drive keeps for a file whose document nobody opened yet, and how to make the document from it, as its owner. */
  unopened(workspace: string, unitID: string): Promise<{ data: unknown; open(): Promise<unknown> } | undefined>;
  /** Who owns the file; nobody owns one in a shared drive. */
  ownerOf(workspace: string, unitID: string): Promise<string | undefined>;
  /** Who put the file where it is, a copy's maker, in a shared drive too. */
  makerOf(workspace: string, unitID: string): Promise<string | undefined>;
  /** The workspace's own change of the document, decided already. */
  submit(unitID: string, mutations: IMutationInfo[], revision: number): Promise<unknown>;
  /** What the caller may do to the file itself, as the editors are answered. */
  mayFile(context: ExecutionContext, unitID: string, action: "protect"): Promise<boolean>;
  /** Told after a part's line or who it names changed, for the people who have the document open. */
  changed?(unitID: string, parts: string[]): Promise<void>;
  log(error: unknown): void;
  /** Records in the audit a protection changed inside the document, as the capability it stands for. */
  record?(context: ExecutionContext, capability: string, part: string, outcome: "done" | WorkspaceError["code"]): Promise<void>;
}

/** Records a change of a protection that no capability ran, the page's or one inside a document, as the capability it stands for. */
export const partRecorder = (log: Pick<AuditRepository, "add"> | undefined) => async (context: ExecutionContext, capability: string, part: string, outcome: "done" | WorkspaceError["code"]) => {
  const { actedBy, agentKind, onBehalfOfUserId } = auditActorAttribution(context);
  await log?.add({
    id: randomUUID(), workspace: context.workspace, at: Date.now(), actor: context.actor, channel: context.channel, capability, outcome, requestId: context.requestId,
    ...(context.correlationId ? { correlationId: context.correlationId } : {}), ...(context.delegation ? { delegation: context.delegation } : {}),
    ...(actedBy ? { actedBy } : {}), ...(agentKind ? { agentKind } : {}), ...(onBehalfOfUserId ? { onBehalfOfUserId } : {}),
    operation: { service: "office", resource: { workspace: context.workspace, type: PART_TYPE, id: part } },
  }).catch(() => undefined);
};

/** A refusal at the collaboration service, as its clients understand it. */
const denied = (message: string) => new CollabError("PERMISSION_DENIED", message, { retryable: false });
const asDenied = (error: unknown) => {
  if (isWorkspaceError(error)) return denied(error.message);
  return error;
};

export function officeParts(options: OfficePartsOptions) {
  const { authorization } = options;
  authorization.registerParts?.({ type: PART_TYPE, parent: "drive.file" }, (workspace, unitID) => ready(workspace, unitID));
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
  async function collaboratorsOf(context: ExecutionContext, grants: { subject: Subject; role?: UnitRole }[]) {
    const users = grants.filter(({ subject }) => subject.kind === "user").map(({ subject }) => (subject as { id: string }).id);
    const people = new Map((await options.people(context.workspace, users, context)).map((person) => [person.id, person]));
    const groups = grants.filter(({ subject }) => subject.kind === "group").map(({ subject }) => (subject as { id: string }).id);
    const groupNames = groups.length ? await options.memberships?.groupNames?.(context.workspace, groups) ?? new Map<string, string>() : new Map<string, string>();
    return grants.map(({ subject, role }) => {
      const id = collaboratorId(subject);
      const person = subject.kind === "user" ? people.get(subject.id) : undefined;
      const name = person?.name ?? (subject.kind === "group" ? groupNames.get(subject.id) : undefined) ?? (subject.kind === ORGANIZATION_ROLE_SUBJECT ? `Role ${subject.id}` : id);
      return { id, role: role ?? UnitRole.Editor, subject: { userID: id, name, avatar: person?.picture ?? "" } };
    });
  }

  /** Whom a panel's collaborators name. Its owner is the file's, who passes every part without being named. */
  const namedBy = (collaborators: { id: string; role?: UnitRole }[] = []) =>
    collaborators.filter((collaborator) => collaborator?.id && collaborator.role !== UnitRole.Reader).map((collaborator) => subjectOf(collaborator.id));

  /** Names exactly these people and sets of people on a part, or these beside the others. */
  async function name(context: ExecutionContext, part: Part, subjects: Subject[], mode: "put" | "add") {
    const service = supported();
    const wanted = new Map(subjects.map((subject) => [collaboratorId(subject), subject]));
    const current = new Map((await service.partGrants(context, ref(context, part.id))).map(({ subject }) => [collaboratorId(subject), subject]));
    // The panels show whom a part names beside its maker, so a list from one without them does not take them off.
    if (mode === "put") for (const [id, subject] of current) if (!wanted.has(id) && id !== part.createdBy) await service.revokePart(context, ref(context, part.id), subject);
    for (const [id, subject] of wanted) {
      if (current.has(id)) continue;
      // Naming the file's owner says nothing: they pass every line already.
      await service.grantPart(context, ref(context, part.id), subject).catch((error: unknown) => {
        if (!isWorkspaceError(error) || error.code !== "conflict") throw error;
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

  const adoptable = (found: Binding[]) => found.map(({ permissionId, kind, objectType, rule }) => ({
    id: permissionId, kind, ...(typeof rule.description === "string" ? { name: rule.description } : {}), ...(objectType !== undefined ? { detail: { objectType } } : {}),
  }));

  /**
   * Makes the parts say what the document holds: those it binds are in effect, the others not. A rule whose id is no
   * part of this file, as a document has that was protected before its parts were kept here, becomes one. Read again
   * until nobody changed the document meanwhile, so that an older look never undoes a newer one.
   */
  async function settle(workspace: string, unitID: string, by?: ExecutionContext) {
    const service = supported();
    for (let attempt = 0; attempt < 5; attempt++) {
      const content = await options.content(unitID);
      if (!content) return;
      const found = bindingsOf(content.data);
      const ids = found.length ? await service.adoptParts(workspace, PART_TYPE, unitID, adoptable(found), { by: await options.ownerOf(workspace, unitID) ?? "system", keep: true }) : new Map<string, string>();
      // An id another file's part has, as a copy from before has: the document names the new part instead.
      const moved = found.filter((entry) => (ids.get(entry.permissionId) ?? entry.permissionId) !== entry.permissionId);
      if (moved.length) await options.submit(unitID, moved.flatMap((entry) => rebinding(unitID, entry, ids.get(entry.permissionId)!)), content.revision);
      await service.boundParts(workspace, PART_TYPE, unitID, [...new Set(ids.values())], by ? { by } : {});
      if (await options.revision(unitID) === content.revision) return;
    }
  }

  /** Looks once at a document nobody looked at since this server started, before its parts are counted or a change of it is checked. */
  const looked = new Map<string, Promise<void>>();
  function ready(workspace: string, unitID: string): Promise<void> {
    const before = looked.get(unitID);
    if (before) return before;
    const look = (async () => {
      if (await options.revision(unitID) !== undefined) return settle(workspace, unitID);
      // A copy nobody opened yet holds its protections in what Drive keeps of it: its document is made from that.
      const kept = await options.unopened(workspace, unitID);
      if (kept && bindingsOf(kept.data).length) await kept.open();
      // Content may still come to a file that has none.
      else looked.delete(unitID);
    })();
    looked.set(unitID, look);
    look.catch(() => { if (looked.get(unitID) === look) looked.delete(unitID); });
    return look;
  }

  const service = {
    answers,
    /** Whom a part names, each with the name the directory gives it. */
    async named<T extends { subject: Subject }>(context: ExecutionContext, grants: T[]): Promise<(T & { name: string })[]> {
      const called = await collaboratorsOf(context, grants);
      return grants.map((grant, index) => ({ ...grant, name: called[index].subject.name }));
    },
    /** Tells whoever has the document open that these parts changed. */
    changed: (unitID: string, ids: string[]) => options.changed?.(unitID, ids) ?? Promise.resolve(),

    /* ---- the SDK's routes ---- */
    async create(context: ExecutionContext, objectType: number, body: Record<string, unknown>) {
      const payload = (body.selectRangeObject ?? body.worksheetObject ?? body.documentObject ?? body.slideObject ?? body.baseObject ?? body.boardObject) as
        { unitID?: string; name?: string; collaborators?: { id: string; role?: UnitRole }[]; strategies?: { role: UnitRole; action: UnitAction }[]; scope?: { edit?: ObjectScope } } | undefined;
      if (!payload?.unitID) throw new WorkspaceError("invalid_input", "A protection is made in a document.");
      const type = Number(body.objectType ?? objectType);
      // Only Sheets' panel asks for a name; the other editors send the id of the object for one.
      const part = await supported().createPart(context, {
        type: PART_TYPE, parent: payload.unitID, kind: kindOf(type), name: kindOf(type).startsWith("sheet") ? payload.name ?? "" : "", line: lineOf(payload.scope, payload.strategies),
        detail: { objectType: type, ...(payload.strategies?.length ? { strategies: payload.strategies } : {}) },
        named: payload.scope?.edit === ObjectScope.SomeCollaborator || !payload.scope ? namedBy(payload.collaborators) : [],
      });
      return { error: OK, objectID: part.id };
    },
    async update(context: ExecutionContext, objectID: string, body: Record<string, unknown>) {
      const unitID = String(body.unitID ?? "");
      const part = await partIn(context, unitID, objectID);
      const strategies = body.strategies as { role: UnitRole; action: UnitAction }[] | undefined;
      const scope = body.scope as { edit?: ObjectScope } | undefined;
      // Sheets' panel sends an empty name with every change, and the other editors the id of the object: no new name.
      const renamed = part.kind.startsWith("sheet") && typeof body.name === "string" && body.name ? body.name : undefined;
      if (scope || strategies?.length || renamed) {
        await supported().changePart(context, ref(context, part.id), {
          ...(renamed ? { name: renamed } : {}),
          ...(scope || strategies?.length ? { line: lineOf(scope ?? scopeOf(part.line), strategies ?? (part.detail?.strategies as never)) } : {}),
          ...(strategies?.length ? { detail: { ...part.detail, strategies } } : {}),
        });
      }
      const collaborators = (body.collaborators as { collaborators?: { id: string; role?: UnitRole }[] } | undefined)?.collaborators;
      if (collaborators) await name(context, part, scope?.edit === ObjectScope.OneSelf ? [] : namedBy(collaborators), "put");
      await options.changed?.(part.parent, [part.id]);
      return { error: OK };
    },
    async list(context: ExecutionContext, body: { unitID?: string; objectIDs?: string[]; actions?: UnitAction[] }) {
      const unitID = String(body.unitID ?? "");
      const ids = (body.objectIDs ?? []).filter((id) => id !== unitID);
      const found = ids.length ? await supported().partsOf(context, PART_TYPE, unitID, { ids, removed: true }) : [];
      const actions = body.actions?.length ? [...new Set([...body.actions, UnitAction.ManageCollaborator])] : [UnitAction.View, UnitAction.Edit, UnitAction.ManageCollaborator, UnitAction.Delete];
      const decided = await answers(context, unitID, found.map((part) => ({ objectID: part.id, actions })), false);
      const creators = new Map((await options.people(context.workspace, [...new Set(found.map((part) => part.createdBy))], context)).map((person) => [person.id, person]));
      return {
        error: OK,
        objects: found.map((part) => {
          const creator = creators.get(part.createdBy);
          const answered = decided.find((entry) => entry.objectID === part.id)?.actions ?? [];
          // The SDK's panels let a protection's creator change it whatever they may do in the file: one who may not edit
          // the file any more is shown by name, not as who may change it.
          const mine = part.createdBy === context.actor.id && !answered.some((entry) => entry.action === UnitAction.ManageCollaborator && entry.allowed);
          return {
            objectID: part.id, unitID, objectType: Number(part.detail?.objectType ?? objectTypeOf(part.kind)), name: part.name, shareOn: false,
            shareRole: UnitRole.Editor, shareScope: 0, creator: { userID: mine ? "" : part.createdBy, name: creator?.name ?? part.createdBy, avatar: creator?.picture ?? "" },
            strategies: (part.detail?.strategies as unknown[]) ?? [], scope: scopeOf(part.line),
            actions: answered,
          };
        }),
      };
    },
    roles() {
      return {
        error: OK,
        roles: [{ role: UnitRole.Reader, name: "Viewer" }, { role: UnitRole.Editor, name: "Editor" }, { role: UnitRole.Owner, name: "Owner" }],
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
        // Its maker passes it without being chosen, as the file's owner does: the panels choose among the others.
        const grants = (await supported().partGrants(context, ref(context, part.id)).catch(() => [])).filter(({ subject }) => !(subject.kind === "user" && subject.id === part.createdBy));
        return { error: OK, collaborators: await collaboratorsOf(context, grants), cfgEnableObjInherit: true };
      }
      const file = { workspace: context.workspace, type: "drive.file", id: unitID };
      const list = await authorization.access(context, file).catch(() => undefined);
      const candidates: { subject: Subject; role: UnitRole }[] = [];
      if (list) {
        if (list.owner) candidates.push({ subject: { kind: "user", id: list.owner }, role: UnitRole.Owner });
        for (const grant of list.grants) {
          if (grant.role !== "editor" && grant.role !== "manager") continue;
          if (candidates.some((entry) => collaboratorId(entry.subject) === collaboratorId(grant.subject))) continue;
          candidates.push({ subject: grant.subject, role: UnitRole.Editor });
        }
      } else candidates.push({ subject: { kind: "user", id: context.actor.id }, role: UnitRole.Editor });
      return { error: OK, collaborators: await collaboratorsOf(context, candidates), cfgEnableObjInherit: true };
    },
    async changeCollaborators(context: ExecutionContext, how: "create" | "put" | "update" | "delete", body: Record<string, unknown>) {
      const part = await partIn(context, String(body.unitID ?? ""), String(body.objectID ?? ""));
      if (how === "delete") await supported().revokePart(context, ref(context, part.id), subjectOf(String(body.collaboratorID ?? "")));
      else {
        const given = how === "update" ? [body.collaborator] : (body.collaborators as unknown[] | undefined) ?? [];
        await name(context, part, namedBy(given.filter(Boolean) as { id: string; role?: UnitRole }[]), how === "put" ? "put" : "add");
      }
      await options.changed?.(part.parent, [part.id]);
      return { error: OK };
    },

    /* ---- every change, from every way in ---- */
    /**
     * Checks a change against the document's parts before it is applied, and applies it (parts-guard.ts). What it binds
     * is in effect first; after it, the parts are settled with what the document holds then.
     */
    async change(change: GuardedChange & { workspace: string; recorded: boolean }, next: () => Promise<void>) {
      const { context, unitID, workspace } = change;
      await ready(workspace, unitID);
      const service = supported();
      let checked: Awaited<ReturnType<typeof guardParts>>;
      try {
        checked = await guardParts(change, {
          unpassed: (who, id) => service.unpassedParts(who, { workspace: who.workspace, type: "drive.file", id }),
          parts: (who, id, ids) => service.partsOf(who, PART_TYPE, id, { ids, removed: true }),
          decide: (who, id, ids, actions) => service.decideParts(who, PART_TYPE, id, ids, actions),
          mayProtect: (who, id) => options.mayFile(who, id, "protect"),
        });
      } catch (error) { throw asDenied(error); }
      if (checked.bound.length) await service.boundParts(workspace, PART_TYPE, unitID, checked.bound, { adding: true, by: context });
      try { await next(); } finally {
        if (checked.settles) {
          await settle(workspace, unitID, context).catch(options.log);
          const told = [...new Set([...checked.bound, ...checked.managed])];
          if (told.length) await options.changed?.(unitID, told).catch(options.log);
        }
      }
      if (change.recorded) for (const id of checked.managed) await options.record?.(context, checked.removed.includes(id) ? "office.part.unprotect" : "office.part.update", id, "done").catch(options.log);
    },
    settle, ready,
    /**
     * Content about to become a file's document, a copy's, an import's or a browser-only document's: each rule whose id
     * is no part of this file becomes one, and the content names the new id. They are whoever's made the file: who makes
     * a copy owns its parts (the owner, 2026-12-12).
     */
    async adopt<T>(workspace: string, unitID: string, content: T, by: string): Promise<T> {
      const found = bindingsOf(content);
      // As it was given where it protects nothing: Drive's copy is then left alone, and the file does not count as changed.
      if (!found.length) return content;
      const maker = await options.makerOf(workspace, unitID) ?? by;
      const owner = await options.ownerOf(workspace, unitID);
      return rebound(content, await supported().adoptParts(workspace, PART_TYPE, unitID, adoptable(found), { by: maker, ...(maker !== owner ? { names: maker } : {}) }), unitID);
    },
  };
  return service;
}
export type OfficeParts = ReturnType<typeof officeParts>;
