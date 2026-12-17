// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "models.allowance.docStyleImitation": {
    label: "AI 用量配额：模仿文档格式或写作风格（每月）",
    description: "每个用户在一个自然月（UTC）内可模仿示例文档结构或写作风格起草文档的次数。默认为 30，即 Google Workspace Business Plus 公布的每月配额。设为 0 可暂停。",
  },
  "models.allowance.imageGeneration": {
    label: "AI 用量配额：生成图片（每月）",
    description: "每个用户在一个自然月（UTC）内可通过图像模型生成图片的次数。默认为 30，即 Google Workspace Business Plus 公布的共享高级图片生成每月配额。设为 0 可暂停。",
  },
  "models.allowance.presentationGeneration": {
    label: "AI 用量配额：生成演示文稿（每日）",
    description: "每个用户在一个自然日（UTC）内可根据已批准大纲生成演示文稿的次数。默认为 20，即 Google Workspace Business Plus 公布的每日配额。设为 0 可暂停。",
  },
  "models.allowance.sheetGeneration": {
    label: "AI 用量配额：生成与修订电子表格（每月）",
    description: "每个用户在一个自然月（UTC）内可通过模型生成或修订电子表格的次数。默认为 100，即 Google Workspace Business Plus 公布的每月配额。设为 0 可暂停。",
  },
  "models.allowance.sheetCanvas": {
    label: "AI 用量配额：创建电子表格画布（每月）",
    description: "每个用户在一个自然月（UTC）内可通过模型生成或优化电子表格画布的次数。默认为 60，即 Google Workspace Business Plus 公布的每月配额。设为 0 可暂停。",
  },
  "models.allowance.pdfSpokenSummary": {
    label: "AI 用量配额：PDF 语音摘要（每日）",
    description: "每个用户在一个自然日（UTC）内可为 PDF 文件生成语音摘要的次数。默认为 20，即 Google Workspace Business Plus 公布的每日配额。设为 0 可暂停。",
  },
  "models.allowance.driveOrganize": {
    label: "AI 用量配额：AI 整理云端硬盘文件（每月）",
    description: "每个用户在一个自然月（UTC）内可预览云端硬盘 AI 文件整理方案的次数。默认为 30，即 Google Workspace Business Plus 公布的每月配额。设为 0 可暂停。",
  },
  "models.budget.interactive": {
    label: "AI 模型：达到预算时的交互式工作",
    description: "达到预算或配额后，用户等待的调用如何处理：像后台工作一样拒绝，或提醒并继续。这是一项上限：拒绝更严格。",
    options: { "refuse": "拒绝", "warn": "提醒并继续" },
  },
  "models.budget.meetingLimit": {
    label: "AI 模型：每场会议预算（美元）",
    description: "主持智能体在单场会议中的花费硬上限（模型、实时转写和语音）。留空则使用委任者的智能体预算。",
  },
  "models.budget.monthlyLimit": {
    label: "AI 模型：每月预算（美元）",
    description: "组织在一个自然月（UTC）内调用模型的估算费用，按模型价格计算。达到后，后台工作会被拒绝并说明原因，用户等待的工作按下方设置提醒或拒绝。未设置时没有预算。",
  },
  "models.budget.personMonthlyLimit": {
    label: "AI 模型：每人每月配额（美元）",
    description: "对每个人自己的调用同样计算：某人达到配额不会影响其他人。未设置时没有配额。",
  },
  "models.budget.spaceMonthlyLimit": {
    label: "AI 模型：每个空间每月预算（美元）",
    description: "管理智能体在单个空间内的月度花费硬上限。留空则使用委任者的智能体预算。",
  },
  "models.budget.replay": {
    label: "AI 模型：每月沙箱回放预算（美元）",
    description: "专门用于 AI 配置发布沙箱回放的月度花费硬上限。每次回放预览前都会显示该预算状态，并在回放前与回放过程中强制执行。未设置时不单独限制回放线路。",
  },
  "models.budget.warnPercent": {
    label: "AI 模型：提醒阈值（预算的百分比）",
    description: "软上限：从预算或配额的这一比例起，调用继续进行，但会告知发起调用的人。90 是 Google Cloud Billing 在达到预算前建议的最后一个阈值。",
  },
  "models.features.withheld": {
    label: "不提供的 AI 功能",
    description: "本部署的任何组织都不能开启的 AI 功能，按 ID 列出（例如 copilot.assistant）。已开启的此类功能会停止服务。其他功能均由各组织在 管理 › 应用 › AI 模型与策略 › 功能 中自行开启。",
  },
  "models.traces.retentionDays": {
    label: "模型调用追踪保留天数",
    description: "自动脱敏的模型调用追踪记录保留的天数，用于流程诊断和专有任务评测（不含个人维度查询）。",
  },
  "models.personal.model": {
    label: "AI 模型：我的模型",
    description: "用户为 Copilot 和写作帮助选择的模型，写作 <连接>/<模型>。仅在组织允许自选且允许该模型时使用；否则使用组织的模型，并说明原因。",
  },
  "models.policy.allowedModels": {
    label: "AI 模型：允许的模型",
    description: "组织的各用途、备用模型和用户可使用的模型，每项写作 <连接>/<模型>。未设置时，允许部署提供的所有模型。这是一项上限：部署的列表是组织最多可允许的范围。",
  },
  "models.policy.personalChoice": {
    label: "AI 模型：用户可自选模型",
    description: "允许每个用户在允许的模型中为 Copilot 和写作帮助自选模型。关闭后，所有人都使用组织的模型；用户的选择会保留，重新开启后再次生效。",
  },
  "models.policy.privateData": {
    label: "AI 模型：保留在公司自有服务器上的数据",
    description: "只发送到标记为私有（运行在公司自有机器上）的连接的数据类型：messages、documents、recordings、typed、files。发送这些数据的调用绝不会发往或改用外部提供商，而是等待或失败并说明原因。",
  },
  "models.speech.maxCharacters": {
    label: "朗读：最长文本",
    description: "一次朗读的最多字符数，无论由语音模型还是设备的声音朗读。更长的文本会读到接近该长度的句末为止。4096 是 OpenAI 语音 API 单次请求的上限。",
  },
  "models.speech.voice": {
    label: "朗读：语音模型的声音",
    description: "朗读时使用的提供方声音名称。未指定时，OpenRouter 上的 Gemini 使用 Zephyr，其他语音模型使用 alloy。设备自行选择本机声音。",
  },
  "models.voice.companyOnly": {
    label: "语音输入：语音留在公司内部",
    description: "语音只发送到标记为专用、在公司自有机器上运行的连接，或留在设备上。绝不调用云端语音模型，也不提供厂商服务。",
  },
  "models.voice.ending": {
    label: "语音输入：结束时",
    description: "结束时的处理：send 立即发送所说的内容；review 把内容留在输入框中供编辑。",
    options: { "review": "检查后再发送", "send": "发送" },
  },
  "models.voice.engine": {
    label: "语音输入：首选引擎",
    description: "在允许的引擎中首先尝试的引擎。组织可以锁定它，不让个人自行选择。",
    options: { "device": "设备", "server": "服务器", "vendor": "厂商服务" },
  },
  "models.voice.engines": {
    label: "语音输入：允许的引擎",
    description: "语音可以在哪里转成文字：server（工作区调用的语音模型）、device（使用者设备上的识别器，音频不离开设备）、vendor（浏览器或手机厂商自己的服务，会把音频发送给厂商）。这是部署的上限，组织可以将其收紧；设备识别和厂商服务另外各有一个开关。",
  },
  "models.voice.language": {
    label: "语音输入：语言",
    description: "使用者向输入框说话所用的语言，以 en-US 或 zh-CN 这样的标签表示。未设置时使用其界面语言。",
  },
  "models.voice.shortcut": {
    label: "语音输入：按住说话快捷键",
    description: "按住此键或组合键即可向个人秘书说话，例如 AltRight、ShiftRight 或 Alt+Space。设为 off 可关闭快捷键。",
  },
  "models.voice.maxSeconds": {
    label: "语音输入：单次最长时长",
    description: "一个人一次向输入框说话的最长时间（秒）。达到上限后，所说的内容会留在输入框中供检查。",
  },
  "models.voice.messageMaxSeconds": {
    label: "语音消息：最长录音时长",
    description: "语音消息的最长时间（秒）。Google Chat 的上限是 10 分钟。",
  },
  "models.voice.monthlySeconds": {
    label: "语音输入：每月时长预算（秒）",
    description: "组织每个自然月（UTC）可由语音模型转为文字的音频秒数；0 表示不限制。用完后语音输入会被拒绝并说明原因，直到当月结束；设备端识别不计入。",
  },
  "models.voice.onDevice": {
    label: "语音输入：设备端识别",
    description: "允许在使用者自己的设备上运行的识别器：浏览器的设备端识别器或手机自带的识别器。音频和文字都不会离开设备，因此这是端到端加密对话唯一可以使用的引擎；服务器只记录发生过一次会话。关闭后，加密对话没有语音输入。",
  },
  "models.voice.silence": {
    label: "语音输入：停止说话后发送",
    description: "静音多少秒后结束语音输入并发送所说的内容；0 表示从不因停顿而结束。Google 的 Gemini 在 2026 年不再因停顿而结束，因此默认关闭，常用的选择是 2 秒。",
  },
  "models.voice.tidy": {
    label: "语音输入：整理所说的内容",
    description: "哪些语音用途的转写内容会在发送前由一个快速文本模型整理，按用途 ID 填写，例如 copilot.voice：去掉口头语和重复的开头，修正标点，不增加任何词，保持原意。模型只收到所说的话，不会收到其他内容。使用者会看到整理结果作为建议，并可以恢复为原话。未设置时为空，即不整理。",
  },
  "models.voice.vendorService": {
    label: "语音输入：浏览器或手机厂商的服务",
    description: "允许使用浏览器或手机厂商的语音服务，它会把音频发送给该公司：这是贵组织未配置的服务，所在区域也无人选定。除非在此开启，否则保持关闭，并且只有在部署的引擎（models.voice.engines）中列出 vendor 时才会提供。端到端加密对话、以及要求语音留在公司内部时，绝不会使用。",
  },
  "models.live.maxSeconds": {
    label: "实时语音单次发言时长上限（秒）",
    description: "整段发送给语音模型的单次发言不得超过此时长。超限时会提前停止读取并拒绝处理。",
  },
  "models.budget.ownWorkMonthlyLimit": {
    label: "每人每月智能体自主工作预算（美元）",
    description: "限制每人每月智能体自主工作的费用，每日调用上限仍然适用。留空表示不设此项限制。",
  },
  "models.budget.conversationMonthlyLimit": {
    label: "每人每月智能体对话预算（美元）",
    description: "限制每人每月与智能体对话的费用，包括对话中的工具调用。留空表示不设此项限制。",
  },
} satisfies Record<string, SettingTranslation>;
