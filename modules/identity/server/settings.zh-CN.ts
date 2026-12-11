// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "identity.defaultAvatarStyle": {
    label: "默认成员头像",
    description: "选择没有个人照片的成员所显示的头像。",
    options: { portraits: "3D 人物头像", initials: "姓名首字母" },
  },
  "identity.administratorLinkHours": {
    label: "管理员签发的恢复链接的有效时间",
    description: "管理员签发的恢复链接的有效小时数。链接只能使用一次。",
  },
  "identity.credentialAttempts": {
    label: "账号登录被放慢前允许的失败次数",
    description: "个人的密码或验证码、或服务账号的凭据连续输入错误多少次后，后续尝试会被暂时拒绝。同一地址允许的次数是它的十倍。",
  },
  "identity.credentialLockoutSeconds": {
    label: "失败次数过多后的首次延迟",
    description: "密码、验证码或服务账号的凭据输入错误次数过多后，尝试会被拒绝多少秒。之后每失败一次，延迟加倍，最长 15 分钟。",
  },
  "identity.credentialOverlapHours": {
    label: "轮换服务账号凭据时的重叠时间",
    description: "服务账号获得新凭据后，之前的凭据最多还能继续使用多少小时。一次轮换可以要求更短的时间，但不能更长。0 表示立即失效。",
  },
  "identity.memberCanEditAvatar": {
    label: "成员可自行更换个人头像",
    description: "允许成员选择内置头像、上传照片（PNG、JPEG、GIF 或 WebP），或恢复组织默认头像。",
  },
  "identity.memberCanEditName": {
    label: "成员可自行修改显示名称",
    description: "是否允许成员在个人资料中修改自己的显示名称。未显式配置且组织已启用 SSO 或 SCIM 同步时，默认由组织目录集中管理，除非管理员明确允许。",
  },
  "identity.ownSignIn": {
    label: "成员可使用工作区密码或通行密钥登录",
    description: "关闭后，账号已关联到公司登录服务的成员只能在该服务登录：工作区密码或通行密钥会被拒绝并说明原因。未关联的账号不受影响。",
  },
  "identity.providerBinding": {
    label: "将账号关联到公司的登录服务",
    description: "address：首次通过公司服务登录时，经验证的地址与某成员的工作区账号相同的身份会成为该账号，保留其文件和成员身份。off：不进行关联，该服务中的人会成为新账号。",
  },
  "identity.recoveryLinkMinutes": {
    label: "邮件中的恢复链接的有效时间",
    description: "通过邮件发送的、用于重新进入账号的链接的有效分钟数。链接只能使用一次。",
  },
  "identity.scim.ownsDepartmentTree": {
    label: "由 SCIM 管理部门树",
    description: "在存在有效 SCIM 2.0 同步令牌的情况下启用后，入站 SCIM 同步将接管组织部门树，管理员手动创建、修改、移动或归档部门将被拒绝。",
  },
} satisfies Record<string, SettingTranslation>;
