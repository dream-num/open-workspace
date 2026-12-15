import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "organization.welcomeLine": {
    label: "新成员欢迎语",
    description: "新成员加入时，以纯文本显示这段来自组织的欢迎语。",
  },
  "organization.welcomeSkills": {
    label: "推荐给新成员的技能",
    description: "按显示顺序填写已发布的组织技能 ID。成员只能看到有权使用的技能。",
  },
  "organization.trustedDomainsOnly": {
    label: "仅与受信任的网域开展外部协作",
    description: "开启后，只能与组织已验证网域及受信任合作伙伴网域中的用户共享文件、邀请访客或发送外部消息。",
  },
} satisfies Record<string, SettingTranslation>;
