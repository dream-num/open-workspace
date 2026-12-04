// AI feature names and descriptions in Simplified Chinese.
import type { FeatureTranslation } from "@open-workspace/server-core/models";

export default {
  "calendar.scheduling": {
    name: "日历时间建议",
    description: "根据本人和一名受邀成员的空闲时段推荐会议时间。模型只接收双方均有空的时段和填写的时间偏好。",
  },
} satisfies Record<string, FeatureTranslation>;
