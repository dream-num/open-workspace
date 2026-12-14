// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "chat.agents.allowed": {
    label: "聊天室智能体",
    description: "允许聊天室管理员委任专属智能体、个人智能体或已获授权的组织智能体。关闭后暂停现有智能体并保留设置。",
  },
  "chat.provider": {
    label: "Chat 存储后端",
    description: "选择 Chat 消息内容和语音录音的存储方式：auto（默认）在配置了 chat.matrix.url 时使用 Matrix，否则使用内置工作区数据库（SQLite/PostgreSQL）；builtin 强制使用内置数据库；matrix 要求外部 Matrix 服务器（Tuwunel）；none 禁用此组织的 Chat。",
  },
  "chat.matrix.url": {
    label: "可选 Matrix 消息服务器",
    description: "可选的组织 Matrix 服务器（Tuwunel）地址，仅由工作区服务端访问。留空则默认使用内置 Chat；与 chat.matrix.jwtKey 一同配置后将替代内置 Chat。",
  },
  "chat.agents.inactiveDays": {
    label: "判定聊天室成员长期未活跃的天数",
    description: "成员超过此天数既未阅读也未发言时，聊天室智能体会向管理员提议审核：默认 90 天。智能体不会自行移除成员。",
  },
  "chat.agents.welcomeBatchSeconds": {
    label: "聊天室智能体合并欢迎新成员的时间窗口（秒）",
    description: "在此秒数内加入同一聊天室的新成员会合并在一条包含聊天室规则的欢迎消息中：默认 600 秒（10 分钟）。",
  },
  "chat.historyDefault": {
    label: "默认会话历史记录",
    description: "新建聊天室和会话时默认开启还是关闭历史记录。",
  },
  "chat.historyDefaultLocked": {
    label: "锁定会话历史记录设置",
    description: "开启后，成员和聊天室管理员无法在单个会话中更改历史记录开关。",
  },
  "chat.historyToggleAllowedBy": {
    label: "允许谁更改会话历史记录",
    description: "当未锁定历史记录时，控制谁可以开启或关闭单个会话的历史记录：participants（聊天室管理员、私聊/群聊参与者或组织管理员）、managers（聊天室管理员或组织管理员）或 admins（仅限组织管理员）。",
  },
  "chat.historyOffExpiryHours": {
    label: "关闭历史记录后的消息过期时间（小时）",
    description: "在会话历史记录关闭期间发送的普通消息自动过期的小时数（1 至 168，默认 24 小时，参考 Google Chat）。",
  },
  "chat.messageExpiryDays": {
    label: "组织消息自动过期天数",
    description: "组织聊天消息通过保留策略端口自动过期的天数（0 表示关闭）。有效的法律保全和保留规则始终会保护消息不被删除。",
  },
  "chat.emojiUploads": {
    label: "允许成员上传表情",
    description: "成员可以为组织上传自定义聊天表情。管理员始终可以上传。",
  },
  "chat.emojiReview": {
    label: "审核成员上传的表情",
    description: "成员新上传的表情需要管理员审核通过后，才能在消息和回应中使用。",
  },
  "chat.autoAcceptInvitations": {
    label: "自动接受聊天邀请",
    description: "开启时，受邀加入内部聊天室或私聊的组织成员会自动加入；关闭时，邀请会进入待处理队列，需成员手动接受或拒绝。",
  },
  "chat.externalMessaging": {
    label: "外部消息策略",
    description: "控制与外部成员（组织访客）的私聊和群聊：off 禁止全部外部消息，trusted_domains 仅允许受信任合作伙伴域的访客，anyone 允许所有已准入访客。",
  },
  "chat.externalSpaces": {
    label: "外部聊天室策略",
    description: "控制包含外部成员的聊天室：off 禁止创建外部聊天室或添加外部成员，trusted_domains 仅允许受信任合作伙伴域的访客，anyone 允许所有已准入访客。",
  },
  "chat.fileSharing": {
    label: "会话中的文件共享限制",
    description: "控制在聊天会话中发送、上传或授权云端硬盘文件：all 允许所有会话，internal_only 禁止在包含外部成员的会话中共享文件，off 在所有聊天会话中禁用文件共享。",
  },
  "chat.externalFileSharing": {
    label: "允许在外部会话中共享文件",
    description: "关闭后，无法在包含外部成员或允许访客的聊天会话中附加、上传或授权文件。",
  },
  "chat.thirdPartyApps": {
    label: "第三方聊天应用管控",
    description: "控制聊天室和会话中的第三方聊天应用和连接器：allowed 允许已批准应用，trusted_only 仅允许管理员信任的应用，off 禁用第三方聊天应用。",
  },
  "chat.thirdPartyApps.allowlist": {
    label: "受信任的第三方聊天应用列表",
    description: "当 chat.thirdPartyApps 设为 trusted_only 时明确允许在聊天中使用的连接器和第三方应用 ID 列表。",
  },
  "chat.messageTakeBack": {
    label: "消息撤回/删除模式",
    description: "作者收回已发消息的方式：remove（默认）不限时删除消息，recall 在限时内撤回并保留撤回提示。",
  },
  "chat.recallWindowMinutes": {
    label: "消息撤回时限（分钟）",
    description: "启用撤回模式后，作者发送消息后允许撤回的分钟数（2 至 10080，默认 1440 即 24 小时）。",
  },
  "chat.recallReedit": {
    label: "允许撤回后重新编辑",
    description: "是否允许作者在撤回文字消息后的短时间内将原文重新载入输入框进行编辑。",
  },
  "chat.recallReeditMinutes": {
    label: "撤回后重新编辑时限（分钟）",
    description: "撤回文字消息后客户端提供重新编辑的分钟数（1 至 60，默认 5 分钟）。",
  },
  "chat.messageEditEnabled": {
    label: "允许作者编辑已发送消息",
    description: "是否允许作者在发送后编辑自己的普通消息（默认开启）。",
  },
  "chat.messageEditWindowMinutes": {
    label: "消息编辑时限（分钟）",
    description: "作者发送普通消息后允许编辑的分钟数（0 表示不限时，最高 10080 即 7 天）。",
  },
  "chat.messageDeleteEnabled": {
    label: "允许作者删除已发送消息",
    description: "是否允许作者在发送后删除或移除自己的普通消息（默认开启）。聊天室管理员与组织管理员不受时限约束。",
  },
  "chat.messageDeleteWindowMinutes": {
    label: "消息删除时限（分钟）",
    description: "作者发送普通消息后允许删除或移除的分钟数（0 表示不限时，最高 10080 即 7 天）。聊天室管理员与组织管理员不受时限约束。",
  },
  "chat.ephemeral.enabled": {
    label: "阅后即焚会话",
    description: "是否允许成员在普通私聊之外发起独立的一对一阅后即焚纯文本会话。默认关闭。",
  },
  "chat.ephemeral.minReadSeconds": {
    label: "最短已读销毁时长（秒）",
    description: "阅后即焚会话允许设置的已读后最短销毁秒数（5 至 604800，默认 5 秒）。",
  },
  "chat.ephemeral.maxReadSeconds": {
    label: "最长已读销毁时长（秒）",
    description: "阅后即焚会话允许设置的已读后最长销毁秒数（5 至 2592000，默认 604800 即 7 天）。",
  },
  "chat.ephemeral.defaultReadSeconds": {
    label: "默认已读销毁时长（秒）",
    description: "新建阅后即焚会话时默认的已读后销毁秒数（5 至 2592000，默认 30 秒）。",
  },
  "chat.ephemeral.minUnreadSeconds": {
    label: "最短未读保留时长（秒）",
    description: "阅后即焚会话允许设置的未读消息最短保留秒数（60 至 2592000，默认 300 即 5 分钟）。",
  },
  "chat.ephemeral.maxUnreadSeconds": {
    label: "最长未读保留时长（秒）",
    description: "阅后即焚会话允许设置的未读消息最长保留秒数（60 至 2592000，默认 604800 即 7 天）。",
  },
  "chat.ephemeral.defaultUnreadSeconds": {
    label: "默认未读保留时长（秒）",
    description: "新建阅后即焚会话时默认的未读消息保留秒数（60 至 2592000，默认 86400 即 24 小时）。",
  },
  "chat.linkCards.workspace": {
    label: "工作区链接卡片",
    description: "是否在聊天中将识别到的工作区文件和资源链接展示为按权限解析的富卡片。",
  },
  "chat.readReceipts": {
    label: "已读回执",
    description: "由个人选择是否发送已读回执，或在整个组织强制开启或关闭。",
  },
  "chat.linkPreviews.outside": {
    label: "外部链接预览",
    description: "是否为外部 https 链接由服务端为发送者抓取预览卡片，并将图片转存至工作区对象存储，使阅读者绝不直接访问外部站点。",
  },
  "chat.linkPreviews.withGuests": {
    label: "含访客会话中的外部链接预览",
    description: "关闭后，在包含外部访客或允许外部成员的聊天会话中不生成外部链接预览。",
  },
  "chat.linkPreviews.blockedDomains": {
    label: "禁止预览的外部域名",
    description: "禁止聊天服务端抓取外部链接预览的域名列表（包含其子域名）。",
  },
  "chat.linkPreviews.allowedDomains": {
    label: "允许预览的外部域名",
    description: "可选的外部链接预览域名白名单；留空则允许除禁用列表以外的所有公开 https 域名。",
  },
  "chat.screenshots.enabled": {
    label: "输入框截图",
    description: "输入框是否提供“截图”：成员选择标签页、窗口或屏幕，对截到的图片裁剪和标注后添加到消息中。图片和粘贴的图片一样，保存在发送者的云端硬盘里。默认开启。Google Chat 没有这个按钮，这里沿用大家熟悉的聊天工具的做法。",
  },
  "chat.screenRecording.enabled": {
    label: "输入框录屏",
    description: "输入框是否提供“录屏”：成员录制标签页、窗口或屏幕，可选择同时录下自己的讲解，然后把视频添加到消息中。成员在通话中时不提供录屏，会议自己的录制会告知所有参会者。默认开启。",
  },
  "chat.screenRecording.maxSeconds": {
    label: "录屏最长时长（秒）",
    description: "输入框录屏的最长时长，单位为秒（10 到 1800）。默认 180 秒，与 Google Chat 录制消息的三分钟一致；上限为 Google Vids 录屏工具的 30 分钟。",
  },
  "chat.videoMessages.enabled": {
    label: "视频消息",
    description: "输入框的录制菜单是否提供“视频消息”：成员录制自己的摄像头和麦克风，回看后可以重录或发送。视频和其他上传一样，保存在发送者的 Drive 中。默认开启，与 Google Chat 一致。"
  },
  "chat.videoMessage.maxSeconds": {
    label: "视频消息最长时长（秒）",
    description: "视频消息的最长时长，单位为秒（10 到 180）。默认值和上限都是 Google Chat 的三分钟。"
  },
  "chat.linkPreviews.cacheMinutes": {
    label: "外部链接预览缓存时长（分钟）",
    description: "每个组织缓存已抓取外部链接预览的分钟数；设为 0 表示禁用缓存（默认 60 分钟）。",
  },
  "chat.linkPreviews.personal": {
    label: "预览我发送的外部链接",
    description: "个人偏好设置：关闭后，你发送的外部 https 链接保持为普通链接，不附带预览卡片。",
  },
  "chat.notificationPauseMinutes": { label: "会话通知暂停时长", description: "暂停单个会话通知时可选的时长，以分钟为单位。" },
  "chat.quickReactions": {
    label: "快捷回应表情",
    description: "消息悬浮工具栏上显示的最近使用的 3 个表情，未满 3 个时由默认表情补足。",
  },
} satisfies Record<string, SettingTranslation>;
