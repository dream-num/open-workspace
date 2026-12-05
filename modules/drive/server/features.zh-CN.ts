// AI feature names and descriptions in Simplified Chinese.
import type { FeatureTranslation } from "@open-workspace/server-core/models";

export default {
  "drive.ai": {
    name: "云端硬盘 AI 助手",
    description: "基于 PDF 内容进行带页码引用的问答与摘要，并预览和确认 AI 文件整理方案。",
  },
  "drive.spokenPdf": {
    name: "PDF 语音摘要",
    description: "将云端硬盘中的 PDF 文件总结并合成为可播放的语音摘要。",
  },
} satisfies Record<string, FeatureTranslation>;
