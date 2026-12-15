// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "files.publicLinks": {
    label: "允许文件公开链接",
    description: "允许文件管理者公开只读文本，访问者无需登录。关闭后，已有链接也无法访问。",
  },
  "files.publicLinkPassword": {
    label: "公开链接必须设置密码",
    description: "开启后，未设置密码的公开链接将无法访问，包括已有链接。",
  },
  "files.publicLinkDays": {
    label: "公开链接最长有效天数",
    description: "有效期超过此上限的链接立即停止访问。",
  },
  "files.allowSharedDriveCreation": {
    label: "允许创建共享云端硬盘",
    description: "允许组织、部门或群组成员创建共享云端硬盘。现有共享云端硬盘保留其成员和设置。",
  },
  "files.allowPersonalMoveToSharedDrive": {
    label: "允许将个人文件移入共享云端硬盘",
    description: "允许成员将“我的云端硬盘”中的文件和文件夹移入共享云端硬盘（所有权随之转移至共享云端硬盘）。关闭时仅允许复制，除非部门或群组例外允许。",
  },
  "files.sharedDriveMaxItems": {
    label: "单个共享云端硬盘最大项目数",
    description: "单个共享云端硬盘中可存放的文件与文件夹总数上限（默认 400,000）。",
  },
  "files.sharedDriveMaxDepth": {
    label: "共享云端硬盘最大文件夹嵌套层级",
    description: "共享云端硬盘内文件夹最多可嵌套的层级数（默认 20）。",
  },
  "files.sharedDriveMaxMembers": {
    label: "单个共享云端硬盘最大成员数",
    description: "单个共享云端硬盘中可添加的活跃成员数量上限（默认 600）。",
  },
  "files.maxUploadMegabytes": {
    label: "最大上传文件",
    description: "用户可上传的最大文件，以 MB 为单位。组织可以设得比部署更低，但不能更高。",
  },
  "files.maxPartMegabytes": {
    label: "文件的最大附属部分",
    description: "文件在内容之外可拥有的单张图片或其他附属部分的最大大小，以 MB 为单位。默认 50，即 Google 表格可插入的最大图片。组织可以设得比部署更低，但不能更高。",
  },
  "files.maxPartsPerFile": {
    label: "单个文件的附属部分数量上限",
    description: "单个文件在内容之外最多可拥有多少张图片或其他附属部分。默认 15,000，即一个 Google 协作平台网站最多可包含的图片数。组织可以设得比部署更低，但不能更高。",
  },
  "files.newPartHours": {
    label: "新图片不会被释放空间移除的小时数",
    description: "有人释放文件空间时，在此小时数内加入文件、且内容从未显示过的图片或其他附属部分会保留：它可能仍在写入文档的途中，例如来自一个断开连接的浏览器。内容曾显示、现已不再显示的图片可以立即释放。默认 24。",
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
