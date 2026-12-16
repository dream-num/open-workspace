// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "office.mention.quiet": {
    label: "静默提及",
    description: "在正文和评论中提及他人，或在智能表格中选择人员和群组时，不发送通知。",
  },
  "exchange.clusterLicense": {
    label: "Office 服务端许可",
    description: "部署管理员在「Office 导入和导出」中设置的 Univer 许可凭据，以加密形式保存。",
  },
  "exchange.unitRuntime": {
    label: "文档的处理位置",
    description: "协作服务在何处把更改应用到打开的文档、导出时在何处读取文档：worker 表示在独立线程中，in-process 表示在服务器自身的线程中。",
    options: { "worker": "后台处理程序", "in-process": "当前进程" },
  },
  "exchange.unitWorkers": {
    label: "文档线程数",
    description: "在 worker 模式下处理文档的线程数。0 表示由协作服务根据处理器和内存决定。",
  },
  "features.worktree.enabled": {
    label: "提供工作树",
    description: "让文档的所有者可以要求智能体对该文档的更改须经审核：此后智能体、应用或服务账号对其内容所做的每项更改都会进入工作树，由人审核后再合并。关闭时，任何文档都没有此设置，已有的工作树会保留且不会被合并。",
  },
  "office.generation.maxSlides": {
    label: "生成的演示文稿的幻灯片数",
    description: "一份生成的演示文稿最多可以有多少张幻灯片。默认 20，最多 30，即模型一次回答能完整写出的数量；Google 和 Microsoft 都没有为各自的产品公布这一数字。",
  },
  "office.generation.maxSources": {
    label: "每次请求的来源文档数",
    description: "一次请求中可以指定多少份文档供模型提取事实。默认 5，最多 10；Google 和 Microsoft 都没有为各自的产品公布这一数字。",
  },
  "office.generation.sourceCharacters": {
    label: "每份来源读取的字符数",
    description: "每份来源文档发送给模型的字符数；来源只读取了一部分时会告知用户。默认 16,000，与智能助手读取一次工具回答的长度相同。",
  },
  "office.branding.enabled": {
    label: "启用默认品牌文档与主题",
    description: "为新建的文档、智能文档、表格和演示文稿自动应用组织默认字体、主强调色、页眉文本和幻灯片主题。",
  },
  "office.branding.useOrgBrand": {
    label: "继承组织品牌设置",
    description: "当文档品牌设置设为继承时，自动从「账号 › 品牌」读取默认字体、强调色和页眉名称。",
  },
  "office.branding.fontFamily": {
    label: "默认文档字体",
    description: "新建文档、表格和演示文稿使用的默认字体；选择 inherit 则继承组织品牌字体。",
    options: {
      "inherit": "继承组织字体",
      "Arial": "Arial",
      "Roboto": "Roboto",
      "DM Sans": "DM Sans",
      "Google Sans": "Google Sans",
      "Georgia": "Georgia",
      "Times New Roman": "Times New Roman",
      "Courier New": "Courier New",
      "Noto Sans SC": "Noto Sans SC",
    },
  },
  "office.branding.accentColor": {
    label: "默认文档强调色",
    description: "用于文档页眉、表格表头/工作表标签页和幻灯片主题的主强调色（#rrggbb），或设为 inherit 继承组织品牌色。",
  },
  "office.branding.headerText": {
    label: "默认文档页眉文本",
    description: "自动添加到新建分页文档和演示文稿的页眉文本；设为 inherit 继承组织品牌名称，设为 none 则不添加。",
  },
  "office.branding.slideTheme": {
    label: "默认幻灯片主题",
    description: "新建演示文稿使用的默认幻灯片背景主题：light（浅色）、tinted（品牌浅色调）或 dark（深色）。",
    options: { "light": "浅色", "tinted": "淡彩", "dark": "深色" },
  },
  "office.branding.sheetHeaderStyle": {
    label: "默认表格表头样式",
    description: "在新建电子表格中为第 1 行表头单元格应用组织强调色和品牌字体，并设置工作表标签颜色。",
  },
  "office.template.maxPictureMegabytes": {
    label: "单个模板的图片上限（MB）",
    description: "一个组织模板最多可包含多少 MB 的图片。模板把图片保存在自身内容中，而文档会把每张图片保存两次，因此图片按内容中出现的次数计算。超过上限的模板在发布时会被拒绝。默认 50，与文件的最大附属部分相同。",
  },
  "office.worktree.staleResyncDays": {
    label: "工作树陈旧自动同步与提醒天数",
    description: "未合并的智能体工作树在触发自动重新同步并向所有者发送 P2 提醒前等待的天数。默认为 7 天（参考行业版本控制与拉取请求陈旧默认值）。",
  },
  "office.worktree.staleDiscardDays": {
    label: "工作树陈旧自动丢弃天数",
    description: "未合并的智能体工作树在自动丢弃（并发送通知、记录审计且保留合规记录）前等待的天数。默认为 30 天（参考行业版本控制与拉取请求陈旧默认值）。",
  },
} satisfies Record<string, SettingTranslation>;
