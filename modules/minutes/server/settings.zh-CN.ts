// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "minutes.automatic": {
    label: "自动生成会议纪要",
    description: "组织者的自动转录完成后，生成带引用的纪要。安装了 Office 时，将纪要保存为私密智能文档。需要启用自动转录并配置纪要模型。",
  },
} satisfies Record<string, SettingTranslation>;
