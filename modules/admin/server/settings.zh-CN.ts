// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "admin.dataExportRetentionDays": {
    label: "数据导出归档保留天数",
    description: "已完成的组织数据导出归档在过期前可供下载的天数（默认为 30 天，与 Google Workspace 数据导出一致）。",
  },
} satisfies Record<string, SettingTranslation>;
