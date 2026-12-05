// AI feature names and descriptions in Simplified Chinese.
import type { FeatureTranslation } from "@open-workspace/server-core/models";

export default {
  "office.generation": {
    name: "生成演示文稿",
    description: "在幻灯片中根据说明制作演示文稿或单张幻灯片，并在文档中起草、校对或精简文档，变更前先供审阅。会发送用户的说明、当前文档或演示文稿上下文、示例文档及其指定的来源文档。",
  },
  "office.sheetAi": {
    name: "表格中的 AI",
    description: "在电子表格中计算单元格和区域的 =AI() 公式、根据说明生成与修订表格及公式，以及创建可编辑的电子表格画布。会发送用户的提示、引用的单元格区域以及指定的来源文档。",
  },
  "office.illustrations": {
    name: "幻灯片插图与文档配图",
    description: "在幻灯片中生成插图、在文档中生成配图，插入前先供预览。会发送用户的画面描述以及当前幻灯片或文档的可选上下文。",
  },
  "office.imageIsolation": {
    name: "图像主体抠图",
    description: "移除图片背景并提取主体为透明背景 PNG，便于在文档与幻灯片中预览和插入。会将所选图片和可选主体提示发送给所选图像模型。",
  },
  "office.spoken": {
    name: "文档朗读与幻灯片旁白",
    description: "按章节朗读文档并将音频文件保存在云端硬盘旁边，以及为演示文稿的每张幻灯片生成旁白文稿和音频。会将文档章节或幻灯片旁白发送给所选语音模型。",
  },
} satisfies Record<string, FeatureTranslation>;
