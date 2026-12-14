import { CommandType, type IMutationInfo, type UniverInstanceType } from "@univerjs/core";
import type { FUniver } from "@univerjs/core/facade";
import type { ExecutionContext } from "@open-workspace/core/context";
import { fileLockRefusalMessage } from "@open-workspace/core/drive-approvals";
import { WorkspaceError } from "@open-workspace/core/errors";
import { CHANGED_ELSEWHERE, contentRevision, type WorkspaceFile } from "@open-workspace/core/files";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Collaboration } from "../collaboration.ts";
import { savedResult, submitToolChange } from "./recovery.ts";
import { keepResources, withUnitTurn } from "./headless.ts";

/*
 * How a tool works on one file of an editor: the file is opened in a Univer without a page (headless.ts), the tool
 * works on it through the Facade the editors use, and what it changed is kept.
 *
 * With collaboration (W8) a program is a participant like a person in an editor: it reads the document's newest
 * revision, its change is recorded as the mutations the Facade ran, and those go to the collaboration service as one
 * changeset under the caller's name, which the service checks, orders and transforms over what others did meanwhile.
 * Without collaboration the whole content is saved to Drive conditionally, and made again on what an editor saved
 * when one saved in between.
 */

/** How a tool opens and keeps one kind of document. */
export interface UnitKind<Unit> {
  type: UniverInstanceType;
  /** The Facade's unit for the file's content, or for an empty document of its kind when it has none yet. */
  open(api: FUniver, file: WorkspaceFile, snapshot: unknown): Unit | Promise<Unit>;
  /** The content as an editor saves it. */
  save(unit: Unit): object;
  /** The few lines a file list shows of it. */
  preview(unit: Unit): string;
}

/** What a tool's work on a file came to: its answer, and the content's revision when it changed something. */
export interface Worked<Result> { result: Result; revision?: number }

/** Runs `work` and gives back the mutations it ran that a document keeps: the ones collaboration carries. */
export async function recorded<Result>(api: FUniver, work: () => Result | Promise<Result>) {
  const mutations: IMutationInfo[] = [];
  const listening = api.addEvent(api.Event.CommandExecuted, (event) => {
    if (event.type === CommandType.MUTATION && !event.options?.onlyLocal && !event.options?.fromCollab) mutations.push({ id: event.id, params: event.params });
  });
  try {
    return { result: await work(), mutations };
  } finally { listening.dispose(); }
}

/** The mutations that change the unit itself, not another one the work made beside it. */
export const ofUnit = (mutations: IMutationInfo[], id: string) => mutations.filter((mutation) => (mutation.params as { unitId?: string } | undefined)?.unitId === id);

/**
 * A change is made to the content as it was read and saved as a change to that revision. An editor may save in the
 * moment between: the change is then made again, to what the editor saved.
 */
export async function onLatest<Result>(change: () => Promise<Result>): Promise<Result> {
  for (let tries = 1; ; tries++) {
    try { return await change(); } catch (error) {
      if (!(error instanceof Error) || error.message !== CHANGED_ELSEWHERE) throw error;
      if (tries === 3) throw new WorkspaceError("conflict", "The file kept being saved by someone else while this ran. Try again.");
    }
  }
}

/** Why a protected file was not changed: programs, agents and models never change one (decision 0044, point 5). */
export const protectedEdit = (name: string) => `${name} is protected: it changes only from an approved browser of a person who may edit it, never through a program or an agent.`;

/** Missing and inaccessible workspace files have the same capability refusal. */
export async function visibleFile(documents: Documents, context: ExecutionContext, id: string) {
  const file = await documents.find(callerOf(context), id);
  if (!file) throw new WorkspaceError("not_found", "There is no file with that id. Use drive.file.list to see the ids.");
  return file;
}

export interface DirectEditCapture {
  context: ExecutionContext;
  file: WorkspaceFile;
  capability: string;
  beforeRevision: number;
  afterRevision: number;
  beforeSnapshot: unknown;
}

export function unitSessions(options: {
  documents: Documents;
  collaboration: Collaboration | undefined;
  license: string;
  onDirectEdit?: (capture: DirectEditCapture) => Promise<void>;
}) {
  const { documents, collaboration, license, onDirectEdit } = options;

  /** The file a call was pointed at, if the caller may read it and it is of a kind the tool works on. */
  async function fileOf(context: ExecutionContext, given: string, ...wanted: string[]) {
    const file = await visibleFile(documents, context, given);
    if (!wanted.includes(file.kind)) throw new WorkspaceError("invalid_input", `${file.name} is a ${file.kind} file. This works on ${wanted.join(" and ")} files.`);
    return file;
  }

  /** Opens a file without a page, lets `work` use it, and keeps what `work` changed when `saves` says it may. */
  async function onUnit<Unit, Result>(context: ExecutionContext, file: WorkspaceFile, kind: UnitKind<Unit>, capability: string | undefined,
    work: (api: FUniver, unit: Unit) => Result | Promise<Result>, onSaved?: (file: WorkspaceFile) => Promise<void>, expectedRevision?: number | "readRevision",
    submitOptions?: { trustedReportingSync?: boolean }): Promise<Worked<Result>> {
    const owner = callerOf(context);
    const unit = { id: file.id, type: kind.type, keepNativePermissions: submitOptions?.trustedReportingSync };
    const checkRevision = (revision: number) => {
      if (typeof expectedRevision === "number" && revision !== expectedRevision) throw new WorkspaceError("precondition_failed", "The source revision changed. Request a new suggestion.");
    };
    if (capability && !await documents.allowed(owner, file.id, "edit")) {
      // A protected file changes only from a person's approved browser (decision 0044): say so, not that the role is missing.
      throw new WorkspaceError("forbidden", file.protected ? protectedEdit(file.name) : "Editing this document requires edit access.", file.protected ? { detail: { protected: true } } : {});
    }
    if (capability) {
      const lock = await documents.lockState?.(owner.workspace, file.id);
      if (lock?.locked) {
        throw new WorkspaceError("conflict", fileLockRefusalMessage(lock), {
          detail: { reason: "file_locked", lockReason: lock.lockReason ?? "manual", ...(lock.lockedForApprovalId ? { approvalId: lock.lockedForApprovalId } : {}) },
          retryable: false,
        });
      }
    }
    if (collaboration) return withUnitTurn(file.id, async open => {
      const { snapshot: before, revision } = await collaboration.read(owner, file.id);
      checkRevision(revision);
      const beforeSnapshot = onDirectEdit ? structuredClone(before) : before;
      const { result, mutations } = await open(license, unit, async api => {
        const document = await kind.open(api, file, before);
        return recorded(api, () => work(api, document));
      });
      const changes = ofUnit(mutations, file.id);
      if (!capability || !changes.length) return { result };
      const afterRevision = await submitToolChange(
        collaboration,
        context,
        file.id,
        changes,
        revision,
        {
          capability,
          kind: file.kind,
          expectedRevision: expectedRevision === "readRevision" ? revision : expectedRevision,
          ...(submitOptions?.trustedReportingSync ? { trustedReportingSync: true } : {}),
        },
        result,
      );
      await onDirectEdit?.({ context, file, capability, beforeRevision: revision, afterRevision, beforeSnapshot });
      return { result, revision: afterRevision };
    });
    return onLatest(() => withUnitTurn(file.id, async open => {
      // Read here, once it is this call's turn, so that it sees what the call before it saved.
      const { snapshot: before, revision } = await documents.read(owner, file.id);
      checkRevision(revision);
      const beforeSnapshot = onDirectEdit ? structuredClone(before) : before;
      const { result, content } = await open(license, unit, async api => {
        const document = await kind.open(api, file, before);
        const { result, mutations } = await recorded(api, () => work(api, document));
        if (!capability || !ofUnit(mutations, file.id).length) return { result, content: undefined };
        return { result, content: { snapshot: keepResources(kind.save(document), before), preview: kind.preview(document) } };
      });
      // Keep this file ordered through commit, but release the editor before waiting for storage.
      if (!content || !capability) return { result };
      const saved = await documents.save(owner, file.id, content, revision, async (entry) => {
        await savedResult(entry.id, result);
        await onSaved?.(entry);
      });
      const afterRevision = contentRevision(saved);
      await onDirectEdit?.({ context, file, capability, beforeRevision: revision, afterRevision, beforeSnapshot });
      return { result, revision: afterRevision };
    }));
  }

  return { fileOf, onUnit };
}
