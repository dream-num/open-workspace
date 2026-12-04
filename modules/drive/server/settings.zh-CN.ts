// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "files.allowSharedDriveCreation": {
    label: "允许创建共享云端硬盘",
    description: "允许组织成员创建共享云端硬盘。现有共享云端硬盘保留其成员和设置。",
  },
  "files.maxUploadMegabytes": {
    label: "最大上传文件",
    description: "用户可上传的最大文件，以 MB 为单位。组织可以设得比部署更低，但不能更高。",
  },
} satisfies Record<string, SettingTranslation>;
