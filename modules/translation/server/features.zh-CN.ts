// AI feature names and descriptions in Simplified Chinese.
import type { FeatureTranslation } from "@open-workspace/server-core/models";

export default {
  "translation.chat": {
    name: "Chat 中的翻译",
    description: "为阅读者翻译 Chat 消息，会发送这些消息的文字。",
  },
  "translation.documents": {
    name: "文档翻译",
    description: "把用户要求翻译的文档、表格或演示文稿翻译成新文件，会发送其中的文字。",
  },
} satisfies Record<string, FeatureTranslation>;
