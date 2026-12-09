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
    "automation.connector.poisoningDetected": "MCP tool flagged for prompt-injection risk ({connector})",
    "automation.connector.poisoningDetectedBody": "Tool(s) {tools} on {connector} were held pending review because prompt-injection patterns were detected ({rules}).",
    "automation.connector.poisoningAcknowledged": "Flagged MCP tool approved with risk acknowledgment ({connector})",
    "automation.connector.poisoningAcknowledgedBody": "An administrator acknowledged prompt-injection findings ({rules}) and allowed {tools} on {connector}.",
    "automation.breaker.openedTitle": "Outside connection circuit breaker opened ({connection})",
    "automation.breaker.openedBody": "{connection} tripped its circuit breaker after {failures} consecutive failures. Affected flow runs are held until recovery. Outside contact (manual only): {contact}.",
  },
  "zh-CN": {
    "automation.review.announcement": "是否以{service}的名义在{space}（{id}）向当前的 {count, number} 位成员发布以下公告？",
    "automation.notify.announcement": "有一条组织公告正在等待你审核",
    "automation.notify.review": "你的个人流程正在等待你审核",
    "automation.notify.answerKept": "{app}已私下回复你",
    "automation.notify.answerKeptBody": "对话中有人可能无法查看此回复，因此它保存在任务页面中。",
    "automation.datasync.schemadrift": "流程因数据源结构漂移已暂停",
    "automation.datasync.schemadriftBody": "流程“{flow}”因数据源列结构变化已暂停：{reason}",
    "automation.connector.poisoningDetected": "检测到 MCP 工具存在提示词注入风险（{connector}）",
    "automation.connector.poisoningDetectedBody": "{connector} 上的工具 {tools} 因命中提示词注入规则（{rules}）已被暂扣，等待管理员复核。",
    "automation.connector.poisoningAcknowledged": "已确认风险并允许受标记的 MCP 工具（{connector}）",
    "automation.connector.poisoningAcknowledgedBody": "管理员已确认提示词注入风险（{rules}）并允许 {connector} 上的工具 {tools}。",
    "automation.breaker.openedTitle": "外部连接熔断器已打开（{connection}）",
    "automation.breaker.openedBody": "连接 {connection} 在连续失败 {failures} 次后触发熔断，受影响的流程运行已安全暂挂等待恢复。外部联系人（仅限人工联系）：{contact}。",
  },
};
