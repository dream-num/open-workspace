// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "translation.automatic": {
    label: "Chat 中的自动翻译",
    description: "将以其他语言撰写的 Chat 消息翻译成每位读者的语言显示，原文一键可见。部署的值是各组织的默认值，组织的值是其成员的默认值；除非上一级已锁定，否则每个人都可以为自己开启或关闭。仅在有翻译服务提供 Chat 翻译时提供。",
  },
  "translation.automaticLock": {
    label: "自动翻译的锁定",
    description: "部署将 Chat 中的自动翻译固定为其自身值、适用于所有组织和个人的原因。留空：由组织和个人自行选择。",
  },
} satisfies Record<string, SettingTranslation>;
