import type { FeatureTranslation } from "@open-workspace/server-core/models";

/* What the media module's AI features are called in Chinese, for Admin. */

export default {
  "media.backgroundRemoval": {
    name: "移除图片背景",
    description: "在图片编辑器中移除图片的背景，只保留主体；原图会保留，可随时恢复。会将当前显示的图片（已裁掉的部分除外）和可选的主体说明发送给所选图像模型。",
  },
  "media.imageEditing": {
    name: "用提示词编辑图片",
    description: "在图片编辑器中按用户的描述修改整张图片或所选部分；所选部分以外保持不变，原图会保留，可随时恢复。会将当前显示的图片（已裁掉的部分除外）和用户的描述发送给所选图像模型。",
  },
} satisfies Record<string, FeatureTranslation>;
