// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "recording.allowed": {
    label: "允许录制",
    description: "允许已获授权的主持人录制通话。即使部署允许录制，组织仍可关闭此功能。",
  },
  "recording.autoStart": {
    label: "自动录制会议",
    description: "允许录制时，主持人或联席主持人建立媒体连接后自动录制麦克风、摄像头和共享屏幕。停止录制后，只有主持人手动操作才能再次开始。",
  },
  "recording.recorderRegion": {
    label: "录制服务所在区域",
    description: "录制服务运行所在的区域，使用“管理 › 账号 › 数据区域”中的名称。留空时，限制数据处理或存储位置的组织无法录制。",
  },
  "recording.retentionDays": {
    label: "录制内容保留天数",
    description: "录制内容最多可保留的天数。组织可以缩短部署设置的期限。留空表示此处不设期限。",
  },
} satisfies Record<string, SettingTranslation>;
