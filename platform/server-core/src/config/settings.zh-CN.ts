// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export const workspaceDisplayZhCN = "服务器";

export default {
  "workspace.androidApps": {
    label: "Android 应用",
    description: "打开工作区链接的 Android 应用，每个写作包名加签名证书的 SHA-256 指纹：com.example.workspace@AB:CD:…。",
  },
  "workspace.appleApps": {
    label: "iOS 应用",
    description: "打开工作区链接的 iOS 应用，每个写作团队 ID 加 Bundle ID：ABCDE12345.com.example.workspace。",
  },
  "workspace.auth": {
    label: "登录方式",
    description: "用户的登录方式：local 表示个人工作区，oidc 表示由公司的身份提供方登录的账号，accounts 表示工作区自己保管的账号。",
    options: { "local": "个人工作区", "oidc": "公司登录服务（OIDC）", "accounts": "工作区账号" },
  },
  "workspace.brand.color": {
    label: "品牌颜色",
    description: "组织的颜色，以 #rrggbb 表示。它将成为界面的主色，与它相邻的较浅和较深色阶由它推算得出。如果文字用这种颜色或显示在这种颜色上无法看清，则会被拒绝，并给出测得的对比度（4.5:1，WCAG 2.2）。未设置时，界面保留自身的颜色。",
  },
  "workspace.brand.font": {
    label: "字体",
    description: "界面的字体：default 保留界面自身的字体，system 使用用户设备的字体，serif 使用设备上的衬线字体。字体绝不会从其他网站获取。",
    options: { "default": "界面默认", "serif": "衬线字体", "system": "设备字体" },
  },
  "workspace.brand.imageHeight": {
    label: "品牌图片的高度上限",
    description: "组织可使用的徽标或标记的高度上限，以像素为单位。默认为 132，即 Google Workspace 显示自定义徽标的高度。",
  },
  "workspace.brand.imageKilobytes": {
    label: "品牌图片的大小上限",
    description: "组织可使用的徽标或标记的大小上限，以千字节为单位。默认为 10，即 Microsoft 365 对组织徽标的大小要求；Google Workspace 未公布此数值。",
  },
  "workspace.brand.imageWidth": {
    label: "品牌图片的宽度上限",
    description: "组织可使用的徽标或标记的宽度上限，以像素为单位。默认为 320，即 Google Workspace 显示自定义徽标的宽度。",
  },
  "workspace.brand.sharedLogo": {
    label: "浅色模式通用徽标",
    description: "浏览器标签页、登录页、应用页眉和小图标默认使用此徽标。默认组织的通用徽标对外公开。",
  },
  "workspace.brand.sharedLogoDark": {
    label: "深色模式通用徽标",
    description: "用于深色模式。仅上传一张通用徽标时，深浅模式共用该图。默认组织的通用徽标对外公开。",
  },
  "workspace.brand.logoDark": {
    label: "深色模式徽标",
    description: "深色模式下显示的页眉徽标。未设置时使用普通徽标。",
  },
  "workspace.brand.markDark": {
    label: "深色模式标记",
    description: "深色模式下显示的小标记。未设置时使用普通标记。",
  },
  "workspace.brand.favicon": {
    label: "浏览器标签页图标",
    description: "显示在浏览器标签页中。默认组织的设置也用于公开登录页。",
  },
  "workspace.brand.signInLogo": {
    label: "登录页徽标",
    description: "显示在入口页面。默认组织的设置也用于公开登录页。",
  },
  "workspace.brand.signInLogoDark": {
    label: "深色模式登录页徽标",
    description: "深色模式下显示的入口页徽标。默认组织的设置也用于公开登录页。",
  },
  "workspace.brand.productName": {
    label: "产品名称",
    description: "显示在页面标题和入口页面。默认组织的设置也用于公开登录页。",
  },
  "workspace.brand.logo": {
    label: "徽标",
    description: "组织的徽标，显示在每个页眉中账号的旁边。它是对工作区所保存图片的引用，由 admin.brand.image.set 写入：位图（静态 SVG 上传后转为 PNG），并受下方限制约束。部署无法通过环境变量设置它。",
  },
  "workspace.brand.mark": {
    label: "标记",
    description: "组织的小标记，宽高大致相同，显示在放不下徽标的位置，例如手机上的页眉。保存方式和限制与徽标相同。",
  },
  "workspace.brand.name": {
    label: "品牌名称",
    description: "工作区为组织显示的名称，显示在徽标旁边；没有徽标时显示在徽标的位置。最多 200 个字符。未设置时，工作区只显示自身的名称。",
  },
  "workspace.brand.navigation": {
    label: "导航链接",
    description: "组织添加到应用启动器的链接，按顺序排列，每个链接写成标签、竖线和地址：Intranet|https://intranet.example。地址可以是工作区中的页面（#/…）或 https 地址。最多 12 个，这是工作区自己规定的数量。",
  },
  "workspace.brand.shape": {
    label: "圆角形状",
    description: "边角的绘制方式：default 保留界面自身的样式，soft 让每个边角略带圆角且都不是全圆角，square 不使用圆角。人物头像保持圆形。",
    options: { "default": "界面默认", "soft": "略带圆角", "square": "直角" },
  },
  "workspace.interface.pack": {
    label: "界面包",
    description: "组织全体成员使用的工作区布局与外观（例如 google 或 slack）。不允许在组织层级以下覆盖，确保协作者看到一致的界面结构。",
  },
  "workspace.interface.theme": {
    label: "外观深浅色",
    description: "成员个人的深浅色偏好：system 跟随系统，light 浅色外观，dark 深色外观。",
    options: { "system": "跟随系统", "light": "浅色", "dark": "深色" },
  },
  "workspace.interface.palette": {
    label: "配色方案",
    description: "当前界面包内置的配色方案（例如 blue、slate、emerald、plum）。组织管理员可设置组织默认配色并按需锁定。",
  },
  "workspace.interface.layout": {
    label: "个人界面布局",
    description: "按界面包 ID 区分存储的个人布局偏好 JSON（例如固定到左侧导航栏或从导航栏取消固定的应用）。",
  },
  "workspace.bus": {
    label: "总线",
    description: "单机默认使用内存总线。集群共用 Redis 或兼容的 Valkey 服务，地址以 redis:// 或 rediss:// 开头。多个节点以逗号分隔。地址可能包含密码。",
  },
  "workspace.chatBatchReads": {
    label: "批量处理聊天已读标记",
    description: "在同一个 PostgreSQL 事务中批量处理相互独立的已读标记。此功能处于实验阶段。",
  },
  "workspace.chatWriters": {
    label: "聊天写入进程数",
    description: "网关按会话分配写入的 API 进程数。留空且指定首选节点时使用一个进程，否则沿用普通轮询。",
  },
  "workspace.chatWriterNode": {
    label: "聊天写入首选节点",
    description: "优先处理会话写入的集群节点 ID。节点不可用时，网关会改用其他就绪的 API 进程。",
  },
  "workspace.liveDedicated": {
    label: "独立实时推送进程",
    description: "仅允许独立实时推送进程处理 WebSocket 连接，禁止回退到 API 进程。",
  },
  "workspace.liveDirect": {
    label: "实时定向投递",
    description: "将个人事件和双人消息路由到收件人的通道。请在所有集群进程升级后再开启。",
  },
  "workspace.liveRouter": {
    label: "实时订阅索引",
    description: "可信的 ows_live.wasm 文件路径。留空时由 API 进程直接扫描订阅。",
  },
  "workspace.configFile": {
    label: "部署文件",
    description: "按键名列出设置的 JSON 文件，在环境变量之前读取，环境变量会覆盖它。",
  },
  "workspace.coversUrl": {
    label: "封面服务地址",
    description: "根据已保存的内容绘制文件封面，并为程序绘制图片文件的可选服务。",
  },
  "workspace.coversDebounceSeconds": {
    label: "封面重绘静默秒数",
    description: "持续协同编辑暂停多少秒后在后台重绘已有文件封面（0 到 300 秒，默认 30 秒）。",
  },
  "workspace.data": {
    label: "数据目录",
    description: "服务器存放上传的文件、转换的文件以及（使用 SQLite 时）数据库的位置。",
  },
  "workspace.dataSync.sqliteDirs": {
    label: "SQLite 数据同步目录",
    description: "可选的允许组织和部门 SQLite 数据同步连接打开的目录白名单。始终拒绝访问工作区自身的数据目录。",
  },
  "workspace.database": {
    label: "数据库",
    description: "存放工作区数据的数据库。",
    options: { "sqlite": "SQLite", "postgres": "PostgreSQL" },
  },
  "workspace.ocrPort": {
    label: "本地 OCR 端口",
    description: "可选的 OCR 服务在本机回环地址上监听此端口。",
  },
  "workspace.ocrRegion": {
    label: "本地 OCR 区域",
    description: "本地服务处理上传图片和扫描页所在的区域。",
  },
  "workspace.searchEngine": {
    label: "关键词搜索",
    description: "使用内置 Tantivy 索引、直接搜索工作区数据库或将查询发送到独立搜索节点。",
    options: { "tantivy": "内置 Tantivy 索引", "database": "工作区数据库", "replicas": "独立搜索节点" },
  },
  "workspace.databaseFailoverWait": {
    label: "故障切换等待时间",
    description: "PostgreSQL 主库故障切换期间，一次调用等待主库的时长（秒），超时后作为可重试的调用被拒绝。",
  },
  "workspace.databasePool": {
    label: "PostgreSQL 连接数",
    description: "每个进程最多保持的 PostgreSQL 连接数。",
  },
  "workspace.databaseReplicaUrl": {
    label: "PostgreSQL 只读副本地址",
    description: "PostgreSQL 数据库的只读副本，用于报表及其他可以稍有延迟的读取。其中包含密码。",
  },
  "workspace.databaseUrl": {
    label: "PostgreSQL 地址",
    description: "PostgreSQL 数据库的地址，其中包含密码。",
  },
  "workspace.feedbackIssueToken": {
    label: "产品反馈 Webhook 令牌",
    description: "向 WORKSPACE_FEEDBACK_ISSUE_URL 同步产品反馈时可选附带的 Bearer 令牌。绝不会写入日志或返回给客户端。",
  },
  "workspace.feedbackIssueUrl": {
    label: "产品反馈 Webhook 地址",
    description: "可选的 HTTP 或 HTTPS Webhook 地址，用于接收脱敏后的产品反馈摘要。即使未设置，所有反馈仍会保存在本地数据库中。",
  },
  "workspace.drainSeconds": {
    label: "排空时间",
    description: "进程被要求停止时，让正在处理的请求和任务完成的时长（秒），之后把剩余任务交还给其他 worker。",
  },
  "workspace.embedOrigins": {
    label: "嵌入到门户的来源",
    description: "允许嵌入本组织的文件选择器和编辑器的 HTTPS 来源。仅在本机开发时可使用环回地址的 HTTP 来源。",
  },
  "workspace.events.storageDays": {
    label: "工作活动保留天数",
    description: "控制工作台可回顾的时段和已分发事件的保存时间。缩短后，下次清理会永久删除超期事件，延长后无法恢复已清理的记录。审计日志和订阅回读遵循各自的规则。",
    options: { "30": "30 天", "90": "90 天", "180": "180 天", "365": "365 天" },
  },
  "workspace.events.retentionDays": {
    label: "可回读事件的天数",
    description: "应用或管理员可以从游标回读组织事件的天数，用于补读订阅错过的内容。",
  },
  "workspace.gateway.tlsCertificate": {
    label: "网关证书",
    description: "网关提供 TLS 所用证书的 PEM 文件。没有证书及其密钥时，在提供 TLS 的组件后面使用纯 HTTP。",
  },
  "workspace.gateway.tlsKey": {
    label: "网关密钥",
    description: "网关私钥的 PEM 文件。",
  },
  "workspace.journal": {
    label: "撤销记录日志",
    description: "每次撤销及其审计记录都会在发生时同时写入本机之外的位置：另一卷上的目录、syslog://host:514 或 s3://bucket/prefix。恢复时会重新应用其中比备份更新的内容。企业部署必须设置。",
  },
  "workspace.log": {
    label: "日志格式",
    description: "服务器写日志的方式：text 为便于人阅读的文本行；json 为每行一个对象，含时间、级别、消息、机器、角色和请求 ID，供日志收集器读取。",
    options: { "text": "文本", "json": "JSON" },
  },
  "workspace.logLevel": {
    label: "日志级别",
    description: "日志保留的最低重要程度：error、warn、info 或 debug。",
    options: { "error": "错误", "warn": "警告", "info": "信息", "debug": "调试" },
  },
  "workspace.mailBackupDir": {
    label: "邮件归档目录",
    description: "可选的邮件归档或备份目录，会在在线备份时一并纳入并在恢复时随工作区数据恢复。",
  },
  "workspace.mcpAdministration": {
    label: "通过 MCP 管理",
    description: "被授予管理权限的应用能否通过 MCP 管理组织：更改组织的设置、成员以及应用可以做什么。关闭时，管理功能完全不向 MCP 客户端提供。",
  },
  "workspace.metrics": {
    label: "Prometheus 指标",
    description: "此进程在 /metrics 上响应 Prometheus 的位置：独立监听器的 host:port，例如 127.0.0.1:9464，入口不会到达它。默认关闭。",
  },
  "workspace.modelProxies": {
    label: "模型代理配置",
    description: "批准的模型代理名称及对应 HTTP、HTTPS 或 SOCKS5 地址的 JSON 映射。凭据仅保留在服务器。",
  },
  "workspace.metricsToken": {
    label: "指标令牌",
    description: "Prometheus 读取指标时作为 bearer 携带的令牌。未设置时，任何能访问该监听器的人都能读取。",
  },
  "workspace.modules": {
    label: "模块",
    description: "此服务器加载的模块；不设置则全部加载，none 表示一个都不加载。",
  },
  "workspace.nativeMail.clamavAddr": {
    label: "ClamAV 地址",
    description: "供 `open-workspace-mail` 使用的可选 ClamAV 辅助服务 TCP 或套接字地址。",
  },
  "workspace.nativeMail.endpoint": {
    label: "原生邮件服务地址",
    description: "工作区连接 `open-workspace-mail` 的地址（`unix:///...`、`http://...` 或 `https://...`）。",
  },
  "workspace.nativeMail.engine": {
    label: "邮件引擎",
    description: "自托管邮件引擎：`native`（`open-workspace-mail`）。",
    options: {
      native: "原生引擎",
    },
  },
  "workspace.nativeMail.gatewayUrl": {
    label: "原生邮件网关回调地址",
    description: "`open-workspace-mail` 回调 `/internal/mail-gateway/v1/*` 时使用的基础 URL。",
  },
  "workspace.nativeMail.imapBind": {
    label: "邮件 IMAP 监听地址",
    description: "`open-workspace-mail` 监听 IMAP 连接的地址。",
  },
  "workspace.nativeMail.internalSecret": {
    label: "原生邮件内部密钥",
    description: "API 服务器与 `open-workspace-mail` 之间使用的共享 Bearer 密钥。",
  },
  "workspace.nativeMail.proxyProtocol": {
    label: "邮件 PROXY 协议",
    description: "`open-workspace-mail` 的外部监听器是否期待 HAProxy PROXY 协议标头。",
  },
  "workspace.nativeMail.rspamdFailMode": {
    label: "Rspamd 失败策略",
    description: "可选的 Rspamd 辅助服务不可达时的处理策略。",
    options: {
      open: "放行",
      closed: "拒绝",
    },
  },
  "workspace.nativeMail.rspamdUrl": {
    label: "Rspamd 地址",
    description: "供 `open-workspace-mail` 使用的可选 Rspamd 辅助服务 URL。",
  },
  "workspace.nativeMail.smtpBind": {
    label: "邮件 SMTP 监听地址",
    description: "`open-workspace-mail` 监听入站 SMTP 的地址。",
  },
  "workspace.nativeMail.submissionBind": {
    label: "邮件 Submission 监听地址",
    description: "`open-workspace-mail` 监听认证后 SMTP 发信提交的地址。",
  },
  "workspace.nativeMail.testPeerAddr": {
    label: "邮件测试对端地址",
    description: "仅在测试模式下用于模拟外部投递的回环对端覆盖地址。",
  },
  "workspace.nativeMail.tlsCert": {
    label: "邮件 TLS 证书",
    description: "`open-workspace-mail` 监听器使用的 PEM 格式 TLS 证书路径。",
  },
  "workspace.nativeMail.tlsKey": {
    label: "邮件 TLS 私钥",
    description: "`open-workspace-mail` 监听器使用的 PEM 格式 TLS 私钥路径。",
  },
  "workspace.oidc.clientId": {
    label: "客户端 ID",
    description: "工作区在身份提供方处的 ID。",
  },
  "workspace.oidc.clientSecret": {
    label: "客户端密钥",
    description: "工作区在身份提供方处的密钥。",
  },
  "workspace.oidc.domains": {
    label: "允许的域名",
    description: "只允许这些域名下、地址已验证的用户登录。",
  },
  "workspace.oidc.issuer": {
    label: "OpenID Connect 身份提供方",
    description: "用户登录所用的身份提供方。",
  },
  "workspace.oidc.name": {
    label: "身份提供方名称",
    description: "登录按钮上显示的身份提供方名称。",
  },
  "workspace.renderPage": {
    label: "渲染页面",
    description: "绘制文件封面的已构建页面。",
  },
  "workspace.requestLifeDays": {
    label: "申请的有效期",
    description: "一项关于授权、确认、访问权限或例外的申请等待其决定人的天数，到期后会转给下一批决定人或失效。这是申请本身的期限，与所申请内容的有效时长无关（AGP-032）。",
  },
  "workspace.roles": {
    label: "角色",
    description: "此进程运行的内容：api、collab 和 worker 的任意组合，或单独的 gateway、live 或 search。未设置时，使用机器加入集群时的角色，或全部三项。ows start --roles 会设置它。",
  },
  "workspace.s3.accessKeyId": {
    label: "访问密钥 ID",
    description: "用于访问对象存储的密钥 ID。留空时使用 AWS 的默认凭据。",
  },
  "workspace.s3.bucket": {
    label: "存储桶",
    description: "用于存放文件内容的现有存储桶。",
  },
  "workspace.s3.endpoint": {
    label: "对象存储地址",
    description: "S3 兼容服务的地址。使用 Amazon S3 时留空。",
  },
  "workspace.s3.pathStyle": {
    label: "在路径中指定存储桶",
    description: "将存储桶名称放在 URL 路径中。指定对象存储地址时默认启用。",
  },
  "workspace.s3.prefix": {
    label: "对象键前缀",
    description: "为工作区写入的每个对象键添加此前缀，方便多个工作区共用一个存储桶。",
  },
  "workspace.s3.region": {
    label: "存储桶区域",
    description: "存储桶所在的区域。",
  },
  "workspace.s3.secretAccessKey": {
    label: "访问密钥",
    description: "与访问密钥 ID 配对的密钥。",
  },
  "workspace.secretKey": {
    label: "密钥",
    description: "用于封存密钥的密钥，Base64 编码的 32 字节。不设置时，服务器会在数据目录中保存一个。",
  },
  "workspace.service.lanHttps": {
    label: "局域网 HTTPS",
    description: "让已安装的系统服务使用已配置的局域网 IPv4 地址提供 HTTPS。",
  },
  "workspace.servicesOff": {
    label: "已关闭的服务",
    description: "组织成员不能使用的服务，按模块 ID 填写，例如 chat。它们的功能会被拒绝，它们的应用会从应用启动器中移除，它们的任务会停止。其他所有服务都依赖的服务不能关闭；管理控制台的概览会标明是哪些。",
  },
  "workspace.startPage": {
    label: "起始页",
    description: "成员登录后进入的页面：应用 ID（如 drive、chat、mail、calendar、tasks、meet 或 sites），或填写 company 表示公司主页。留空时保持默认（若已指定并发布公司主页且开启了 sites.home.landing，则进入公司主页，否则进入云盘）。",
  },
  "workspace.startPage.personal": {
    label: "允许成员自行选择起始页",
    description: "是否允许成员在“设置 › 通用”中自行选择起始页。关闭时，所有成员都遵循组织或群组的起始页设置。",
  },
  "workspace.storage": {
    label: "文件存储",
    description: "文件内容存放在本机数据目录或多台服务器共享的 S3 兼容对象存储中。",
    options: { "local": "本地存储", "s3": "S3 对象存储" },
  },
  "workspace.testing": {
    label: "测试",
    description: "加入端到端测试所需的功能。其他情况下切勿设置。",
  },
  "workspace.trustedProxies": {
    label: "受信任的代理",
    description: "本服务器在检查加密连接时信任其 X-Forwarded-Proto 标头的反向代理 IP 地址或 CIDR 范围，例如 127.0.0.1 或 10.0.0.0/8。留空时不信任任何转发标头。",
  },
  "workspace.url": {
    label: "地址",
    description: "用户打开工作区所用的地址。",
  },
  "workspace.webRoot": {
    label: "页面",
    description: "服务器提供给浏览器的已构建页面。不设置时，服务器只提供 API。",
  },
  "workspace.webhooks.privateAddresses": {
    label: "投递到私有网络",
    description: "外部订阅和回调能否投递到私有网络上的地址（10.0.0.0/8、172.16.0.0/12、192.168.0.0/16、fc00::/7），供公司网络内的接收方使用。关闭时只投递到公网地址。环回地址和链路本地地址（云元数据服务所在之处）始终不会投递。",
  },
  "workspace.worker": {
    label: "后台处理程序",
    description: "此进程是否传递事件并运行任务：embedded 与 API 同在一个进程，off 只运行 API，only 只运行后台处理程序。多个进程共用这些队列。",
    options: { "embedded": "与 API 同进程运行", "off": "仅运行 API", "only": "仅运行后台处理程序" },
  },
  "workspace.workerInterval": {
    label: "后台处理间隔",
    description: "后台处理程序在没有收到通知时查找工作的间隔，以毫秒计。",
  },
} satisfies Record<string, SettingTranslation>;
