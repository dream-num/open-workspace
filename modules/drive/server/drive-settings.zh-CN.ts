// Drive-namespace setting labels and descriptions in Simplified Chinese (BP55 Step 1).
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "drive.approvals.requestAllowed": {
    label: "允许发起文件审批",
    description: "允许组织、部门或群组成员对云端硬盘文件发起审批。关闭后，已有审批记录仍可查看。",
  },
  "drive.approvals.allowExternalApprovers": {
    label: "允许外部审批人",
    description: "允许组织外部人员（来宾或外部邮箱地址）担任云端硬盘文件审批人。默认关闭。",
  },
} satisfies Record<string, SettingTranslation>;
