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
    options: { "off": "不关联", "address": "按已验证的邮箱地址关联" },
  },
  "identity.recoveryLinkMinutes": {
    label: "邮件中的恢复链接的有效时间",
    description: "通过邮件发送的、用于重新进入账号的链接的有效分钟数。链接只能使用一次。",
  },
  "identity.scim.ownsDepartmentTree": {
    label: "由 SCIM 管理部门树",
    description: "在存在有效 SCIM 2.0 同步令牌的情况下启用后，入站 SCIM 同步将接管组织部门树，管理员手动创建、修改、移动或归档部门将被拒绝。",
  },
  "identity.platform.deliveryRetentionDays": {
    label: "聊天投递记录保留天数",
    description: "此组织保留经过签名的聊天投递记录及提及文本的天数。",
  },
  "identity.platform.linkLifetimeMinutes": {
    label: "聊天账号关联链接有效期（分钟）",
    description: "发言人一次性确认链接的有效时间，默认为 10 分钟。",
  },
  "identity.platform.taskInputHours": {
    label: "聊天任务等待本人回复的时长（小时）",
    description: "工作区智能体因聊天平台提及而创建的任务，等待本人回答问题的最长时间。",
  },
  "identity.grantDefault": {
    label: "默认授权期限",
    description: "授予资源访问权限时默认选中的期限。",
    options: { once: "仅一次", P1D: "1 天", P7D: "7 天", P30D: "30 天", P90D: "90 天", until_revoked: "直至撤销" },
  },
  "identity.grantMaximum": {
    label: "最长限时授权期限",
    description: "成员可选择的最长有限授权期限。",
    options: { once: "仅一次", P1D: "1 天", P7D: "7 天", P30D: "30 天", P90D: "90 天" },
  },
  "identity.grantUntilRevoked": {
    label: "允许授权持续到撤销为止",
    description: "允许成员授予没有到期时间的访问权限。",
  },
  "identity.grantAppRules": {
    label: "按应用指定授权期限",
    description: "为每个应用指定 ID、默认期限、最长有限期限及是否允许持续授权至撤销。",
  },
  "identity.terminalTrustDefault": {
    label: "默认终端信任期限",
    description: "从终端登录程序时默认提供的信任期限。信任期间无需重复确认原本要先询问的操作，已禁止的操作仍然禁止。",
    options: { PT1H: "1 小时", PT8H: "8 小时", P1D: "1 天", P7D: "7 天" },
  },
  "identity.terminalTrustMaximum": {
    label: "最长终端信任期限",
    description: "自信任终端时起计算。缩短上限后，现有信任从下次调用起按新期限生效，默认期限也会相应缩短。关闭后所有信任失效。",
    options: { off: "关闭", PT1H: "1 小时", PT8H: "8 小时", P1D: "1 天", P7D: "7 天" },
  },
  "identity.appAccess": {
    label: "成员可使用的应用",
    description: "允许成员向所有未被管理员屏蔽的应用授权，或仅向管理员信任的应用授权。",
    options: { any: "所有未被屏蔽的应用", trusted: "仅受信任的应用" },
  },
  "identity.taskCredentialMaxSeconds": {
    label: "提及任务凭据最长有效期（秒）",
    description: "凭据从换取到过期的最长时间，不超过访问令牌的一小时有效期。",
  },
  "identity.signingKeyRotationDays": {
    label: "身份令牌签名密钥轮换间隔（天）",
    description: "每个密钥用于签发身份令牌的天数。下一把密钥会提前一小时公布。",
  },
  "identity.sessionMaxHours": {
    label: "最长会话时长（小时）",
    description: "成员登录此组织后必须重新登录的时间间隔，默认为 14 天（336 小时）。",
  },
  "identity.appSessionMaxHours": {
    label: "已连接应用重新登录间隔（小时）",
    description: "适用的应用和程序到期后必须重新登录才能使用或刷新令牌。已有授权保留。默认间隔为 16 小时，使用自有凭据的服务账号不受影响。",
  },
  "identity.appSessionScope": {
    label: "需要定期重新登录的应用",
    description: "可仅要求获授管理权限的应用重新登录，其他应用沿用网页会话时长。也可要求所有应用重新登录，信任终端不会延长登录期限。",
    options: { administration: "获授管理权限的应用", all: "所有应用" },
  },
  "identity.appSessionTrustedExempt": {
    label: "受信任应用免于重新登录",
    description: "允许管理员在应用访问控制中标为受信任的应用使用到授权结束。默认关闭。",
  },
  "identity.secondStep": {
    label: "登录时进行两步验证",
    description: "设为必需时，使用工作区密码的成员还需提供身份验证器验证码，或使用通行密钥。尚未设置的成员须在下次登录时完成设置。群组可单独要求验证。通过公司登录服务登录的成员不受影响。",
    options: { required: "必需", optional: "可选" },
  },
  "identity.secondStepApplies": {
    label: "对本群组应用两步验证要求",
    description: "默认开启。成员所在的任一群组关闭此项后，即使组织要求两步验证，该成员也可免于验证。群组要求使用安全密钥的规则仍然适用。",
  },
  "identity.secondStepFrom": {
    label: "两步验证强制生效日期",
    description: "以 YYYY-MM-DD 格式填写日期。留空或日期无效时立即生效。",
  },
  "identity.secondStepEnrollmentDays": {
    label: "新成员设置两步验证的宽限期（天）",
    description: "自账号创建起，允许新成员暂不使用两步验证或安全密钥登录以完成设置的天数。默认为 0，即无宽限期。",
  },
  "identity.securityKey": {
    label: "使用安全密钥登录",
    description: "设为必需时，成员必须使用不可备份或同步的通行密钥。密码、验证码和同步的通行密钥均不满足要求。可按群组设置。使用公司登录服务的成员不受影响。",
    options: { required: "必需", optional: "可选" },
  },
  "identity.passwordMinLength": {
    label: "密码最短长度",
    description: "此组织的工作区密码至少包含的字符数。默认为 8，最多可设为 100。",
  },
  "identity.passwordMaxLength": {
    label: "密码最长长度",
    description: "此组织的工作区密码最多包含的字符数。默认为 128。",
  },
  "identity.passwordStrong": {
    label: "强制使用高强度密码",
    description: "默认开启。拒绝常见、过于简单或由成员姓名、邮箱地址构成的密码。",
  },
  "identity.passwordReuse": {
    label: "允许重复使用密码",
    description: "默认关闭。关闭后，新密码不得与当前密码或保留的历史密码相同。",
  },
  "identity.passwordHistory": {
    label: "记住的密码数量",
    description: "禁止重复使用密码时，限制新密码不得重复的历史密码数量，含当前密码。默认为 24 个。",
  },
  "identity.passwordExpiryDays": {
    label: "密码有效期（天）",
    description: "从上次设置密码起计算。到期后，成员下次登录时必须更改密码。默认为 0，表示永不过期。",
  },
  "identity.passwordEnforceNextSignIn": {
    label: "下次登录时执行密码政策",
    description: "开启后，现有密码长度不符合政策的成员必须在下次登录时更改密码。关闭后，政策在下次设置密码时生效。",
  },
  "identity.requireEncryptedConnections": {
    label: "要求使用加密连接（HTTPS）",
    description: "拒绝未使用 TLS 的登录和 API 请求。只有反向代理地址列入 WORKSPACE_TRUSTED_PROXIES 时才会采信 X-Forwarded-Proto。",
  },
  "identity.browserRevokeSignInMinutes": {
    label: "撤销浏览器前重新登录的时限（分钟）",
    description: "登录后在此时限内可以撤销其他浏览器的访问权限。超过时限时须先重新登录。",
  },
} satisfies Record<string, SettingTranslation>;
