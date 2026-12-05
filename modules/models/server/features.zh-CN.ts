// AI feature names and descriptions in Simplified Chinese.
import type { FeatureTranslation } from "@open-workspace/server-core/models";

export default {
  "models.tidying": {
    name: "整理说出的话",
    description: "在发送前去除用户在输入框中说的话里的语气词和口误，会发送说出的词语。",
  },
  "modelsfixture.dictation": {
    name: "测试语音输入",
    description: "把用户说的话转成文字。由模型模块的测试夹具声明。",
  },
  "modelsfixture.indexing": {
    name: "测试索引",
    description: "在后台把文本转成向量。由模型模块的测试夹具声明。",
  },
  "modelsfixture.summaries": {
    name: "测试摘要",
    description: "总结用户提供的文本。由模型模块的测试夹具声明。",
  },
} satisfies Record<string, FeatureTranslation>;
