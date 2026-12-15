import { IPermissionService, PermissionStatus, type Univer } from "@univerjs/core";
import { UnitAction, UnitObject } from "@univerjs/protocol";
import { can, type WorkspaceFile } from "@open-workspace/client-core/model";
import type { OfficeMountOptions } from "./session";

const fileObjects = new Set([UnitObject.Workbook, UnitObject.Document, UnitObject.Slide, UnitObject.Base, UnitObject.Board, UnitObject.Pdf]);

/** The Sheets dialog and the other editors' permission warnings share this switch on each Univer instance. */
export function watchPermissionAlerts(univer: Univer, file: WorkspaceFile, options: OfficeMountOptions, worktree?: string) {
  const permissions = univer.__getInjector().get(IPermissionService);
  // Both a live worktree and its merge preview stay quiet even if the reviewer can edit the main file.
  if (worktree || options.view || options.readOnly) {
    permissions.setShowComponents(false);
    return;
  }

  permissions.setShowComponents(can(file, "canEdit"));
  // A role can change without remounting. A protected part must never silence alerts for the whole file.
  const changes = permissions.permissionPointUpdate$.subscribe(point => {
    if (point.unitId !== file.id || point.subType !== UnitAction.Edit || !fileObjects.has(point.type)) return;
    if (point.status === PermissionStatus.DONE) permissions.setShowComponents(point.value === true);
  });
  univer.onDispose(() => changes.unsubscribe());
}
