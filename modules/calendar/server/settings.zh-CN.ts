// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "calendar.defaultReminderMinutes": {
    label: "默认日程提醒",
    description: "日程开始前默认提醒的分钟数，包括聊天室智能体在讨论串中的提醒（Google 日历默认为 10 分钟）。",
  },
  "calendar.defaultConferencing": {
    label: "默认视频会议",
    description: "为包含受邀人的新日程自动添加 Open Meet 视频会议。",
  },
  "calendar.workingLocationEnabled": {
    label: "工作地点",
    description: "允许成员在日历中设置并共享每日及每周重复的工作地点。",
  },
  "calendar.timeInsightsEnabled": {
    label: "时间洞察",
    description: "允许成员查看个人会议时长分布、专注时间、最忙日期及主要协作者统计。",
  },
  "calendar.eventsFromMail": {
    label: "从邮件自动添加日程",
    description: "允许从可读邮件中自动提取航班、酒店、预订及日程邀请并添加到日历。",
  },
} satisfies Record<string, SettingTranslation>;
