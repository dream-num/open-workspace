// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "calendar.defaultReminderMinutes": {
    label: "默认日程提醒",
    description: "日程开始前默认提醒的分钟数，包括聊天室智能体在讨论串中的提醒（Google 日历默认为 10 分钟）。",
  },
} satisfies Record<string, SettingTranslation>;
