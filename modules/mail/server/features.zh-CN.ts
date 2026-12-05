// AI feature names and descriptions in Simplified Chinese.
import type { FeatureTranslation } from "@open-workspace/server-core/models";

export default {
  "mail.writing": {
    name: "邮件帮我写",
    description: "根据输入的说明或草稿正文生成、润色、精简、扩写或校对邮件文本，发送前均需审阅。所选模型仅接收撰稿人提交的说明或正文。",
  },
  "mail.assistant": {
    name: "邮件 AI 助手",
    description: "总结邮件会话与待办事项、生成上下文回复建议、基于可读邮件回答问题，并结合日历空闲时间建议会议时段。所选模型会接收可读邮件内容、可选的 CRM 上下文及你提交的指令。",
  },
} satisfies Record<string, FeatureTranslation>;
