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
  "files.allowFileCreation": {
    label: "允许创建和上传文件",
    description: "允许组织或群组成员新建文档、表格、演示文稿、文件夹和上传文件。关闭后，已有文件仍可访问。",
  },
  "files.allowedCreationKinds": {
    label: "允许新建的文件类型",
    description: "允许成员新建或上传的文件类型列表：doc、smartdoc、sheet、slide、base、board、pdf、folder、upload。群组只能收紧组织的范围。",
  },
} satisfies Record<string, SettingTranslation>;
