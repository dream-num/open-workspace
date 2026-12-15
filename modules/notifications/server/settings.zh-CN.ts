// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "notifications.apns.endpoint": {
    label: "APNs 地址",
    description: "Apple 推送服务的地址。仅在通过部署自己的中继访问该服务时更改。",
  },
  "notifications.apns.key": {
    label: "APNs 密钥",
    description: ".p8 密钥文件的内容，需允许用于通话的 VoIP 推送。",
  },
  "notifications.apns.keyId": {
    label: "APNs 密钥 ID",
    description: "iOS 应用所属团队创建的 Apple 推送通知密钥（.p8）的 10 位 ID。",
  },
  "notifications.apns.sandboxEndpoint": {
    label: "APNs 沙盒地址",
    description: "开发版本使用的 Apple 推送服务地址。仅在通过部署自己的中继访问该服务时更改。",
  },
  "notifications.apns.teamId": {
    label: "Apple 团队 ID",
    description: "iOS 应用所属 Apple 开发者团队的 ID。",
  },
  "notifications.attention.cardsEnabled": {
    label: "注意力卡片",
    description: "与某人相关的事项是否也可在页面右下角以卡片显示。关闭后，组织内任何人都不会看到卡片；所有事项仍在铃铛的列表和计数中，并发送到手机。每个人还可在自己的设置中让某类通知不以卡片显示。",
  },
  "notifications.attention.cardCollapseSeconds": {
    label: "注意力卡片自动收起时长（秒）",
    description: "未操作的 P1 或 P2 右下角卡片自动收起到铃铛（不标记已读）前的默认秒数。P0 卡片永不自动收起。默认 30 秒参考 Material/WCAG 非阻塞提示建议。",
  },
  "notifications.attention.kindOverrides": {
    label: "注意力按类型优先级与升级覆盖",
    description: "可选的组织级覆盖规则，格式为 `<类型>:<级别>[:<升级分钟>]`（例如 `approvals.request.pending:P1:15`），用于按注意力类型调整默认优先级与 P0 升级节奏。",
  },
  "notifications.attention.p0DailyCap": {
    label: "P0 每日打扰上限",
    description: "每人每天立即弹窗的 P0 事项上限；超出后仍留在铃铛中但抑制弹窗，并向管理员发送调优告警。默认 5 参考 PagerDuty 告警疲劳行业建议。",
  },
  "notifications.attention.p0EscalationMinutes": {
    label: "P0 升级间隔（分钟）",
    description: "工作时间内未处理的 P0 再次推送到手机以及升级到日历代理人或下一处理人前的等待分钟数。默认 30 参考 ITIL 与 PagerDuty 升级惯例。",
  },
  "notifications.fcm.endpoint": {
    label: "FCM 地址",
    description: "Firebase Cloud Messaging 的地址。仅在通过部署自己的中继访问该服务时更改。",
  },
  "notifications.fcm.serviceAccount": {
    label: "FCM 服务账号",
    description: "Android 应用所属 Firebase 项目中有权发送消息的服务账号的 JSON 密钥文件。",
  },
  "notifications.fcm.tokenEndpoint": {
    label: "Google 令牌地址",
    description: "Google 令牌端点的地址。仅在通过部署自己的中继访问该服务时更改。",
  },
  "notifications.honor.appId": {
    label: "荣耀应用 ID",
    description: "应用在荣耀开发者网站上的 ID。",
  },
  "notifications.honor.clientId": {
    label: "荣耀客户端 ID",
    description: "应用的推送服务在荣耀开发者网站上的客户端 ID。",
  },
  "notifications.honor.clientSecret": {
    label: "荣耀客户端密钥",
    description: "应用的推送服务在荣耀开发者网站上的客户端密钥。",
  },
  "notifications.honor.endpoint": {
    label: "荣耀推送地址",
    description: "荣耀推送服务的地址。仅在通过部署自己的中继访问该服务时更改。",
  },
  "notifications.honor.tokenEndpoint": {
    label: "荣耀令牌地址",
    description: "荣耀令牌端点的地址。仅在通过部署自己的中继访问该服务时更改。",
  },
  "notifications.huawei.appId": {
    label: "华为应用 ID",
    description: "应用在 AppGallery Connect 中的 ID，同时也是其 OAuth 客户端 ID。",
  },
  "notifications.huawei.appSecret": {
    label: "华为应用密钥",
    description: "应用在 AppGallery Connect 中的密钥。",
  },
  "notifications.huawei.endpoint": {
    label: "华为推送地址",
    description: "华为推送服务的地址。仅在通过部署自己的中继访问该服务时更改。",
  },
  "notifications.huawei.tokenEndpoint": {
    label: "华为令牌地址",
    description: "华为令牌端点的地址。仅在通过部署自己的中继访问该服务时更改。",
  },
  "notifications.oppo.appKey": {
    label: "OPPO 应用 Key",
    description: "应用在 OPPO 开放平台上的 AppKey。",
  },
  "notifications.oppo.endpoint": {
    label: "OPPO 推送地址",
    description: "OPPO 推送服务的地址。仅在通过部署自己的中继访问该服务时更改。",
  },
  "notifications.oppo.masterSecret": {
    label: "OPPO 主密钥",
    description: "应用在 OPPO 开放平台上的 MasterSecret。",
  },
  "notifications.push.enabled": {
    label: "推送通知",
    description: "是否把通知发送到成员的手机。关闭后，通知仍会显示在页面中。",
  },
  "notifications.push.ttlSeconds": {
    label: "推送有效期",
    description: "手机无法连接时，推送服务保留通知的秒数。四周是 Firebase Cloud Messaging 的默认值和上限。",
  },
  "notifications.mention.delaySeconds": {
    label: "提及通知前的延迟（秒）",
    description: "提及某人后，在通知对方之前等待的秒数。在此之前，提及者可以撤销，移除提及也会取消通知。0 表示立即通知。默认值 5 和上限 30 取自 Gmail 的“撤销发送”：默认 5 秒（blog.google，“How to undo send in Gmail for up to 30 seconds”），取消时限可选 5、10、20 或 30 秒（support.google.com/mail/answer/2645922）。",
  },
  "notifications.retentionDays": {
    label: "通知保留天数",
    description: "通知在个人列表中保留的天数。30 天是 Microsoft Teams 保留活动动态的时长；Google 未公布其通知列表的保留时长。",
  },
  "notifications.vivo.appId": {
    label: "vivo 应用 ID",
    description: "应用在 vivo 开放平台上的 AppID。",
  },
  "notifications.vivo.appKey": {
    label: "vivo 应用 Key",
    description: "应用在 vivo 开放平台上的 AppKey。",
  },
  "notifications.vivo.appSecret": {
    label: "vivo 应用密钥",
    description: "应用在 vivo 开放平台上的 AppSecret。",
  },
  "notifications.vivo.endpoint": {
    label: "vivo 推送地址",
    description: "vivo 推送服务的地址。仅在通过部署自己的中继访问该服务时更改。",
  },
  "notifications.xiaomi.appSecret": {
    label: "小米应用密钥",
    description: "应用在小米开发者网站上的 AppSecret，用于授权小米推送。",
  },
  "notifications.xiaomi.endpoint": {
    label: "小米推送地址",
    description: "小米推送服务的地址。仅在通过部署自己的中继访问该服务时更改。",
  },
  "outbound.from.address": {
    label: "发件人地址",
    description: "工作区邮件的发件地址。留空则为组织主网域（最先验证的网域）上的 no-reply。它应位于组织已验证的网域上，并具备本页列出的 DNS 记录。",
  },
  "outbound.from.name": {
    label: "发件人名称",
    description: "邮件程序显示的工作区邮件发件人名称。留空则为组织名称。",
  },
  "outbound.route": {
    label: "工作区如何发送邮件",
    description: "工作区自行发送的邮件（邀请、通知邮件、公告）如何发出。off 不发送；server 通过组织自己的邮件服务器（由“邮件”应用运行）发送；smtp 通过下方设置的外部 SMTP 中继发送。",
    options: { "off": "不发送", "server": "组织自己的邮件服务器", "smtp": "SMTP 中继" },
  },
  "outbound.smtp.host": {
    label: "SMTP 中继主机",
    description: "工作区将邮件交给的中继，例如 Google Workspace 的 SMTP 中继服务 smtp-relay.gmail.com，或 Microsoft 365 的 smtp.office365.com。",
  },
  "outbound.smtp.password": {
    label: "SMTP 中继密码",
    description: "该账号的密码或应用专用密码。在服务器上加密保存，绝不会出现在页面或日志中。",
  },
  "outbound.smtp.port": {
    label: "SMTP 中继端口",
    description: "587 用于 STARTTLS 提交，465 用于一开始即使用 TLS（RFC 8314）。",
  },
  "outbound.smtp.security": {
    label: "SMTP 中继安全方式",
    description: "starttls 在连接建立后加密（端口 587），tls 从一开始即加密（端口 465）。none 仅适用于工作区所在机器上的中继，因为密码会以明文传输。",
    options: { "none": "无", "starttls": "STARTTLS", "tls": "TLS" },
  },
  "outbound.smtp.user": {
    label: "SMTP 中继用户名",
    description: "工作区登录中继时使用的账号，通常是邮件地址。留空则不登录，适用于按服务器地址接收邮件的中继。",
  },
  "notifications.mail.enabled": {
    label: "邮件通知",
    description: "允许日历邀请等应用通知通过邮件送达。关闭后仍可在通知列表和手机上接收。",
  },
  "notifications.oemCalls.enabled": {
    label: "Android 厂商专用来电网关",
    description: "通过部署的网关将来电邀请及撤回请求发送到华为、荣耀、小米、OPPO 和 vivo 的授权原生通道。",
  },
  "notifications.oemCalls.endpoint": {
    label: "厂商来电网关地址",
    description: "原生来电适配器的 HTTPS 地址。每次邀请会发送设备令牌、来电人和失效时间。",
  },
  "notifications.oemCalls.token": {
    label: "厂商来电网关访问令牌",
    description: "此组织访问厂商来电网关的身份验证凭据。",
  },
} satisfies Record<string, SettingTranslation>;
