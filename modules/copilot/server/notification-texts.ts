import type { LocaleTag } from "@open-workspace/core/localization";

/*
 * What the agent's work tells its person through the notifications module (WA2; WSA-012, WSA-017): a proposal waiting
 * for them, and a failure, once per cause. The notifications module renders each in the reader's language.
 */
export const notificationTexts: Record<LocaleTag, Record<string, string>> = {
  "en-US": {
    "copilot.notify.proposal": "{agent} proposes: {title}",
    "copilot.notify.failure.noAccess": "{agent} can no longer read {subject}; ask for access",
    "copilot.notify.failure.unreadable": "{agent} could not read {subject}",
    "copilot.notify.failure.modelUnavailable": "{agent} cannot reach the organization's AI model; it will try again",
    "copilot.notify.failure.notConfigured": "{agent} cannot work on its own: the organization has no AI model for it",
    "copilot.notify.failure.budget": "{agent} used today's budget and acts on its own again tomorrow",
    "copilot.notify.failure.moduleOff": "{agent} cannot use an app that is turned off",
    "copilot.notify.failure.other": "{agent} could not finish its work",
  },
  "zh-CN": {
    "copilot.notify.proposal": "{agent}提议：{title}",
    "copilot.notify.failure.noAccess": "{agent}无法再读取{subject}，请申请访问权限",
    "copilot.notify.failure.unreadable": "{agent}无法读取{subject}",
    "copilot.notify.failure.modelUnavailable": "{agent}无法连接组织的 AI 模型，稍后会重试",
    "copilot.notify.failure.notConfigured": "{agent}无法自主工作：组织尚未为其配置 AI 模型",
    "copilot.notify.failure.budget": "{agent}已用完今天的预算，明天再自主工作",
    "copilot.notify.failure.moduleOff": "{agent}无法使用已关闭的应用",
    "copilot.notify.failure.other": "{agent}未能完成工作",
  },
};
