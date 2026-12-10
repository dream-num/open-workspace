import type { FUniver } from "@univerjs/core/facade";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { WorkspaceFile } from "@open-workspace/core/files";
import type { UnitKind } from "./session.ts";

/*
 * What the tools of each product are given to work with: the file a call names, and a way to read it or change it in
 * a Univer without a page. A change that kept something is told to the rest of the workspace (index.ts).
 */
export interface ToolKit {
  /** The file a call was pointed at, if the caller may read it and it is of a kind the tool works on. */
  fileOf(context: ExecutionContext, given: string, ...kinds: string[]): Promise<WorkspaceFile>;
  /** Opens the file and lets `work` read it; nothing it does is kept. */
  read<Unit, Result>(context: ExecutionContext, file: WorkspaceFile, kind: UnitKind<Unit>, work: (api: FUniver, unit: Unit) => Result | Promise<Result>, expectedRevision?: number): Promise<Result>;
  /** Opens the file, lets `work` change it, and keeps the change as the caller's. Use `readRevision` when the change depends on a value checked by `work`. */
  change<Unit, Result>(context: ExecutionContext, capability: string, file: WorkspaceFile, kind: UnitKind<Unit>,
    work: (api: FUniver, unit: Unit) => Result | Promise<Result>, expectedRevision?: number | "readRevision"): Promise<Result>;
}
