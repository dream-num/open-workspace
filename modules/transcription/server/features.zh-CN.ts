import type { FeatureTranslation } from "@open-workspace/server-core/models";

export default {
  "transcription.live": {
    name: "通话实时字幕",
    description: "为实时字幕、同声传译或获授权的会议智能体，将麦克风音频发送给所选语音识别模型。字幕翻译和同传语音分别配置模型。",
  },
  "transcription.meetings": {
    name: "会议录音转写",
    description: "按需将录制的麦克风音频发送给所选语音识别模型。组织开启录制后自动转写时也会发送。",
  },
} satisfies Record<string, FeatureTranslation>;
