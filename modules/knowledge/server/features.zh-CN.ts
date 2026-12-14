// AI feature names and descriptions in Simplified Chinese.
import type { FeatureTranslation } from "@open-workspace/server-core/models";

export default {
  "knowledge.meetingFacts": {
    name: "会议和共享聊天中的事实",
    description: "从组织在知识设置中单独启用的来源提取带引用的事实。",
  },
  "knowledge.answers": {
    name: "来自工作区的回答",
    description: "根据用户可以阅读的段落回答其问题，会发送问题和这些段落。",
  },
  "knowledge.index": {
    name: "按含义搜索",
    description: "在文件和消息变化时使用嵌入模型为其段落建立索引，使搜索能按含义找到它们。",
  },
  "knowledge.evidenceExtraction": {
    name: "仅向前的决策依据提取",
    description: "仅对启用后新建或修改的内容提取推断决策依据建议，绝不回溯历史内容。",
  },
} satisfies Record<string, FeatureTranslation>;
