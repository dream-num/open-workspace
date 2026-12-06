import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "forms.public.allowed": {
    label: "允许公开发布表单（知道链接的任何人）",
    description: "是否允许表单编辑者向组织外未登录用户公开发布表单。关闭时仅组织内授权对象可填写；受敏感度标签禁止外部分享的表单始终禁止公开。",
  },
  "forms.anonymous.allowed": {
    label: "允许组织内匿名表单",
    description: "是否允许创建组织内匿名调研表单（登录校验每人限填一次，但答复查看者看不到提交者身份）。",
  },
  "forms.externalUploads.allowed": {
    label: "允许外部访客在表单中上传文件",
    description: "是否允许组织访客在表单文件上传题中上传文件。未登录用户始终不可上传文件。",
  },
  "forms.upload.maxBytes": {
    label: "表单单个上传文件大小上限（字节）",
    description: "表单文件上传题允许的单个文件最大字节数，默认 10 MB（10485760 字节）。",
  },
  "forms.retention.defaultDays": {
    label: "表单答复默认保留天数",
    description: "表单答复与关联上传记录的默认保留天数，默认 365 天。",
  },
  "forms.public.rateLimitPerIpPerMinute": {
    label: "公开表单单 IP 每分钟提交上限",
    description: "单个来源 IP 每分钟向同一公开表单提交答复的最大次数。",
  },
  "forms.public.rateLimitPerFormPerMinute": {
    label: "公开表单每分钟总提交上限",
    description: "单个公开表单每分钟接受的匿名提交总次数上限。",
  },
  "forms.public.challengeAfter": {
    label: "公开表单触发本地人机验证的提交次数阈值",
    description: "同一 IP 在时间窗口内向同一公开表单提交达到该次数后，必须完成本地算术验证（无需外部验证码服务）。",
  },
} satisfies Record<string, SettingTranslation>;
