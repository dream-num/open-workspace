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
  "recording.quality": {
    label: "共享屏幕录制清晰度",
    description: "视频与共享屏幕的默认录制清晰度：标准 720p、高清 1080p 或高细节共享屏幕（适合幻灯片与文字）。",
    options: { standard: "标准（720p）", high: "高清（1080p）", screen_hd: "高细节共享屏幕（1080p）" },
  },
  "recording.recorderRegion": {
    label: "录制服务所在区域",
    description: "录制服务运行所在的区域，使用“管理 › 账号 › 数据区域”中的名称。留空时，限制数据处理或存储位置的组织无法录制。",
  },
  "recording.retentionDays": {
    label: "录制内容保留天数",
    description: "录制内容最多可保留的天数。组织可以缩短部署设置的期限。留空表示此处不设期限。",
  },
  "recording.recorderUrl": {
    label: "录制服务地址",
    description: "录制服务的内部 HTTP 或 HTTPS 地址。留空时无法录制，通话不受影响。",
  },
  "recording.recorderSecret": {
    label: "录制服务密钥",
    description: "工作区与录制服务之间验证请求的共享密钥，至少需要 32 字节。",
  },
  "recording.recorderTimeoutSeconds": {
    label: "录制服务超时（秒）",
    description: "工作区等待录制服务响应单次请求的最长时间。",
  },
  "recording.exitAddresses": {
    label: "允许接收录制媒体流的地址",
    description: "填写录制服务可以要求媒体服务向其发送媒体流的 IP 地址或 IPv4 网段，例如 10.0.4.0/24。跨主机传输使用 SRTP。",
  },
  "recording.transcription": {
    label: "自动转写录制内容",
    description: "选择不自动转写、仅在录制完整时转写或也转写部分录制内容。默认不自动转写。",
    options: { off: "关闭", ready: "仅完整录制", "ready-or-partial": "完整或部分录制" },
  },
} satisfies Record<string, SettingTranslation>;
