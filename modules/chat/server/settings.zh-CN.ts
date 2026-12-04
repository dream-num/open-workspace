// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "chat.agents.inactiveDays": {
    label: "判定聊天室成员长期未活跃的天数",
    description: "成员超过此天数既未阅读也未发言时，聊天室智能体会向管理员提议审核：默认 90 天。智能体不会自行移除成员。",
  },
  "chat.agents.welcomeBatchSeconds": {
    label: "聊天室智能体合并欢迎新成员的时间窗口（秒）",
    description: "在此秒数内加入同一聊天室的新成员会合并在一条包含聊天室规则的欢迎消息中：默认 600 秒（10 分钟）。",
  },
} satisfies Record<string, SettingTranslation>;
