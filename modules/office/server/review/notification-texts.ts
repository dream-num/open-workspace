import type { LocaleTag } from "@open-workspace/core/localization";

/*
 * Notification texts emitted by Office worktree staleness sweeps (BP60; Part N.7).
 * Registered with the notifications module catalog so each recipient receives messages in their own language.
 */
export const officeReviewNotificationTexts: Record<LocaleTag, Record<string, string>> = {
  "en-US": {
    "office.review.staleReminderTitle": "Unmerged agent draft waiting for review",
    "office.review.staleReminderBody": "An agent worktree has been waiting for over {days} days. It was re-checked against the latest document.",
    "office.review.staleDiscardedTitle": "Stale agent draft discarded",
    "office.review.staleDiscardedBody": "An unmerged agent worktree was discarded after {days} days without confirmation.",
  },
  "zh-CN": {
    "office.review.staleReminderTitle": "有未合并的智能体草稿等待审核",
    "office.review.staleReminderBody": "某项智能体工作树草稿已等待超过 {days} 天，系统已将其与最新主文档重新同步检查。",
    "office.review.staleDiscardedTitle": "陈旧的智能体草稿已自动丢弃",
    "office.review.staleDiscardedBody": "某项未确认的智能体工作树草稿已超过 {days} 天并被自动丢弃，审计与留存记录已保留。",
  },
};
