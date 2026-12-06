import type { LocaleTag } from "@open-workspace/core/localization";

/*
 * What a mention's task tells its author through the notifications module (CHAT-103): its answer was kept in the
 * task's page, because someone in the conversation may not read it there. The thread's state message says why.
 */
export const notificationTexts: Record<LocaleTag, Record<string, string>> = {
  "en-US": {
    "automation.review.announcement": "Post as {service} in {space} ({id}) to {count, plural, one {# current member} other {# current members}}?",
    "automation.notify.announcement": "Your organization’s announcement is waiting for your review",
    "automation.notify.review": "Your personal flow is waiting for your review",
    "automation.notify.answerKept": "{app} answered you privately",
    "automation.notify.answerKeptBody": "Someone in the conversation may not see this answer, so it is in the task's page.",
    "automation.datasync.schemadrift": "Flow paused due to schema drift",
    "automation.datasync.schemadriftBody": "{flow} was paused because the source schema changed: {reason}",
  },
  "zh-CN": {
    "automation.review.announcement": "是否以{service}的名义在{space}（{id}）向当前的 {count, number} 位成员发布以下公告？",
    "automation.notify.announcement": "有一条组织公告正在等待你审核",
    "automation.notify.review": "你的个人流程正在等待你审核",
    "automation.notify.answerKept": "{app}已私下回复你",
    "automation.notify.answerKeptBody": "对话中有人可能无法查看此回复，因此它保存在任务页面中。",
    "automation.datasync.schemadrift": "流程因数据源结构漂移已暂停",
    "automation.datasync.schemadriftBody": "流程“{flow}”因数据源列结构变化已暂停：{reason}",
  },
};
