import type { LocaleTag } from "@open-workspace/core/localization";

/*
 * What a mention's task tells its author through the notifications module (CHAT-103): its answer was kept in the
 * task's page, because someone in the conversation may not read it there. The thread's state message says why.
 */
export const notificationTexts: Record<LocaleTag, Record<string, string>> = {
  "en-US": {
    "automation.notify.review": "Your personal flow is waiting for your review",
    "automation.notify.answerKept": "{app} answered you privately",
    "automation.notify.answerKeptBody": "Someone in the conversation may not see this answer, so it is in the task's page.",
  },
  "zh-CN": {
    "automation.notify.review": "你的个人流程正在等待你审核",
    "automation.notify.answerKept": "{app}已私下回复你",
    "automation.notify.answerKeptBody": "对话中有人可能无法查看此回复，因此它保存在任务页面中。",
  },
};
