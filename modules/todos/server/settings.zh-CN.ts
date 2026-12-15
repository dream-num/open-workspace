import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "todos.personalTaskRules": {
    label: "我的任务自动化规则",
    description: "选择是否在工作时间内安排有期限的任务，或确认自己组织的会议中已定日期的行动项。",
  },
  "todos.allowPersonalTaskRules": {
    label: "允许使用的个人任务规则",
    description: "选择员工可以为自己的任务启用哪些时间安排或会议确认规则。",
  },
  "todos.reminderMinutes": {
    label: "任务到期提醒",
    description: "在任务到期前多少分钟提醒负责人。默认为 30 分钟，设为 0 表示到期时提醒。",
  },
} satisfies Record<string, SettingTranslation>;
