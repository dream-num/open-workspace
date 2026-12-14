// AI feature names and descriptions in Simplified Chinese.
import type { FeatureTranslation } from "@open-workspace/server-core/models";

export default {
  "meet.liveInterpretation": {
    name: "会议语音直译",
    description: "主持智能体聆听期间，将发言音频交给所选模型直接翻译成语音，仅向开启同传的听众播放。请保留字幕翻译和同声传译语音作为备用。",
  },
  "meet.agentLive": {
    name: "会议实时语音问答",
    description: "主持智能体自我介绍后，将向它公开提问的单轮麦克风音频发送给所选模型 并播放语音回答。请同时配置常规会议主持智能体语音作为备用。",
  },
  "meet.agentSpeech": {
    name: "会议主持智能体语音",
    description: "使用所选语音模型为会议主持智能体合成语音，让通话中的所有人听到。",
  },
  "meet.captionTranslation": {
    name: "会议字幕翻译",
    description: "参会者请求翻译字幕或同声传译时，将字幕文本发送给所选翻译模型。实时字幕需单独配置语音识别模型。",
  },
  "meet.interpretation": {
    name: "会议同声传译语音",
    description: "为开启同声传译的参会者私密合成翻译后字幕的语音。",
  },
} satisfies Record<string, FeatureTranslation>;
