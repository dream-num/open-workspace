import type { LocaleTag } from "@open-workspace/core/localization";

/*
 * What the agent's work tells its person through the notifications module (WA2; WSA-017): a failure, once per cause.
 * A proposal waiting for them is a request, which the request service tells them of (AP3). The notifications module renders each in the reader's language.
 */
export const notificationTexts: Record<LocaleTag, Record<string, string>> = {
  "en-US": {
    "copilot.notify.attendeeHighlights": "Meeting highlights from your organizer",
    "copilot.notify.approvedHighlightsContents": "{text}",
    "copilot.notify.attendeeNotes": "Private notes from your attending agent",
    "copilot.notify.attendeeNotesBody": "{text}",
    "copilot.notify.conversation.proposal": "Your agent has a proposal for your approval.",
    "copilot.notify.conversation.callback": "It is time for the callback you scheduled.",
    "copilot.notify.conversation.work": "Your agent has finished work for you.",
    "copilot.notify.conversation.due": "A task is due tomorrow.",
    "copilot.notify.conversation.highlight": "Messages for your attention",
    "copilot.notify.conversation.meetingRecap": "Your agent prepared a recap of a meeting you missed.",
    "copilot.notify.meetingRecapLink": "Minutes are ready for a meeting you missed",
    "copilot.notify.failure.noAccess": "{agent} can no longer read {subject}; ask for access",
    "copilot.notify.failure.unreadable": "{agent} could not read {subject}",
    "copilot.notify.failure.modelUnavailable": "{agent} cannot reach the organization's AI model; it will try again",
    "copilot.notify.failure.notConfigured": "{agent} cannot work on its own: the organization has no AI model for it",
    "copilot.notify.failure.budget": "{agent} used today's budget and acts on its own again tomorrow",
    "copilot.notify.failure.monthlyBudget": "A monthly AI budget paused a task. {agent} will retry it on schedule.",
    "copilot.notify.failure.moduleOff": "{agent} cannot use an app that is turned off",
    "copilot.notify.failure.other": "{agent} could not finish its work",
  },
  "zh-CN": {
    "copilot.notify.attendeeHighlights": "组织者分享了本场会议重点",
    "copilot.notify.approvedHighlightsContents": "{text}",
    "copilot.notify.attendeeNotes": "你的代参会智能体发来了私密笔记",
    "copilot.notify.attendeeNotesBody": "{text}",
    "copilot.notify.conversation.proposal": "你的智能体有一项提议，等待你审批。",
    "copilot.notify.conversation.callback": "你预约的智能体通话时间到了。",
    "copilot.notify.conversation.work": "你的智能体完成了一项工作。",
    "copilot.notify.conversation.due": "你有一项待办明天到期。",
    "copilot.notify.conversation.highlight": "与你有关的聊天消息",
    "copilot.notify.conversation.meetingRecap": "你的智能体为你整理了缺席会议的要点回顾。",
    "copilot.notify.meetingRecapLink": "你缺席的会议纪要已准备好",
    "copilot.notify.failure.noAccess": "{agent}无法再读取{subject}，请申请访问权限",
    "copilot.notify.failure.unreadable": "{agent}无法读取{subject}",
    "copilot.notify.failure.modelUnavailable": "{agent}无法连接组织的 AI 模型，稍后会重试",
    "copilot.notify.failure.notConfigured": "{agent}无法自主工作：组织尚未为其配置 AI 模型",
    "copilot.notify.failure.budget": "{agent}已用完今天的预算，明天再自主工作",
    "copilot.notify.failure.monthlyBudget": "{agent}的自主工作受到本月 AI 预算限制，将在下次计划检查时重试。",
    "copilot.notify.failure.moduleOff": "{agent}无法使用已关闭的应用",
    "copilot.notify.failure.other": "{agent}未能完成工作",
  },
};
