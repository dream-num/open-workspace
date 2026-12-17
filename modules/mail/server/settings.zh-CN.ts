import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "mail.external.inbound": {
    label: "接收外部邮件", description: "选择仅限内部、仅允许回复、允许指定域名或允许所有外部来信。",
    options: { internal: "仅限内部", replies: "仅允许回复", domains: "指定域名", all: "所有发件人" },
  },
  "mail.external.domains": { label: "允许的发件域名", description: "选择指定域名时，来信的发件域名必须与列表中的域名完全匹配。" },
  "mail.external.outbound": { label: "向外部发信", description: "允许发件人向组织外部发送邮件。" },
  "mail.selfHosted": {
    label: "自托管邮件",
    description: "使用组织自己的原生邮件服务器。关闭后，工作区不连接该服务器，成员仍可按政策连接外部邮箱。",
  },
  "mail.native.mode": {
    label: "邮件服务器",
    description: "可关闭服务，在工作区所在机器上使用仅限 openworkspace.test 演示网域的本地测试模式（ows add mail --test），或通过 Unix 套接字、HTTP 或 HTTPS 连接 open-workspace-mail。",
    options: { off: "关闭", test: "本地测试", connected: "连接邮件服务" },
  },
  "mail.native.url": {
    label: "邮件服务器地址",
    description: "工作区访问 open-workspace-mail 的地址，例如 unix:///var/run/open-workspace-mail.sock、测试用的 http://127.0.0.1:8026 或集群中的 https://mail-internal.example.com。",
  },
  "mail.native.secret": {
    label: "邮件服务器内部密钥",
    description: "用于调用 open-workspace-mail 内部 API 的共享身份验证密钥。密钥在服务器上加密保存，不会显示在页面或日志中。",
  },
  "mail.import.personal": {
    label: "允许成员导入自己的邮件",
    description: "允许成员登录源邮箱，将邮件复制到分配给自己的组织邮箱。允许使用的 IMAP 服务器和数据驻留政策仍然适用。",
  },
  "mail.import.url": {
    label: "专用邮件导入服务",
    description: "受此部署信任的邮件迁移服务。导入时，工作区会向该服务提供邮箱凭据。使用回环地址以外的地址时必须使用 HTTPS。",
  },
  "mail.import.secret": {
    label: "邮件导入服务凭据",
    description: "此部署与专用导入服务共享的凭据，在工作区服务器上加密保存。",
  },
  "mail.externalAccounts.allowed": {
    label: "允许使用外部邮箱",
    description: "允许成员连接和同步 Gmail、Microsoft 365 和 IMAP/SMTP 等个人外部邮箱。关闭后，整个组织都不能新建连接、读取、同步或发送外部邮件。",
  },
  "mail.connect.providers": {
    label: "允许连接的邮箱类型",
    description: "可选 gmail、microsoft（Microsoft 365）或 imap（通过 IMAP 和 SMTP 连接）。使用前两项还需在下方配置组织的应用。",
  },
  "mail.imap.servers": {
    label: "允许使用的 IMAP 和 SMTP 服务器",
    description: "填写主机名（如 imap.example.com）或网域通配符（如 *.example.com）。默认列表为空，无法连接未列出的服务器。",
  },
  "mail.google.clientId": {
    label: "Google 应用客户端 ID",
    description: "填写组织在 Google 注册的内部 Web 应用的 OAuth 客户端 ID。请使用“管理控制台 › 应用 › 邮件”显示的重定向 URI。",
  },
  "mail.google.clientSecret": {
    label: "Google 应用客户端密钥",
    description: "该应用的客户端密钥，在服务器上加密保存，不会显示在页面或日志中。",
  },
  "mail.microsoft.clientId": {
    label: "Microsoft 应用客户端 ID",
    description: "组织在 Microsoft Entra 注册的应用程序（客户端）ID。请使用“管理控制台 › 应用 › 邮件”显示的重定向 URI。",
  },
  "mail.microsoft.tenant": {
    label: "Microsoft 租户",
    description: "允许登录的 Microsoft Entra 租户 ID 或网域。填写 organizations 即可允许任何工作账号。",
  },
  "mail.microsoft.clientSecret": {
    label: "Microsoft 应用客户端密钥",
    description: "注册应用的客户端密钥，在服务器上加密保存，不会显示在页面或日志中。",
  },
  "mail.google.serviceAccount": {
    label: "委托邮箱的 Google 服务账号密钥",
    description: "填写由 Google Workspace 管理员为 https://www.googleapis.com/auth/gmail.modify 授予全网域委托的服务账号 JSON 密钥。工作区会向 Google 确认用户已接受委托。未配置时不提供委托邮箱。密钥加密保存在服务器上，不会显示在页面或日志中。",
  },
  "mail.microsoft.sharedMailboxes": {
    label: "可查找的 Microsoft 365 共享邮箱",
    description: "填写地址或“名称 <地址>”。工作区会用成员本人的身份逐一查询，仅显示其有权打开的邮箱。成员仍可通过地址打开未列出的共享邮箱。",
  },
  "mail.imap.oauth.authorizeEndpoint": {
    label: "IMAP 服务器 OAuth 登录地址",
    description: "组织的 IMAP 和 SMTP 服务器使用的 OAuth 2.0 授权端点。请使用 HTTPS 或本机地址。",
  },
  "mail.imap.oauth.tokenEndpoint": {
    label: "IMAP 服务器 OAuth 令牌地址",
    description: "同一授权服务器的 OAuth 2.0 令牌端点。请使用 HTTPS 或本机地址。",
  },
  "mail.imap.oauth.clientId": {
    label: "IMAP 服务器 OAuth 客户端 ID",
    description: "组织在授权服务器上注册的客户端 ID。请使用“管理控制台 › 应用 › 邮件”显示的重定向 URI。",
  },
  "mail.imap.oauth.clientSecret": {
    label: "IMAP 服务器 OAuth 客户端密钥",
    description: "如应用有客户端密钥，请在此填写。密钥在服务器上加密保存，不会显示在页面或日志中。",
  },
  "mail.imap.oauth.scope": {
    label: "IMAP 服务器 OAuth 授权范围",
    description: "允许使用令牌登录 IMAP 和 SMTP 服务器的权限范围，以空格分隔。例如 Gmail 使用 https://mail.google.com/。",
  },
  "mail.google.region": {
    label: "Gmail 数据区域",
    description: "填写“管理控制台 › 账号 › 数据区域”中对应的 Google Workspace 邮件存储区域。留空表示未声明，限制邮件存储区域的政策将阻止连接。",
  },
  "mail.microsoft.region": {
    label: "Microsoft 365 数据区域",
    description: "填写“管理控制台 › 账号 › 数据区域”中对应的 Exchange Online 邮箱存储区域。留空表示未声明，限制邮件存储区域的政策将阻止连接。",
  },
  "mail.imap.region": {
    label: "IMAP 服务器数据区域",
    description: "填写“管理控制台 › 账号 › 数据区域”中对应的 IMAP 邮件存储区域。留空表示未声明，限制邮件存储区域的政策将阻止连接。",
  },
  "mail.delivery.retentionDays": {
    label: "投递记录保留天数",
    description: "记录组织发出的邮件向每位收件人投递的结果。默认保留 90 天，可设为 7 天至 2 年。记录不含主题、正文和附件，到期后随发送记录一起删除。",
  },
  "mail.imapEnabled": {
    label: "允许外部 IMAP 客户端",
    description: "允许成员通过 Thunderbird、Apple 邮件等客户端访问组织邮箱。关闭后禁止 IMAP 访问并停止签发相关凭据。",
  },
  "mail.popEnabled": {
    label: "允许外部 POP 客户端",
    description: "允许成员通过 POP3 客户端访问组织邮箱。默认关闭，关闭后禁止 POP 访问并停止签发相关凭据。",
  },
  "mail.security.spamFilterEnabled": {
    label: "过滤垃圾邮件",
    description: "根据组织设置的阈值检查来信，并将命中的邮件移到垃圾邮件文件夹或隔离区。",
  },
  "mail.security.spamThreshold": {
    label: "垃圾邮件评分阈值",
    description: "评分达到或超过该值的来信会被标记为垃圾邮件。范围为 1 至 20，默认为 5。",
  },
  "mail.security.spamAction": {
    label: "垃圾邮件处理方式",
    description: "将垃圾邮件移到垃圾邮件文件夹、隔离或在投递时拒收。",
    options: { spam: "移至垃圾邮件", quarantine: "隔离", reject: "拒收" },
  },
  "mail.security.virusScanEnabled": {
    label: "拦截受感染的邮件和附件",
    description: "扫描收发邮件及附件中的恶意软件特征（包括 EICAR），阻止投递受感染的邮件。",
  },
  "mail.security.blockExecutableAttachments": {
    label: "拦截可执行附件",
    description: "拦截收发邮件中的可执行附件，包括 .exe、.bat、.cmd、.scr、.pif、.com 和 .vbs 文件。",
  },
  "mail.legalSignature": {
    label: "强制添加法律声明",
    description: "自动在所有外发邮件的纯文本和 HTML 正文末尾添加组织声明，发件人无法移除。",
  },
  "mail.attachments.maxOutboundBytes": {
    label: "外发邮件附件大小上限（字节）",
    description: "每封外发邮件的附件总大小上限。默认为 25 MB（26,214,400 字节）。",
  },
  "mail.attachments.maxInboundBytes": {
    label: "接收邮件附件大小上限（字节）",
    description: "每封来信的附件总大小上限。默认为 50 MB（52,428,800 字节）。",
  },
  "mail.gateway.enabled": {
    label: "组织外发邮件网关",
    description: "通过指定的 SMTP 中继网关发送组织邮件。",
  },
  "mail.gateway.host": {
    label: "外发网关主机",
    description: "组织 SMTP 中继网关的主机名，例如 smtp-relay.example.com。",
  },
  "mail.gateway.port": {
    label: "外发网关端口",
    description: "SMTP 网关端口。STARTTLS 使用 587，TLS 使用 465。",
  },
  "mail.gateway.security": {
    label: "外发网关传输安全",
    description: "选择 STARTTLS 或 TLS。仅在本机回环测试时可选择不加密。",
    options: { starttls: "STARTTLS", tls: "TLS", none: "不加密" },
  },
  "mail.gateway.user": {
    label: "外发网关用户名",
    description: "用于登录外发 SMTP 网关的用户名，可留空。",
  },
  "mail.gateway.secret": {
    label: "外发网关密码",
    description: "用于登录外发 SMTP 网关的密码，可留空。密码在服务器上加密保存。",
  },
  "mail.gateway.from": {
    label: "外发网关发件人地址",
    description: "可选的已验证发件邮箱（如 no-reply@example.com），用于通过网关外发时的 MAIL FROM 与 From；留空则沿用原邮箱地址。",
  },
  "mail.gateway.fromName": {
    label: "外发网关发件人名称",
    description: "可选，与外发网关发件人地址搭配显示的发件人名称。",
  },
  "mail.google.authorizeEndpoint": {
    label: "Google 登录地址",
    description: "Google OAuth 授权端点。仅在使用特定国家或地区的云服务或自有中继时修改。",
  },
  "mail.google.tokenEndpoint": {
    label: "Google 令牌地址",
    description: "Google OAuth 令牌端点。仅在使用特定国家或地区的云服务或自有中继时修改。",
  },
  "mail.google.revokeEndpoint": {
    label: "Google 令牌撤销地址",
    description: "Google OAuth 令牌撤销端点。仅在使用特定国家或地区的云服务或自有中继时修改。",
  },
  "mail.google.apiEndpoint": {
    label: "Gmail API 地址",
    description: "Gmail API 端点。仅在使用特定国家或地区的云服务或自有中继时修改。",
  },
  "mail.microsoft.loginEndpoint": {
    label: "Microsoft 登录地址",
    description: "Microsoft Entra 登录地址，不含租户部分。仅在使用特定国家或地区的云服务或自有中继时修改。",
  },
  "mail.microsoft.graphEndpoint": {
    label: "Microsoft Graph 地址",
    description: "Microsoft Graph 端点。仅在使用特定国家或地区的云服务或自有中继时修改。",
  },
} satisfies Record<string, SettingTranslation>;
