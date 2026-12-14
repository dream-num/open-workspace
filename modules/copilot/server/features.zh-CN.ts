// AI feature names and descriptions in Simplified Chinese.
import type { FeatureTranslation } from "@open-workspace/server-core/models";

export default {
  "copilot.agentWork": {
    off: "组织尚未启用自主任务。管理员可在“AI 模型与策略”的“功能”中启用。",
    noModel: "组织尚未为自主任务选择模型。管理员可在“AI 模型与策略”的“功能”中选择模型。",
    name: "工作区智能体自主运行",
    description: "智能体在工作时间按计划执行任务，也会在与用户相关的事项发生时处理变更和工具返回的内容。",
  },
  "copilot.answersAloud": {
    name: "朗读 Copilot 的回答",
    description: "在用户要求时使用语音模型朗读 Copilot 的回答，会发送回答的文字。",
  },
  "copilot.assistant": {
    off: "组织尚未启用智能助手。管理员可前往“管理控制台 › 应用 › AI 与知识 › AI 模型与策略 › 功能”启用。",
    noModel: "组织尚未为智能助手选择模型。管理员可在“AI 模型与策略”的“功能”中选择模型。",
    name: "Copilot",
    description: "侧边栏中的助手：回答用户并代其操作，会发送用户的请求以及工作区工具为其返回的内容。",
  },
  "copilot.callHosting": {
    name: "智能体主持会议",
    description: "在实时通话中运行受委任的工作区智能体，使其轮流发言、基于所有参会者均可阅读的资料回答问题并通过通话语音发声。",
  },
  "copilot.dictation": {
    name: "Copilot 语音输入",
    description: "使用语音模型把用户说的话转成 Copilot 的提示；用户说话时音频会发送给模型。",
  },
  "copilot.images": {
    name: "Copilot 图像生成",
    description: "使用组织的标准图像模型在 Copilot 中生成和编辑图像，会发送图像描述与风格要求。",
  },
} satisfies Record<string, FeatureTranslation>;
