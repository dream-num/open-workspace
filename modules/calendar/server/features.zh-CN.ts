// AI feature names and descriptions in Simplified Chinese.
import type { FeatureTranslation } from "@open-workspace/server-core/models";

export default {
  "calendar.scheduling": {
    name: "日历智能排程助手",
    description: "根据参会成员空闲时段、工作时间、工作地点和会议室可用性，为单人或多人会议及改期推荐最佳时段与会议室。",
  },
} satisfies Record<string, FeatureTranslation>;
