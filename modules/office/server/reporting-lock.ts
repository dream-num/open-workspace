import { getBaseRecordPermissionObjectId } from "@univerjs-pro/bases";
import { UnitObject } from "@univerjs/protocol";

export const BASE_PERMISSION_RESOURCE = "BASE_OBJECT_PERMISSION_PLUGIN";
export const REPORTING_LOCK_PREFIX = "approvals-reporting-readonly:";

/** The native Base rule written by approval reporting for one record, including its table-scoped SDK object id. */
export function reportingRecordRule(tableId: string, recordId: string) {
  return { objectId: getBaseRecordPermissionObjectId(tableId, recordId), objectType: UnitObject.BaseRecord, permissionId: REPORTING_LOCK_PREFIX + recordId };
}
