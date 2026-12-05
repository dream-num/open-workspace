// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "region.id": {
    label: "本部署所在区域",
    description: "本部署所在区域的 ID，由其运营方注册。单机部署为 local-primary。",
  },
  "region.oldCopiesDays": {
    label: "迁移后旧副本的保留天数",
    description: "组织迁出后，留在原区域的副本在被移除前保留多久。",
  },
  "region.processRegions": {
    label: "可处理数据的区域",
    description: "除组织自身所在区域外，其数据还可在哪些区域进行计算，包括模型、语音、录制和导出。未设置时不作限制。",
  },
  "region.sendDestinations": {
    label: "数据可发送到的位置",
    description: "组织的数据可以发送到的外部目的地：以区域 ID 表示的区域，以及 api.example.com 或 *.example.com 这样的主机。未设置时不作限制。",
  },
  "region.storeRegions": {
    label: "可存储数据的区域",
    description: "除组织自身所在区域外，其数据还可存放的区域，包括备份、索引、日志和副本。未设置时不作限制。若不允许任何其他区域，请只填写组织自身所在区域。",
  },
} satisfies Record<string, SettingTranslation>;
