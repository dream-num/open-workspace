// AI feature names and descriptions in Simplified Chinese.
import type { FeatureTranslation } from "@open-workspace/server-core/models";

export default {
  "automation.aiSteps": {
    name: "流程中的 AI 步骤",
    description: "在流程运行时执行其 AI 步骤并撰写文档，会发送步骤的说明和流程收集的内容。",
  },
  "automation.flowDrafts": {
    off: "组织尚未启用文字生成流程。管理员可在“AI 模型与策略”的“功能”中启用。",
    name: "用文字描述流程",
    description: "按需起草流程或推荐下一步，会发送用户目标、相关触发器和步骤标识以及能力说明。",
  },
  "automation.flowResearch": {
    name: "流程中的调研",
    description: "在流程运行时就某个步骤的问题撰写报告，会发送流程所有者可以阅读的工作区段落。",
  },
} satisfies Record<string, FeatureTranslation>;
