# 0002 程序怎么改文档：有名字的工具，不执行客户端发来的代码

日期：2026-11-20。状态：已定。

## 背景

七款编辑器都要能被 AI 助手通过 MCP 使用，包括改文档里的内容。univer-workspace 的做法是让 Agent 直接写 Univer 的 Facade JavaScript（`workbook.getActiveSheet().getRange("A1").setValue(…)`），由执行器在隔离的工作进程里运行，再通过协作通道提交。这样 Agent 能用到 Facade 的全部能力，配套的是 [dream-num/skills](https://github.com/dream-num/skills) 里教 Agent 写这些代码的说明。

## 决定

1. **改动在服务端用无界面的 Univer 完成。** 用 SDK 自己的标准组合 `@univer-cli/headless-univer`（表格、文档、幻灯片、Base、白板、PDF 的模型和 Facade，Rust 公式引擎），和编辑器是同一套模型和同一套 Facade，所以公式会算出来，保存下来的快照页面能直接打开。实现在 [server/modules/office](../../server/modules/office/index.ts)。
2. **工具的输入是有名字的数据，不是代码。** `sheet_write` 收的是行和单元格，`document_create` 给智能文档收的是 Markdown（由 SDK 的 `@univer-cli/doc-markdown-facade` 编译成原生的标题、列表、表格）。服务端不执行客户端发来的 JavaScript。
3. **保存带着版本。** 内容带着它的版本号下发，保存时说明自己基于哪个版本；文件在这期间被别处保存过，这次保存就被拒绝（409），不会悄悄盖掉别人的改动。规则在 [shared/files.ts](../../shared/files.ts) 的 `planSave`。编辑器被拒绝时提示刷新；工具被拒绝时，在编辑器刚保存的内容上把自己的改动重做一遍，最多三次。

## 为什么不照搬执行代码的做法

执行客户端发来的代码，等于让能连上 MCP 的程序在服务器上做任何事。Univer 的 `@univer-cli/content-execution` 文档里写得很清楚：它不判断代码是否安全，也不提供进程级的沙箱，隔离要由应用自己负责。univer-workspace 为此有单独的执行器进程、工作进程池和权限交接。我们现在的服务端是单进程，没有这样的隔离，而 Node 的 `vm` 不是安全边界。一个被文档内容带偏的 AI 助手不应该因此能读写服务器上的其他东西。

有名字的工具能做的事少一些，但每一件都是明确的、能校验输入的、能测试的，任何 MCP 客户端不需要先学 Facade 就能用。

## 代价和以后

- 现在只覆盖了表格（读、写、改结构）和两种文档（读、追加、整篇替换）。幻灯片、Base、白板只能新建，内容还不能改；图表、格式、筛选这些也没有工具。要一样一样加。
- 以后要给 Agent 完整的 Facade，前提是先有隔离：单独的进程，受限的权限，超时和资源上限。到那时“执行代码”是多出来的一个工具，现有的工具不变。
- 文件正在页面上打开时，工具的改动不会实时出现在编辑器里，要重新打开才看得到；编辑器在这之后的保存会被拒绝并提示刷新。实时同步要等接上 Univer 的协作通道。
