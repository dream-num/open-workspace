// AI feature names and descriptions in Simplified Chinese.
import type { FeatureTranslation } from "@open-workspace/server-core/models";

export default {
  "chat.catchUp": {
    name: "Chat 未读摘要",
    description: "在智能体负责摘要的聊天室中，应读者要求仅为其总结未读消息，会把这些消息发送给对话模型。",
  },
  "chat.dictation": {
    name: "Chat 语音输入",
    description: "使用语音模型把用户说的话转成其消息的文字；用户说话时音频会发送给模型。",
  },
  "chat.spaceAsync": {
    name: "空间智能体问卷与站会",
    description: "空间的智能体总结匿名问卷回复与每日站会更新；关闭时投票与问卷仍可无 AI 运行；用量计入委任者的智能体。",
  },
  "chat.spaceSummaries": {
    name: "空间智能体摘要",
    description: "空间的智能体自行撰写每日或每周摘要以及已解决话题的结论，会把空间的消息发送给对话模型；用量计入委任者的智能体。",
  },
  "chat.spaceTodos": {
    name: "空间智能体待办",
    description: "空间的智能体在消息中识别承诺，并向承诺者提议待确认的待办事项；用量计入委任者的智能体。",
  },
  "chat.voiceTranscripts": {
    name: "语音消息转写",
    description: "每条语音消息发送后，使用语音模型将其转写成文字，供读者阅读和搜索。",
  },
} satisfies Record<string, FeatureTranslation>;
