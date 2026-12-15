// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "rtc.callVoiceAddresses": {
    label: "通话语音服务地址列表",
    description: "媒体服务可将通话麦克风发送给通话语音服务收听的地址：IP 地址和 IPv4 网段。通话语音服务请求的其他地址会被拒绝，不会向其发送任何内容。",
  },
  "rtc.callVoiceSecret": {
    label: "通话语音服务密钥",
    description: "工作区与通话语音服务之间验证请求和数据流时共用的密钥，至少 32 字节。",
  },
  "rtc.callVoiceUrl": {
    label: "通话语音服务地址",
    description: "工作区所用可选通话语音服务的专用地址，字幕和受委派的智能体通过它收听通话：使用 HTTPS，或仅在环回地址上使用 HTTP，因为其数据流承载人们的发言。",
  },
  "rtc.grantKey": {
    label: "加入通话的签名密钥",
    description: "签发或验证通话加入凭据的工作区实例共用此密钥。",
  },
  "rtc.joinGrantSeconds": {
    label: "通话加入凭据有效期",
    description: "加入通话的凭据自签发起保持有效的秒数。",
  },
  "rtc.mediaLeaseSeconds": {
    label: "媒体授权租约",
    description: "工作区未续期时，媒体服务允许设备的音视频继续的时长（秒）：工作区无法连接媒体服务时，移除成员后最长需要这么久才会停止其媒体。",
  },
  "rtc.mediaRegion": {
    label: "媒体服务所在区域",
    description: "媒体服务运行所在的区域，使用“管理 › 账号 › 数据区域”中的名称。留空时，限制数据处理位置的组织在通话中没有音频和视频。",
  },
  "rtc.mediaSecret": {
    label: "媒体服务密钥",
    description: "工作区与媒体服务之间验证请求时共用的密钥。",
  },
  "rtc.mediaTimeoutSeconds": {
    label: "媒体服务等待时限",
    description: "工作区等待媒体服务应答的秒数，超过后改为查询该请求的实际结果。",
  },
  "rtc.mediaCluster": {
    label: "使用集群媒体节点",
    description: "在集群中可用的媒体节点上创建新房间。切换集群模式和单个媒体服务地址前，请等待通话结束。",
  },
  "rtc.mediaUrl": {
    label: "媒体服务地址",
    description: "工作区所用可选媒体服务的专用 HTTP 或 HTTPS 地址。",
  },
  "rtc.provider": {
    label: "媒体提供方",
    description: "承载通话媒体的已注册实现，工作区通过自己的媒体协议在媒体服务地址上访问它。",
    options: { "mediasoup": "媒体服务（mediasoup）" },
  },
  "rtc.reconnectGraceSeconds": {
    label: "重新连接宽限期",
    description: "连接中断的设备在通话中保留位置的时长（秒），超过后视为已离开。",
  },
  "rtc.screenSharing": {
    label: "新通话中的屏幕共享",
    description: "新开始的通话中谁可以共享屏幕：通话中的所有人（Google Meet 的默认设置），或仅主持人。主持人可以为自己的通话更改。",
    options: { "everyone": "所有人", "hosts": "仅主持人" },
  },
  "rtc.maxCallDurationMinutes": {
    label: "最长会议时长（分钟）",
    description: "单场会议通话可运行的最长分钟数，最高 1440 分钟（24 小时）。达到时长上限的进行中通话将自动结束。",
  },
  "rtc.signalingBurst": {
    label: "可连续发送的信令请求数",
    description: "通话中的一台设备可一次连续发送的信令请求数。加入十六人的通话约需六十个。",
  },
  "rtc.signalingPerSecond": {
    label: "每秒信令请求数",
    description: "通话中的一台设备用完可连续发送的数量后，每秒还可继续发送的信令请求数。",
  },
  "rtc.turnCredentialSeconds": {
    label: "TURN 凭据有效期",
    description: "设备加入或重启连接时获得的 TURN 凭据的有效时长（秒）。TURN 服务器的 REST API 建议为一天。",
  },
  "rtc.turnSecret": {
    label: "TURN 密钥",
    description: "用于签发短期 TURN 凭据的共享密钥。",
  },
  "rtc.turnUrls": {
    label: "STUN 和 TURN 服务器",
    description: "建立媒体连接所用的地址，例如 stun:stun.example.com:3478 或 turns:turn.example.com:443?transport=tcp。",
  },
  "rtc.voiceLeaseSeconds": {
    label: "智能体会话租约",
    description: "持有通话中智能体的工作进程在不续约的情况下保留它的时长（秒），每个租约期内续约三次。租约到期后由另一个工作进程接管，最长为一个租约加一次续约的时间；最大值 7 可确保接管不超过人们等待的 10 秒。",
  },
  "rtc.meetingParticipants": {
    label: "每场会议人数上限",
    description: "同一人使用多台设备参会只占一个名额。请根据媒体服务容量设置上限。",
  },
} satisfies Record<string, SettingTranslation>;
