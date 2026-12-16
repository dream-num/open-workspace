// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "localization.allowedUiLocales": {
    label: "可选界面语言",
    description: "成员可以选择的语言标签列表。",
  },
  "localization.catalogMode": {
    label: "语言包来源",
    description: "使用随工作区一起发布的语言包。",
    options: { "bundled": "内置语言包", "managed": "受管理的语言包" },
  },
  "localization.fallbackUiLocale": {
    label: "后备语言",
    description: "请求的界面语言不可用时使用的后备语言。",
  },
  "localization.followDevice": {
    label: "跟随此设备",
    description: "组织允许时，使用设备时区显示个人内容。",
  },
  "localization.formatLocale": {
    label: "格式地区",
    description: "数字、日期和其他值的格式约定。",
  },
  "localization.timeZone": {
    label: "时区",
    description: "用于显示时间和新建内容的默认 IANA 时区。",
  },
  "localization.uiLocale": {
    label: "界面语言",
    description: "菜单和消息使用的语言。",
  },
} satisfies Record<string, SettingTranslation>;
