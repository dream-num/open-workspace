// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "meet.actionFollowUpDays": {
    label: "会议待办事项跟进期限（天）",
    description: "会议待办事项到期后（无截止日期时为会议结束后）主持智能体继续跟进的天数，超过后自动停止。默认为 30 天。",
  },
  "meet.actionReminderLeadHours": {
    label: "会议待办事项到期前提醒提前量（小时）",
    description: "会议待办事项到期前多少小时，主持智能体向负责人发送私密提醒。默认为 24 小时。",
  },
  "meet.agendaClosingMinutes": {
    label: "会议结束前进入收尾的分钟数",
    description: "在预定会议结束前多少分钟，主持智能体转入会议收尾与总结（默认 5 分钟）。",
  },
  "meet.agendaOffTopicSeconds": {
    label: "偏题后建议暂存的时长（秒）",
    description: "讨论偏离当前议程项达到该秒数后，主持智能体建议将其暂存（默认 120 秒）。",
  },
  "meet.agendaWarningPercent": {
    label: "议程项超时提醒比例（%）",
    description: "议程项用时达到预设时长的该百分比时，主持智能体发出时间提醒（默认 80%）。",
  },
  "meet.agentAttending": {
    label: "允许受邀成员派智能体代参会",
    description: "受邀的组织成员是否可以回复“派我的智能体参加”来让自己的智能体代为参会。关闭后，即使会议主持人允许，成员也无法派智能体代参会。",
  },
  "meet.agentHearing": {
    label: "允许智能体收听会议",
    description: "会议主持人是否可以为已指派的智能体开启全场收听。关闭后，任何智能体都无法收听通话。",
  },
  "meet.agentHearingWithGuests": {
    label: "有访客时允许智能体收听会议",
    description: "有访客在场时，已指派的智能体是否可以收听会议。默认允许；关闭后，有访客在场时将拒绝开启收听，访客加入时会自动关闭收听。",
  },
  "meet.agentHosting": {
    label: "由智能体主持会议",
    description: "会议主持人是否可以指派自己的工作区智能体来主持会议。关闭后，任何人都无法指派，指派入口会显示为不可用并说明原因。",
  },
  "meet.agentHostingMinutes": {
    label: "主持指派的最长时长",
    description: "智能体主持一次通话的指派最长持续多少分钟。指派会随通话结束而结束；1440 分钟（一天）是 Google Meet 最长的会议时长。",
  },
  "meet.defaultAccess": {
    label: "会议访问权限",
    description: "选择哪些人可以直接加入新会议。默认的受信任模式允许组织成员和受邀者直接加入，其他人需要请求加入。",
    options: { "open": "开放", "restricted": "受限", "trusted": "受信任" },
  },
  "meet.guests": {
    label: "会议中的访客",
    description: "允许组织访客请求加入会议。关闭后，访客无法加入任何会议。",
  },
  "meet.mediaApiAccess": {
    label: "允许程序化访问会议媒体",
    description: "允许授权程序通过 HTTP、MCP 和命令行读取会议媒体概览、录制内容与转写记录（仍严格遵守每项内容的权限并记录审计日志）。",
  },
  "meet.present.followerRights": {
    label: "演示中的跟随者权限",
    description: "跟随演示文件的参会者是按自身云端硬盘权限操作（默认：自身权限），还是在所有演示中统一限制为仅查看（仅查看）。",
    options: { "own": "自身权限", "view_only": "仅查看" },
  },
  "meet.presentationThrottleMs": {
    label: "演示视图节流间隔（毫秒）",
    description: "演示者向跟随者发送同类视图操作的最小间隔（毫秒），默认 200 毫秒。",
  },
} satisfies Record<string, SettingTranslation>;
