// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "copilot.agentExternalActions": {
    label: "智能体在工作区外的操作",
    description: "选择智能体在工作区外执行操作时应遵循的规则：禁止、先询问或允许。",
    options: { "allowed": "允许", "ask": "先询问", "forbidden": "禁止" },
  },
  "copilot.agentSubmitForms": {
    label: "智能体提交表单",
    description: "选择智能体代表用户提交表单答复时的规则：默认先询问（提交前展示内容）、允许或禁止。",
    options: { "allowed": "允许", "ask": "先询问", "forbidden": "禁止" },
  },
  "copilot.agentHearsMeetings": {
    label: "允许智能体收听会议（规则）",
    description: "已委任的智能体是否可以收听实时通话。默认开启，除非上级将其关闭。",
  },
  "copilot.agentHearsWithGuests": {
    label: "有访客时允许智能体收听会议（规则）",
    description: "有访客在场时已委任的智能体是否可以收听实时通话。关闭后，有访客在场时拒绝收听，访客加入时自动停止收听。",
  },
  "copilot.agentHostAdmit": {
    label: "主持智能体：从等候室准入",
    description: "主持智能体从等候室准入参会人的最高权限：从不、先询问主持人，或允许。",
    options: { "ask": "先询问", "free": "允许（由主持人决定）", "never": "从不" },
  },
  "copilot.agentHostAgenda": {
    label: "主持智能体：管理议程与记录",
    description: "主持智能体推进议程、暂存话题、记录决策与未决问题的最高权限：从不、先询问，或允许。",
    options: { "ask": "先询问", "free": "允许（由主持人决定）", "never": "从不" },
  },
  "copilot.agentHostEndCall": {
    label: "主持智能体：结束通话",
    description: "主持智能体结束通话的最高权限：从不、先询问主持人，或允许（需主持人授权）。",
    options: { "ask": "先询问", "free": "允许（由主持人决定）", "never": "从不" },
  },
  "copilot.agentHostLock": {
    label: "主持智能体：锁定会议",
    description: "主持智能体锁定会议或更改发言权限的最高权限：从不、先询问主持人，或允许。",
    options: { "ask": "先询问", "free": "允许（由主持人决定）", "never": "从不" },
  },
  "copilot.agentHostMessage": {
    label: "主持智能体：发言与发送通话消息",
    description: "主持智能体语音发言和在通话聊天中发消息的最高权限：从不、先询问，或允许。",
    options: { "ask": "先询问", "free": "允许（由主持人决定）", "never": "从不" },
  },
  "copilot.agentHostMute": {
    label: "主持智能体：静音与管理举手",
    description: "主持智能体静音参会人及放下举手的最高权限：从不、先询问主持人，或允许。",
    options: { "ask": "先询问", "free": "允许（由主持人决定）", "never": "从不" },
  },
  "copilot.agentHostRecord": {
    label: "主持智能体：开始或停止录制",
    description: "主持智能体开始或停止会议录制的最高权限：从不、先询问主持人，或允许。",
    options: { "ask": "先询问", "free": "允许（由主持人决定）", "never": "从不" },
  },
  "copilot.agentHostRemoveParticipant": {
    label: "主持智能体：移除参会人",
    description: "主持智能体移除参会人的最高权限：从不、先询问主持人，或允许（需主持人授权）。",
    options: { "ask": "先询问", "free": "允许（由主持人决定）", "never": "从不" },
  },
  "copilot.agentOrganizationAgentSpaces": {
    label: "空间智能体：在空间中委任组织智能体",
    description: "空间管理员是否可以将已分配给该空间的组织智能体委任给空间。关闭后，仅可委任个人智能体。",
  },
  "copilot.agentSpaceAdmit": {
    label: "空间智能体：准入加入申请与提议成员",
    description: "空间智能体准入加入申请或提议添加成员的最高权限：从不、先询问管理员，或允许（在空间准入规则内）。",
    options: { "ask": "先询问", "free": "允许（由管理员决定）", "never": "从不" },
  },
  "copilot.agentSpaceAnswer": {
    label: "空间智能体：回答问题与欢迎新成员",
    description: "空间智能体在空间中回答问题和欢迎新成员的最高权限：从不、先询问，或允许。",
    options: { "ask": "先询问", "free": "允许（由管理员决定）", "never": "从不" },
  },
  "copilot.agentSpaceDecisionLog": {
    label: "空间智能体：写入决策记录",
    description: "空间智能体将决策写入空间决策记录的最高权限：从不、先询问管理员，或允许。",
    options: { "ask": "先询问", "free": "允许（由管理员决定）", "never": "从不" },
  },
  "copilot.agentSpaceManagedMode": {
    label: "空间智能体：托管模式",
    description: "空间管理员是否可以开启托管模式，使智能体在未被提及时也能主动工作。关闭后，空间智能体仅在被提及时响应。",
  },
  "copilot.agentSpacePin": {
    label: "空间智能体：置顶与取消置顶消息",
    description: "空间智能体置顶或取消置顶消息的最高权限：从不、先询问管理员，或允许。",
    options: { "ask": "先询问", "free": "允许（由管理员决定）", "never": "从不" },
  },
  "copilot.agentSpaceSummaries": {
    label: "空间智能体：发布摘要与讨论结论",
    description: "空间智能体发布空间摘要与讨论串结论的最高权限：从不、先询问，或允许。",
    options: { "ask": "先询问", "free": "允许（由管理员决定）", "never": "从不" },
  },
  "copilot.agentSpaceTodos": {
    label: "空间智能体：提议与提醒待办",
    description: "空间智能体提议个人待办及发送待办提醒的最高权限：从不、先询问，或允许。",
    options: { "ask": "先询问", "free": "允许（由管理员决定）", "never": "从不" },
  },
  "copilot.agentWakeConcurrency": {
    label: "每组织并发主动唤醒数",
    description: "本组织在 copilot.agents 队列上可同时运行的主动唤醒任务上限（默认 4，最高 64）。当团队采用 1 分钟唤醒频率时可按需提高。",
  },
  "copilot.agentWakeMinMinutes": {
    label: "允许的最短唤醒间隔（分钟）",
    description: "下级范围可选择的最快主动检查间隔（1 至 1440 分钟，默认 10 分钟）。下级范围只能收紧（调大），不可放宽；在组织级别显式配置（如设为 1）后，才允许部门、群组或个人在该下限内提高频率。",
  },
  "copilot.agentWakeMinutes": {
    label: "秘书检查间隔（分钟）",
    description: "个人秘书在工作时段内主动检查的间隔分钟数（1 至 1440 分钟，默认 10 分钟）。下级范围只能选择更低频，除非上级允许。",
  },
  "copilot.agentWakeSchedule": {
    label: "秘书定期检查",
    description: "设置个人秘书在员工工作时段内检查待办的频率。与员工相关的事件也能唤起秘书。",
  },
  "copilot.callBargeInMs": {
    label: "打断智能体所需的说话时长（毫秒）",
    description: "参会者出声持续多久后立即打断主持智能体的发言，避免短暂杂音造成误打断。",
  },
  "copilot.callSpeakingShare": {
    label: "智能体最长发言占比（%）",
    description: "在非演示时段，主持智能体发言时间所占的最高百分比。",
  },
  "copilot.callTurnPauseMs": {
    label: "通话中发言前的停顿（毫秒）",
    description: "有人停止说话后，主持智能体在开始发言前等待的时长（毫秒）。",
  },
  "copilot.callUnpromptedCooldownSeconds": {
    label: "主持智能体主动发言冷却时间（秒）",
    description: "主持智能体在通话中两次主动发言之间的最短间隔秒数。",
  },
  "copilot.callUnpromptedPerHour": {
    label: "主持智能体每小时主动发言次数上限",
    description: "主持智能体在单场通话中每小时最多主动发言的次数。直接点名提问仍会回答。",
  },
  "copilot.maxTurns": {
    label: "每次回答的模型调用次数",
    description: "智能助手回答一个问题时最多调用模型的次数，每次之后执行它请求的工具。默认 10，与 OpenAI Agents SDK 的 max_turns 相同；组织可以调低。",
  },
  "copilot.meetingRecaps": {
    label: "缺席会议要点回顾",
    description: "当你受邀但缺席的会议纪要就绪且你有权阅读时，由你的工作区智能体为你发送私密要点回顾。",
  },
  "copilot.policy": {
    label: "组织对助手的政策",
    description: "组织中每个助手都先于个人设置遵守的说明，任何人的 agent.md 都不能更改：哪些内容需要保密、如何对待客户数据。它同样不授予任何访问权限。",
  },
  "copilot.profile": {
    label: "说明",
    description: "助手的 Markdown 说明，即 agent.md 的正文：为谁工作、如何工作、偏好什么。它不授予任何访问权限，也不开放任何工具。",
  },
  "copilot.profile.language": {
    label: "回答语言",
    description: "助手回答所用的语言，写作语言标签，例如 en-US 或 zh-CN。留空时，用提问的语言回答。",
  },
  "copilot.profile.name": {
    label: "助手名称",
    description: "助手对自己的称呼。组织的设置是默认值；除非组织锁定，个人可以为自己的助手另起名字。",
  },
  "copilot.profile.style": {
    label: "风格",
    description: "助手的写作方式：均衡、简洁、详细、友好或正式。",
    options: { "balanced": "均衡", "concise": "简洁", "detailed": "详细", "friendly": "友好", "formal": "正式" },
  },
  "copilot.readAloud": {
    label: "朗读 Copilot 的回答",
    description: "是否在 Copilot 的每条新回答到达时为使用者朗读，由组织的语音模型朗读，或在允许设备端引擎时由设备自己的声音朗读。除非本人为自己开启，否则保持关闭；回答下方的按钮无论如何都可以朗读那一条回答。",
  },
  "copilot.retentionDays": {
    label: "对话保留天数",
    description: "与智能助手的对话在最后一轮之后保留多久。默认 548 天，即 Google 在个人未另行选择时保留 Gemini 应用活动的 18 个月。",
  },
  "copilot.pendingChanges.ownRequests": {
    label: "个人直接请求的文档修改方式",
    description: "与个人秘书在对话中直接请求的文档修改，默认直接写入主文档并支持一步撤销（direct），或写入工作树等待确认（pending）。下级范围只能更严格。",
    options: { pending: "待确认更改（工作树）", direct: "直接修改并支持一步撤销" },
  },
  "copilot.pendingChanges.autonomous": {
    label: "智能体自主运行的文档修改方式",
    description: "个人秘书或个人工作流对个人文档的自主修改，默认写入工作树等待确认（pending），或在规则允许时直接修改（direct）。外部 MCP/OAuth/浏览器智能体以及共享云端硬盘修改始终进入工作树（pending）。组织以下级别只能更严格。",
    options: { pending: "待确认更改（工作树）", direct: "规则允许时直接修改" },
  },
  "copilot.pendingChanges.detailDeleteCells": {
    label: "强制查看详情的单元格删除阈值",
    description: "待确认更改删除的电子表格单元格数量超过此值时（默认 50），必须先打开详情再确认。下级范围只能调低此阈值。",
  },
  "copilot.pendingChanges.detailDeleteParagraphs": {
    label: "强制查看详情的段落删除阈值",
    description: "待确认更改删除的文档段落数量超过此值时（默认 10），必须先打开详情再确认。下级范围只能调低此阈值。",
  },
  "copilot.personalSkills": {
    label: "成员自建技能",
    description: "是否允许成员在智能助手与工作流“询问”步骤中使用自己编写的智能体技能。关闭后，个人技能仍保留在云端硬盘中但不会生效；组织发布的技能不受影响。",
  },
  "copilot.agentAutonomy": {
    label: "智能体自主权限",
    description: "可选择仅提建议、自动执行只影响本人的操作，或按个人规则执行涉及他人的操作。上级可限制选择范围或锁定设置。默认只自动执行影响本人的操作。",
    options: { suggest: "仅提建议", forMe: "只为我执行", forMeAndOthers: "也可为他人执行" },
  },
  "copilot.agentProactive": {
    label: "智能体主动工作",
    description: "允许智能体按计划或由事件触发主动工作，也可在智能助手中回答问题。上级未关闭时默认开启。",
  },
  "copilot.agentMemory": {
    label: "智能体记忆",
    description: "允许智能体记录本人的工作和偏好。本人可查看、更正和清除记录。",
  },
  "copilot.agentReadActions": {
    label: "智能体读取权限",
    description: "设置智能体能否执行只读取数据的操作。",
    options: { forbidden: "禁止", ask: "先询问", allowed: "允许" },
  },
  "copilot.agentWriteActions": {
    label: "智能体修改权限",
    description: "设置智能体能否在工作区内更改内容。",
    options: { forbidden: "禁止", ask: "先询问", allowed: "允许" },
  },
  "copilot.agentDestructiveActions": {
    label: "智能体执行不可撤销操作的权限",
    description: "设置智能体能否永久删除内容等。默认先询问。",
    options: { forbidden: "禁止", ask: "先询问", allowed: "允许" },
  },
  "copilot.agentOutsideMail": {
    label: "智能体发送外部邮件的权限",
    description: "设置智能体能否向组织外发送邮件。",
    options: { forbidden: "禁止", ask: "先询问", allowed: "允许" },
  },
  "copilot.agentSpeaksChat": {
    label: "智能体代发聊天消息的权限",
    description: "设置智能体能否代本人发言。涉及他人时仍须遵守自主权限设置。",
    options: { forbidden: "禁止", ask: "先询问", allowed: "允许" },
  },
  "copilot.agentSpeaksMail": {
    label: "智能体代发邮件的权限",
    description: "设置智能体能否代本人发送邮件。涉及他人时仍须遵守自主权限设置。",
    options: { forbidden: "禁止", ask: "先询问", allowed: "允许" },
  },
  "copilot.agentSpeaksInvitations": {
    label: "智能体代发邀请的权限",
    description: "设置智能体能否代本人发送邀请。涉及他人时仍须遵守自主权限设置。",
    options: { forbidden: "禁止", ask: "先询问", allowed: "允许" },
  },
  "copilot.agentSpeaksComments": {
    label: "智能体代发评论的权限",
    description: "设置智能体能否代本人发表评论。涉及他人时仍须遵守自主权限设置。",
    options: { forbidden: "禁止", ask: "先询问", allowed: "允许" },
  },
  "copilot.agentAppDrive": {
    label: "智能体使用云端硬盘的权限",
    description: "设置智能体对云端硬盘的访问权限。智能体的权限不会超过本人已有的权限。",
    options: { off: "关闭", read: "只读", change: "允许修改" },
  },
  "copilot.agentAppOffice": {
    label: "智能体使用文档、表格和幻灯片的权限",
    description: "设置智能体对文档、表格和幻灯片的访问权限。智能体的权限不会超过本人已有的权限。",
    options: { off: "关闭", read: "只读", change: "允许修改" },
  },
  "copilot.agentAppChat": {
    label: "智能体使用聊天的权限",
    description: "设置智能体对聊天的访问权限。智能体的权限不会超过本人已有的权限。",
    options: { off: "关闭", read: "只读", change: "允许修改" },
  },
  "copilot.agentAppMail": {
    label: "智能体使用邮件的权限",
    description: "设置智能体对邮件的访问权限。智能体的权限不会超过本人已有的权限。",
    options: { off: "关闭", read: "只读", change: "允许修改" },
  },
  "copilot.agentAppCalendar": {
    label: "智能体使用日历的权限",
    description: "设置智能体对日历的访问权限。智能体的权限不会超过本人已有的权限。",
    options: { off: "关闭", read: "只读", change: "允许修改" },
  },
  "copilot.agentAppContacts": {
    label: "智能体使用联系人的权限",
    description: "设置智能体对联系人的访问权限。智能体的权限不会超过本人已有的权限。",
    options: { off: "关闭", read: "只读", change: "允许修改" },
  },
  "copilot.agentAppMeet": {
    label: "智能体使用会议的权限",
    description: "设置智能体对会议的访问权限。智能体的权限不会超过本人已有的权限。",
    options: { off: "关闭", read: "只读", change: "允许修改" },
  },
  "copilot.agentAppSites": {
    label: "智能体使用网站的权限",
    description: "设置智能体对网站的访问权限。智能体的权限不会超过本人已有的权限。",
    options: { off: "关闭", read: "只读", change: "允许修改" },
  },
  "copilot.agentAppAutomation": {
    label: "智能体使用自动化流程的权限",
    description: "设置智能体对自动化流程的访问权限。智能体的权限不会超过本人已有的权限。",
    options: { off: "关闭", read: "只读", change: "允许修改" },
  },
  "copilot.agentAppKnowledge": {
    label: "智能体使用知识库的权限",
    description: "设置智能体对知识库的访问权限。智能体的权限不会超过本人已有的权限。",
    options: { off: "关闭", read: "只读", change: "允许修改" },
  },
  "copilot.agentAppMedia": {
    label: "智能体使用图片和视频的权限",
    description: "设置智能体对图片和视频的访问权限。智能体的权限不会超过本人已有的权限。",
    options: { off: "关闭", read: "只读", change: "允许修改" },
  },
  "copilot.agentHosts": {
    label: "允许智能体主持会议",
    description: "允许成员指定自己的智能体主持会议。上级未关闭时默认开启。",
  },
  "copilot.agentAttends": {
    label: "允许智能体代为参会",
    description: "允许成员缺席时由自己的智能体代为参会。上级未关闭时默认开启。",
  },
  "copilot.agentManagesSpaces": {
    label: "允许智能体管理聊天室",
    description: "允许成员指定自己的智能体管理聊天室。上级未关闭时默认开启。",
  },
  "copilot.agentNames": {
    label: "智能体候选名称",
    description: "用此列表替代工作区按语言提供的新智能体名称列表。成员姓名不会作为候选名称。",
  },
  "copilot.agentDailyBudget": {
    label: "智能体每日模型调用预算",
    description: "按成员所在时区限制智能体每天自主调用模型的次数。用尽后暂停自主工作。",
  },
  "copilot.prepareMyMeetings": {
    label: "准备我的会议",
    description: "在本人组织或参加的会议开始前 30 分钟，生成一份注明来源的私人备会文档。",
  },
  "copilot.lightMeetingPreparation": {
    label: "显示简短的会前预览",
    description: "会前在私聊中提供最多三条注明来源的要点。仅在本人请求时创建可编辑的备会文档。",
  },
  "copilot.allowMeetingPreparation": {
    label: "允许个人备会",
    description: "允许员工为自己日历中的会议开启私人备会文档功能。",
  },
  "copilot.agentApprovalFlows": {
    label: "允许智能体代我审批的流程",
    description: "填写流程 ID，或用 * 表示所有流程。智能体会代为处理分配给您的审批并注明代办身份，组织的智能体规则仍然适用。",
  },
} satisfies Record<string, SettingTranslation>;
