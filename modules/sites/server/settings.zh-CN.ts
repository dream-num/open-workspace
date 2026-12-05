// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "sites.draftFiles": {
    label: "草稿文件数上限",
    description: "单个网站草稿最多可包含的文件数量。",
  },
  "sites.draftMegabytes": {
    label: "草稿容量上限",
    description: "单个网站草稿的总容量上限，单位为 MB。",
  },
  "sites.home.landing": {
    label: "登录后从公司主页开始",
    description: "公司主页受众中的人员登录后是否先打开公司主页。关闭后，他们从原来的起始页开始，公司主页仍保留在应用启动器和其地址中。",
  },
  "sites.home.logoKilobytes": {
    label: "公司主页徽标大小上限",
    description: "公司主页徽标图片的大小上限，单位为 KB。徽标会随页眉发送给每位打开公司主页的人。默认 256 KB。",
  },
  "sites.origin": {
    label: "网站内容来源",
    description: "为预览与已发布网页单独配置主机名，并指向此服务器。",
  },
  "sites.programsPublish": {
    label: "允许程序发布网站",
    description: "允许 MCP 和命令行程序代表有发布权限的用户发布及恢复网站版本。",
  },
  "sites.publicPublishing": {
    label: "允许公开发布网站（匿名访问）",
    description: "允许网站管理者将已发布网站设为公开，任何持有链接的外部访客无需登录即可查看静态内容（不含私有表格绑定数据）。",
  },
} satisfies Record<string, SettingTranslation>;
