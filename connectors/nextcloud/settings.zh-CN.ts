// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "nextcloud.address": {
    label: "Nextcloud 地址",
    description: "贵组织的 Nextcloud 的访问地址，例如 https://cloud.example.com。成员在那里连接各自的账号，并将其中的文件以只读方式挂载到云端硬盘。位于专用网络的 Nextcloud 还需要设置 WORKSPACE_WEBHOOKS_PRIVATE_ADDRESSES。",
  },
} satisfies Record<string, SettingTranslation>;
