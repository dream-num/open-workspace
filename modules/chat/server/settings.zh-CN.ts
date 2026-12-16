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
    options: { "auto": "自动选择", "builtin": "内置数据库", "matrix": "Matrix", "none": "停用聊天" },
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
    options: { "on": "开启", "off": "关闭" },
  },
  "chat.historyDefaultLocked": {
    label: "锁定会话历史记录设置",
    description: "开启后，成员和聊天室管理员无法在单个会话中更改历史记录开关。",
  },
  "chat.historyToggleAllowedBy": {
    label: "允许谁更改会话历史记录",
    description: "当未锁定历史记录时，控制谁可以开启或关闭单个会话的历史记录：participants（聊天室管理员、私聊/群聊参与者或组织管理员）、managers（聊天室管理员或组织管理员）或 admins（仅限组织管理员）。",
    options: { "participants": "参与者", "managers": "管理者", "admins": "管理员" },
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
    options: { "off": "关闭", "trusted_domains": "仅限受信任的网域", "anyone": "任何人" },
  },
  "chat.externalSpaces": {
    label: "外部聊天室策略",
    description: "控制包含外部成员的聊天室：off 禁止创建外部聊天室或添加外部成员，trusted_domains 仅允许受信任合作伙伴域的访客，anyone 允许所有已准入访客。",
    options: { "off": "关闭", "trusted_domains": "仅限受信任的网域", "anyone": "任何人" },
  },
  "chat.fileSharing": {
    label: "会话中的文件共享限制",
    description: "控制在聊天会话中发送、上传或授权云端硬盘文件：all 允许所有会话，internal_only 禁止在包含外部成员的会话中共享文件，off 在所有聊天会话中禁用文件共享。",
    options: { "off": "关闭", "internal_only": "仅限内部会话", "all": "所有会话" },
  },
  "chat.externalFileSharing": {
    label: "允许在外部会话中共享文件",
    description: "关闭后，无法在包含外部成员或允许访客的聊天会话中附加、上传或授权文件。",
  },
  "chat.thirdPartyApps": {
    label: "第三方聊天应用管控",
    description: "控制聊天室和会话中的第三方聊天应用和连接器：allowed 允许已批准应用，trusted_only 仅允许管理员信任的应用，off 禁用第三方聊天应用。",
    options: { "off": "关闭", "trusted_only": "仅限受信任的应用", "allowed": "允许使用" },
  },
  "chat.thirdPartyApps.allowlist": {
    label: "受信任的第三方聊天应用列表",
    description: "当 chat.thirdPartyApps 设为 trusted_only 时明确允许在聊天中使用的连接器和第三方应用 ID 列表。",
  },
  "chat.messageTakeBack": {
    label: "消息撤回/删除模式",
    description: "作者收回已发消息的方式：remove（默认）不限时删除消息，recall 在限时内撤回并保留撤回提示。",
    options: { "remove": "删除消息", "recall": "限时撤回" },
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
    options: { "personal": "由个人选择", "on": "强制开启", "off": "强制关闭" },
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
  "chat.notificationPauseMinutes": { label: "聊天免打扰时长", description: "暂停所有聊天通知时可选的预设时长，以分钟为单位。" },
  "chat.quickReactions": {
    label: "快捷回应表情",
    description: "消息悬浮工具栏上显示的最近使用的 3 个表情，未满 3 个时由默认表情补足。",
  },
  "chat.matrix.jwtKey": {
    label: "消息服务器密钥",
    description: "消息服务器用于验证工作区登录的 [global.jwt] 密钥。用户无需直接登录消息服务器。",
  },
  "chat.matrix.jwtIssuer": {
    label: "登录签发者",
    description: "消息服务器在工作区登录凭据中要求的签发者，对应 [global.jwt] 的 issuer。",
  },
  "chat.matrix.jwtAudience": {
    label: "登录受众",
    description: "消息服务器在工作区登录凭据中要求的受众，对应 [global.jwt] 的 audience。",
  },
  "chat.guests.allowed": {
    label: "允许访客使用聊天",
    description: "默认开启。关闭后，所有访客立即失去聊天访问权限，成员仍保留原有会话。",
  },
  "chat.guests.whoMayAdd": {
    label: "谁可以添加访客",
    description: "在允许访客的聊天室中，可禁止添加访客、仅允许管理员添加或允许所有成员添加。默认允许所有成员添加。",
    options: { none: "禁止添加", managers: "仅管理员", members: "所有成员" },
  },
  "chat.guests.domains": {
    label: "访客网域",
    description: "允许添加访客的邮箱网域，例如 partner.example。留空时允许组织认可的所有访客网域。",
  },
  "chat.guests.directMessages": {
    label: "访客发起私聊",
    description: "允许访客向组织成员发起私聊。",
  },
  "chat.guests.createSpaces": {
    label: "访客创建聊天室",
    description: "允许访客创建自己的聊天室。默认关闭。",
  },
  "chat.guests.fileRole": {
    label: "访客对共享文件的最高权限",
    description: "向会话共享文件时，参与会话的访客最多可获得此权限。",
    options: { viewer: "查看者", commenter: "评论者", editor: "编辑者" },
  },
  "chat.history.mode": {
    label: "新成员可见的历史消息",
    description: "添加到群聊或聊天室的新成员默认可查看的历史消息范围。添加者可在未锁定时另选范围。",
    options: { none: "不显示", last: "最近的消息", all: "全部消息" },
  },
  "chat.history.count": {
    label: "向新成员显示的历史消息数",
    description: "选择显示最近的消息时，默认向新成员提供的历史消息条数。",
  },
  "chat.history.maxCount": {
    label: "新成员可见的历史消息数上限",
    description: "选择显示最近的消息时，可向新成员提供的历史消息条数上限。",
  },
  "chat.history.locked": {
    label: "锁定新成员的历史消息范围",
    description: "开启后，添加成员时必须使用此处设定的范围，不能另选。",
  },
  "chat.history.guestMode": {
    label: "访客可见的历史消息",
    description: "访客加入聊天室后可查看的历史消息范围。默认不显示历史消息。",
    options: { none: "不显示", last: "最近的消息", all: "全部消息" },
  },
  "chat.history.guestCount": {
    label: "向访客显示的历史消息数",
    description: "选择显示最近的消息时，默认向访客提供的历史消息条数。",
  },
  "chat.history.guestMaxCount": {
    label: "访客可见的历史消息数上限",
    description: "添加访客时，最多可向其提供的历史消息条数。",
  },
  "chat.history.guestLocked": {
    label: "锁定访客的历史消息范围",
    description: "开启后，添加访客时必须使用此处设定的范围，不能另选。",
  },
  "chat.retention.directDays": {
    label: "私聊和群聊消息保留天数",
    description: "超过保留期限后，所有人的相应消息都会被删除。设为 0 表示永久保留。",
  },
  "chat.retention.spaceDays": {
    label: "聊天室消息保留天数",
    description: "超过保留期限后，所有人的相应聊天室消息都会被删除。设为 0 表示永久保留。",
  },
  "chat.messages.perMinute": {
    label: "每分钟消息数",
    description: "每人每分钟可发送的消息数，默认为 60 条。",
  },
  "chat.forward.outsideScope": {
    label: "允许向外部转发的会话",
    description: "可允许所有会话、仅允许与所选部门明确关联的群聊和聊天室，或禁止全部会话向外部转发。",
    options: { none: "禁止转发", groups: "指定部门的会话", all: "所有会话" },
  },
  "chat.forward.allowedDepartments": {
    label: "允许向外部转发的部门",
    description: "填写组织群组 ID。仅允许所选部门时，与这些群组明确关联的会话可以向外部转发。留空表示全部禁止。",
  },
  "chat.forward.roomsWithGuests": {
    label: "允许从有访客的会话向外部转发",
    description: "关闭后，成员也无法从当前有访客的会话向外部转发。访客始终无法向外部转发。",
  },
  "chat.forward.allowedDestinations": {
    label: "各会话允许转发到的外部目标",
    description: "每项为包含来源 ID 和目标 ID 两个字符串的 JSON 数组。留空表示全部禁止。星号表示受众政策允许的所有已配置目标。",
  },
  "chat.forward.copyTargets": {
    label: "允许接收文件副本的外部目标",
    description: "填写允许的工作区目标 ID，或用 * 表示所有已配置目标。留空时只转发受保护的云端硬盘链接。",
  },
  "chat.forward.maxCopyBytes": {
    label: "转发文件副本的大小上限（字节）",
    description: "设为正数以允许向所选目标转发限额内的文件副本。设为 0 时只转发链接。",
  },
  "chat.voiceMessages": {
    label: "语音消息",
    description: "允许发送语音消息。录音随消息保存，为此用途选择语音模型后，转写内容会作为消息正文。",
  },
  "chat.agents.managedMode": {
    label: "聊天室智能体托管模式",
    description: "允许聊天室管理员开启托管模式，让智能体在未被提及时主动回答和执行任务。关闭后需先提及智能体。",
  },
  "chat.agents.waitSeconds": {
    label: "智能体主动回答前的等待时间（秒）",
    description: "托管模式下，智能体先等待成员回答问题，再主动回复。",
  },
  "chat.agents.perHour": {
    label: "智能体每小时主动发言上限",
    description: "智能体每小时在同一聊天室中未被提及时可发送的消息数。达到上限后暂停主动发言。",
  },
  "chat.agents.perDay": {
    label: "智能体每天主动发言上限",
    description: "智能体每天在同一聊天室中未被提及时可发送的消息数。",
  },
  "chat.agents.perThread": {
    label: "智能体在同一话题中的主动回复上限",
    description: "在有人再次发言前，智能体可在同一话题中主动回复的次数。",
  },
  "chat.agents.digestTime": {
    label: "聊天室摘要生成时间",
    description: "按组织时区填写每日或每周摘要的生成时间，格式为 HH:MM。",
  },
  "chat.agents.digestWeekday": {
    label: "聊天室周摘要生成日",
    description: "1 表示周一，7 表示周日。默认为每周的第一个工作日。",
  },
  "chat.agents.quietDays": {
    label: "话题自动结束前的静默天数",
    description: "长话题连续多少天无人回复后视为结束，由托管模式下的智能体发布结论。",
  },
  "chat.agents.quietReplies": {
    label: "话题自动结束所需的回复数",
    description: "达到此回复条数的话题才会在长时间无人回复后自动结束。",
  },
  "chat.agents.todoWeeklyTime": {
    label: "聊天室每周待办清单发布时间",
    description: "按组织时区填写智能体发布每周未完成事项清单的时间，格式为 HH:MM。",
  },
  "chat.agents.todoWeeklyWeekday": {
    label: "聊天室每周待办清单发布日",
    description: "1 表示周一，7 表示周日。默认为每周的第一个工作日。",
  },
  "chat.agents.todoDueDayTime": {
    label: "待办到期当天的提醒时间",
    description: "对于只指定到期日期的聊天室待办，按组织时区填写当天的提醒时间，格式为 HH:MM。",
  },
  "chat.notifications.text": {
    label: "在通知中显示消息正文",
    description: "关闭后只显示发件人和会话。手机推送始终不包含消息正文。",
  },
} satisfies Record<string, SettingTranslation>;
