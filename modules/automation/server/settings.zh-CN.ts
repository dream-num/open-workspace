// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "automation.aiStepsPerRun": {
    label: "一次运行中的 AI 步骤数",
    description: "一次运行最多执行的 AI 步骤（提问、提取、总结、分类、撰写、判断）数。目前没有公开的默认值；50 可让一次运行的模型调用保持在有限范围内。",
  },
  "automation.branchesPerFlow": {
    label: "流程中的分支数",
    description: "一个流程最多可包含的条件分支（条件判断）步骤数。20 可使流程结构保持清晰且有界。",
  },
  "automation.activeScheduledActionsPerPerson": {
    label: "每人启用的定时助手操作数",
    description: "单个成员同时最多可开启的包含 AI 或工作区助手步骤的定时流程数量。默认 10 个与 Google Workspace 最多 10 个定时操作的限制一致。",
  },
  "automation.allowFlows": {
    label: "允许成员创建流程",
    description: "组织成员是否可以创建流程。已开启的流程会继续运行；管理员可从流程列表中暂停它们。",
  },
  "automation.blockedModules": {
    label: "不可用于流程的模块",
    description: "流程不得使用其触发条件和步骤的模块，按 ID 填写（mail、chat）。使用了这些模块的流程在重新允许之前无法通过检查。",
  },
  "automation.loopItems": {
    label: "循环处理的项数",
    description: "一次运行中单个循环最多处理的项数。5,000 是 Power Automate 在低性能配置下“应用到每一个”的上限。",
  },
  "automation.pauseAfterFailedRuns": {
    label: "连续失败多少次后暂停",
    description: "流程的实际运行连续失败达到此次数时，将被暂停并附上原因。0 表示由下面的天数决定。",
  },
  "automation.pauseAfterFailingDays": {
    label: "持续失败多少天后暂停",
    description: "流程的实际运行持续失败达到此天数且期间没有成功运行时，将被暂停，与 Power Automate 关闭持续失败 14 天的流程的做法一致。0 表示永不按时间暂停。",
  },
  "automation.runsPerDay": {
    label: "流程每天的运行次数",
    description: "一个流程在 24 小时内最多启动的运行次数；超出后的事件会被记录但不运行。6,000 是 Power Platform 对 Microsoft 365 许可证的每日请求上限。",
  },
  "automation.stepsPerRun": {
    label: "流程中的步骤数",
    description: "一个流程最多可包含、一次运行最多可执行的步骤数。500 是 Microsoft Power Automate 每个工作流的操作数上限。",
  },
  "automation.personalConnections.policy": {
    label: "谁可以添加个人数据连接",
    description: "控制哪些成员可以在设置中添加个人数据库或 API 连接（没有人、指定部门或群组、所有人）。可按部门配置，默认为所有人（只读）。",
    options: { "nobody": "任何人都不可以", "selected": "指定成员", "everyone": "所有人" },
  },
  "automation.personalConnections.departmentIds": {
    label: "允许添加个人数据连接的部门",
    description: "当策略设为指定范围时，允许添加个人数据连接的部门 ID 列表。",
  },
  "automation.personalConnections.groupIds": {
    label: "允许添加个人数据连接的群组",
    description: "当策略设为指定范围时，允许添加个人数据连接的群组 ID 列表。",
  },
  "automation.personalConnections.outboundWrite": {
    label: "通过个人连接向工作区外写入",
    description: "依据决策 0042 的安全底线：通过个人连接向工作区外部写入必须先经明确审批（ask_first）或直接禁止（forbidden），下级层级不可放宽。",
    options: { "forbidden": "禁止", "ask_first": "先询问" },
  },
  "automation.runDetailsRetentionDays": {
    label: "流程运行明细保留天数",
    description: "保留已完成流程步骤的输入与抽样输出明细的天数，超期自动清理。默认 30 天（参考行业通用默认：Microsoft Power Automate 28 天与 Zapier 30 天运行历史保留期）。",
  },
  "automation.incomingWebhooks.enabled": {
    label: "允许流程接收外部 Webhook 触发",
    description: "是否允许流程通过无需登录的签名 HTTP Webhook 端点接收外部触发请求。在组织或部门层级关闭后，将立即禁止新建外部 Webhook 并阻止已有 Webhook 触发流程。",
  },
  "automation.mentionGrantDays": {
    label: "聊天提及授权有效期（天）",
    description: "新提及产生的授权请求的有效天数，默认为 7 天。",
  },
  "automation.mentionInputHours": {
    label: "聊天提及任务等待回复的时长（小时）",
    description: "提及任务等待发起人回答外部智能体问题的时长。等待期间暂停智能体计时。",
  },
  "automation.mentionTimeoutMs": {
    label: "外部智能体任务时限（毫秒）",
    description: "从派发任务到收到外部智能体最终答复的最长时间，默认为 30 秒。",
  },
  "automation.callbackSeconds": {
    label: "等待回调的最长时间（秒）",
    description: "流程步骤等待外部服务回调的最长时间。超过时限后进入超时分支。86,400 秒为 24 小时。",
  },
  "automation.connectionsPrivateOnly": {
    label: "流程仅可调用组织自有服务",
    description: "只允许流程使用标记为在组织自有设备上运行的外部连接，避免将数据发到组织之外。",
  },
  "automation.waitDays": {
    label: "流程单步最长等待天数",
    description: "单个步骤等待指定时间、事件或审批的最长天数。到期仍未收到事件或审批答复时结束等待。",
  },
  "automation.peopleAddServers": {
    label: "允许成员添加个人 MCP 服务器",
    description: "允许成员在“设置 › 连接”中添加仅供本人使用的 MCP 服务器。组织的连接政策仍然适用。",
  },
  "automation.researchWeb": {
    label: "允许流程调研时搜索网页",
    description: "允许调研步骤同时搜索网络和工作区知识。关闭后，仅根据工作区知识编写报告。",
  },
} satisfies Record<string, SettingTranslation>;
