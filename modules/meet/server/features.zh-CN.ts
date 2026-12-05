// AI feature names and descriptions in Simplified Chinese.
import type { FeatureTranslation } from "@open-workspace/server-core/models";

export default {
  "meet.agentSpeech": {
    name: "会议主持智能体语音",
    description: "使用所选语音模型为会议主持智能体合成语音，让通话中的所有人听到。",
  },
  "meet.interpretation": {
    name: "会议同声传译语音",
    description: "为开启同声传译的参会者私密合成翻译后字幕的语音。",
  },
} satisfies Record<string, FeatureTranslation>;
