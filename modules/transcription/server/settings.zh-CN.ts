import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "transcription.fileInDrive": {
    label: "将会议转写自动归档到云端硬盘",
    description: "组织者的自动会议转写完成后，自动将其保存为组织者“Meet Recordings”文件夹中的云端硬盘文档。",
  },
} satisfies Record<string, SettingTranslation>;
