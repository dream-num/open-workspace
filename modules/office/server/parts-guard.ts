import type { ISetObjectPermissionRulesMutationParams } from "@univerjs/core";
import type { RequiredUnitPermission } from "@univerjs-pro/collaboration-service";
import { SetBasePermissionRulesMutation } from "@univerjs-pro/bases";
import { UniverType } from "@univerjs/protocol";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Part, PartDecision } from "@open-workspace/core/parts";
import { canonical, gone, unchanged } from "./parts-content.ts";
import { BASE_PERMISSION_RESOURCE, REPORTING_LOCK_PREFIX, reportingRecordRule } from "./reporting-lock.ts";
import { follows, operationsOf } from "./parts-structure.ts";
import { bindingsOf, isBinding, paramsOf, partActionOf, REVERT, type Binding, type CarriedMutation } from "./parts.ts";

/*
 * The check of a change against the document's protected parts (PP1, decision 0095), at the one place every change
 * passes on its way into a document: an editor's, an agent's, a program's, a merged worktree's, a restored version's.
 * It is asked with the change as it will be applied and the content it will be applied to, and refuses it when
 *
 * - it changes what a part holds and its author does not pass the part. The SDK's permission analysis names the parts
 *   of the changes it knows; for every other change the content of each part is compared before and after it, so that a
 *   change nobody thought of is refused where it reaches into a part, and allowed where it does not. Rows and columns
 *   put in, taken out or moved around a part are compared too, because the editors then write the formulas inside it
 *   again, which is no change of it (parts-structure.ts);
 * - it takes a protection out of the document, moves it to another place or puts one in another's place, which is for
 *   whoever made the part and the file's owner and managers; or it binds an id that is no part made for this document. A protection that goes
 *   with the content it covered, or grows with rows put into it, is a change of that content and nothing more.
 */

/** Changes to a workbook whose reach into protected ranges and sheets the SDK's analysis names in full. */
const ANALYSED = new Set([
  "sheet.mutation.set-range-values", "sheet.mutation.add-worksheet-merge", "sheet.mutation.remove-worksheet-merge", "sheet.mutation.insert-row", "sheet.mutation.insert-col",
  "sheet.mutation.remove-rows", "sheet.mutation.remove-col", "sheet.mutation.move-rows", "sheet.mutation.move-columns", "sheet.mutation.reorder-range",
  "sheet.mutation.set.numfmt", "sheet.mutation.remove.numfmt", "sheet.mutation.add-conditional-rule", "sheet.mutation.set-conditional-rule", "sheet.mutation.delete-conditional-rule",
  "data-validation.mutation.addRule", "data-validation.mutation.removeRule",
]);
/** Changes that reach into no part: how the sheets are ordered, what a filter shows, what the workbook is called. */
const BESIDE = new Set([
  "sheet.mutation.set-worksheet-order", "sheet.mutation.set-workbook-name", "sheet.mutation.set-filter-range", "sheet.mutation.set-filter-criteria", "sheet.mutation.remove-filter",
  "sheet.mutation.re-calc-filter", "sheet.mutation.mark-dirty-filter-change", "doc.mutation.rename-doc", "slide.mutation.set-name",
]);

/** Whether the parts' content has to be compared: the analysis of the other editors' changes leaves some out, so theirs always is. */
function compared(type: UniverType, mutations: readonly CarriedMutation[]) {
  return mutations.some((mutation) => {
    if (BESIDE.has(mutation.id) || isBinding(mutation.id)) return false;
    if (type !== UniverType.UNIVER_SHEET) return true;
    if (mutation.id === "sheet.mutation.move-range") {
      const params = paramsOf(mutation) as { from?: { subUnitId?: string }; to?: { subUnitId?: string } } | undefined;
      return params?.from?.subUnitId !== params?.to?.subUnitId;
    }
    return !ANALYSED.has(mutation.id);
  });
}

/** Worksheet permissions the SDK presents independently of editing cells. Only a batch made entirely
 * of these changes on the same sheet may be admitted by its individual permissions. */
const worksheetActions: Record<string, string> = {
  "sheet.mutation.insert-row": "insertrow", "sheet.mutation.insert-col": "insertcolumn",
  "sheet.mutation.remove-rows": "deleterow", "sheet.mutation.remove-col": "deletecolumn",
  "sheet.mutation.set-worksheet-row-height": "setrowstyle", "sheet.mutation.set-row-visible": "setrowstyle",
  "sheet.mutation.set-row-data": "setrowstyle", "sheet.mutation.set-col-visible": "setcolumnstyle",
  "sheet.mutation.set-worksheet-col-width": "setcolumnstyle", "sheet.mutation.set-col-data": "setcolumnstyle",
  "sheet.mutation.reorder-range": "sort",
};

function worksheetChange(mutations: readonly CarriedMutation[], unitID: string) {
  let sheet: string | undefined;
  const actions = new Set<string>();
  for (const mutation of mutations) {
    const params = paramsOf(mutation) as { subUnitId?: string; unitId?: string; cellValue?: Record<string, Record<string, unknown>>; isOverrideStyle?: boolean } | undefined;
    if (!params?.subUnitId || params.unitId !== unitID || (sheet && sheet !== params.subUnitId)) return undefined;
    sheet = params.subUnitId;
    const action = worksheetActions[mutation.id];
    if (action) actions.add(action);
    else if (mutation.id === "sheet.mutation.set-range-values" && params.cellValue) {
      if (params.isOverrideStyle) actions.add("setcellstyle");
      for (const row of Object.values(params.cellValue)) for (const cell of Object.values(row)) {
        if (cell === null) {
          actions.add("setcellstyle");
          actions.add("setcellvalue");
        } else if (cell && typeof cell === "object") {
          for (const key of Object.keys(cell)) {
            if (key === "s") actions.add("setcellstyle");
            else if (["v", "t", "f", "si", "p"].includes(key)) actions.add("setcellvalue");
            else return undefined;
          }
        } else return undefined;
      }
    } else return undefined;
  }
  return sheet && actions.size ? { sheet, actions: [...actions] } : undefined;
}

export interface GuardedChange {
  context: ExecutionContext;
  trustedReportingSync?: boolean;
  type: UniverType;
  mutations: readonly CarriedMutation[];
  /** The SDK's analysis of the change. */
  required: readonly RequiredUnitPermission[];
  unitID: string;
  /** The content the change is applied to, and what it makes of it. Read only when needed. */
  before(): Promise<unknown>;
  after(): Promise<unknown>;
}

export interface GuardPorts {
  /** The parts in effect in the document that the caller does not pass. */
  unpassed(context: ExecutionContext, unitID: string): Promise<Part[]>;
  /** These ids' parts of this document, in effect or not. */
  parts(context: ExecutionContext, unitID: string, ids: string[]): Promise<Part[]>;
  decide(context: ExecutionContext, unitID: string, ids: string[], actions: string[]): Promise<Map<string, PartDecision>>;
  mayProtect(context: ExecutionContext, unitID: string): Promise<boolean>;
}

/** Which rule of the document a binding is: the same part may be bound by several. */
const keyOf = (entry: Binding) => JSON.stringify([entry.permissionId, entry.resource, entry.subUnitId, entry.ruleId ?? entry.objectId]);
/** What a rule says beside where it is. */
const sayingOf = ({ rule }: Binding) => { const { ranges: _ranges, ...rest } = rule; return JSON.stringify(canonical(rest)); };
/** Reporting rules are created by the server synchronizer before PP1 has a part to bind. */
function requestedReportingRules(change: GuardedChange): Map<string, string> {
  const requested = new Map<string, string>();
  if (!change.trustedReportingSync || change.type !== UniverType.UNIVER_BASE) return requested;
  for (const mutation of change.mutations) {
    if (mutation.id !== SetBasePermissionRulesMutation.id) continue;
    const params = paramsOf(mutation) as ISetObjectPermissionRulesMutationParams | undefined;
    if (params?.unitId !== change.unitID || !Array.isArray(params.rules)) continue;
    for (const update of params.rules) {
      if (update?.rule && update.rule.objectId === update.objectId && update.rule.objectType === update.objectType) requested.set(update.objectId, update.rule.permissionId);
    }
  }
  return requested;
}

function nativeReportingRecord(entry: Binding, snapshot: unknown): boolean {
  if (entry.resource !== BASE_PERMISSION_RESOURCE || entry.kind !== "base.record" || !entry.permissionId.startsWith(REPORTING_LOCK_PREFIX)) return false;
  const table = entry.objectId?.split("/")[1];
  const recordId = entry.permissionId.slice(REPORTING_LOCK_PREFIX.length);
  if (!table || !recordId) return false;
  try {
    const rule = reportingRecordRule(decodeURIComponent(table), recordId);
    return Object.keys(entry.rule).length === 3 && entry.rule.objectType === rule.objectType && entry.rule.objectId === rule.objectId && !gone(snapshot, entry);
  } catch {
    return false;
  }
}
const manages = (part: Pick<Part, "name"> | undefined) => new WorkspaceError("forbidden",
  `Changing the protection of ${part?.name ? `"${part.name}"` : "this part"} is for whoever protected it and for the file's owner and managers.`);
const protectedPart = (part: Pick<Part, "name"> | undefined) => new WorkspaceError("forbidden",
  `${part?.name ? `"${part.name}"` : "This part of the document"} is protected: only whoever protected it, the people its protection names and the file's owner change it. Ask for access to it.`);

/** A change let through: the parts it binds, those whose protection it changes or takes away, and whether the parts are to be settled after it. */
export interface Guarded { bound: string[]; managed: string[]; removed: string[]; settles: boolean }

/**
 * Refuses the change, or answers which parts it binds: they are in effect before it is applied, so that no moment
 * passes in which the document holds a protection that nothing keeps.
 */
export async function guardParts(change: GuardedChange, ports: GuardPorts): Promise<Guarded> {
  const { context, unitID, mutations, type } = change;
  const restores = mutations.some(({ id }) => id === REVERT);
  const binds = mutations.some(({ id }) => isBinding(id));
  const operations = type === UniverType.UNIVER_SHEET ? operationsOf(mutations) : [];
  const unpassed = await ports.unpassed(context, unitID);
  const sheets = new Set(unpassed.filter((part) => part.kind === "sheet" && part.line.actions).map((part) => part.id));
  const worksheet = sheets.size ? worksheetChange(mutations, unitID) : undefined;
  const compares = unpassed.length > 0 && (Boolean(worksheet) || operations.length > 0 || compared(type, mutations));

  // What the SDK's analysis names, unless the comparison says it better.
  const onParts = unpassed.length ? change.required.filter((entry) => entry.unitID === unitID && entry.objectID !== unitID && !["view", "manage"].includes(partActionOf(entry.action))
    && !((operations.length || (worksheet && sheets.has(entry.objectID))) && partActionOf(entry.action) === "edit")) : [];
  if (onParts.length) {
    const decided = await ports.decide(context, unitID, [...new Set(onParts.map((entry) => entry.objectID))], [...new Set(onParts.map((entry) => partActionOf(entry.action)))]);
    for (const entry of onParts) {
      if (!decided.get(entry.objectID)?.answers[partActionOf(entry.action)]?.allowed) throw protectedPart(unpassed.find((part) => part.id === entry.objectID));
    }
  }
  const removes = mutations.some(({ id }) => id === "sheet.mutation.remove-sheet") || (type !== UniverType.UNIVER_SHEET && compared(type, mutations));
  if (!compares && !binds && !restores) return { bound: [], managed: [], removed: [], settles: removes };

  const [before, after] = await Promise.all([change.before(), change.after()]);
  const now = new Map(bindingsOf(before).map((entry) => [keyOf(entry), entry]));
  const then = new Map(bindingsOf(after).map((entry) => [keyOf(entry), entry]));

  if (compares) {
    // Someone may sort in a part they may not edit: it is whole to them all the same.
    const decided = await ports.decide(context, unitID, unpassed.map((part) => part.id), ["edit", "manage", ...(worksheet?.actions ?? [])]);
    for (const [key, entry] of now) {
      const part = unpassed.find(({ id }) => id === entry.permissionId);
      if (!part) continue;
      const answers = decided.get(part.id)?.answers;
      const next = then.get(key);
      if (worksheet && next && sheets.has(part.id) && entry.subUnitId === worksheet.sheet) {
        if (worksheet.actions.some((action) => !answers?.[action]?.allowed)) throw protectedPart(part);
        continue;
      }
      if (answers?.edit?.allowed) continue;
      if (!next && !decided.get(part.id)?.answers.manage?.allowed) throw manages(part);
      if (!unchanged(before, after, entry, next ?? entry, operations)) throw protectedPart(part);
    }
  }
  if (!binds && !restores) return { bound: [], managed: [], removed: [], settles: removes };

  /* ---- the protections themselves ---- */
  const managed = new Set<string>();
  for (const [key, entry] of now) {
    const next = then.get(key);
    if (!next) { if (!gone(after, entry) && !(entry.ranges && follows(entry.ranges as never, [], operations, entry.subUnitId!))) managed.add(entry.permissionId); continue; }
    if (sayingOf(next) !== sayingOf(entry) || !follows((entry.ranges ?? []) as never, (next.ranges ?? []) as never, operations, entry.subUnitId ?? "")) managed.add(entry.permissionId);
  }
  const held = new Set([...now.values()].map((entry) => entry.permissionId));
  const fresh = new Set<string>();
  const requested = requestedReportingRules(change);
  const needsPart = new Set<string>();
  for (const [key, entry] of then) {
    if (!held.has(entry.permissionId)) {
      fresh.add(entry.permissionId);
      if (!entry.objectId || requested.get(entry.objectId) !== entry.permissionId || !nativeReportingRecord(entry, after)) needsPart.add(entry.permissionId);
    }
    // A part bound in a second place is moved, as far as whom it keeps out is concerned.
    else if (!now.has(key)) managed.add(entry.permissionId);
  }
  if (fresh.size && !await ports.mayProtect(context, unitID)) throw new WorkspaceError("forbidden", "Protecting a part of this document needs an editor's access.");
  const touched = [...new Set([...managed, ...fresh])];
  if (!touched.length) return { bound: [], managed: [], removed: [], settles: true };
  const parts = new Map((await ports.parts(context, unitID, touched)).map((part) => [part.id, part]));
  const decided = await ports.decide(context, unitID, touched, ["edit", "manage"]);
  for (const id of touched) {
    const part = parts.get(id);
    const answers = decided.get(id)?.answers;
    // An id the document does not hold yet is a part made for this document: never another's, never invented. Whoever
    // may protect puts in what they made, and puts back what was taken out if they may change what it covers.
    if (fresh.has(id)) {
      if (!part) {
        if (needsPart.has(id)) throw new WorkspaceError("forbidden", "That protection was not made for this document.");
        // Settle adopts this native lock only once the reporting changeset has actually committed.
        fresh.delete(id);
        continue;
      }
      if (part.createdBy === context.actor.id || answers?.edit?.allowed) continue;
    }
    if (!answers?.manage?.allowed) throw manages(part);
  }
  const left = new Set([...then.values()].map((entry) => entry.permissionId));
  return { bound: [...fresh], managed: [...managed], removed: [...managed].filter((id) => !left.has(id)), settles: true };
}
