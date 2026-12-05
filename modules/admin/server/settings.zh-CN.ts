// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "admin.dataExportRetentionDays": {
    label: "数据导出归档保留天数",
    description: "已完成的组织数据导出归档在过期前可供下载的天数（默认为 30 天，与 Google Workspace 数据导出一致）。",
  },
  "admin.memberTakeoutAllowed": {
    label: "允许成员自助导出个人数据（Takeout）",
    description: "开启后，组织成员可以发起并下载仅包含本人数据的个人 Takeout 导出，所有操作均记录在管理员审计日志中。",
  },
} satisfies Record<string, SettingTranslation>;
