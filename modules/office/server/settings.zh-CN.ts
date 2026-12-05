// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "exchange.clusterLicense": {
    label: "Office 服务端许可",
    description: "部署管理员在「Office 导入和导出」中设置的 Univer 许可凭据，以加密形式保存。",
  },
  "exchange.unitRuntime": {
    label: "文档的处理位置",
    description: "协作服务在何处把更改应用到打开的文档、导出时在何处读取文档：worker 表示在独立线程中，in-process 表示在服务器自身的线程中。",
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
} satisfies Record<string, SettingTranslation>;
