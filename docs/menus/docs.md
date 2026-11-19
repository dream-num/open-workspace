# Docs 菜单对照表

对照对象是 Google Docs，菜单结构于 2026-11-19 从线上界面采集。判定规则见[需求文档 1.6](../architecture.md)，定义在 [doc.menus.ts](../../src/editors/doc.menus.ts)。文件菜单与 [Sheets](sheets.md) 相同，Google Docs 的文件菜单里本来就有 Language 子菜单。

2026-11-19 在浏览器里执行并从编辑模型读回了结果：全选、粗体、删除线、居中、项目符号、标题样式、水平线、插入表格、切换无页面格式、撤消。标 ⚠ 的条目还没有在浏览器里验证。

| 菜单 | Google 条目 | 判定 | 实现或原因 |
| --- | --- | --- | --- |
| 编辑 | Undo、Redo | 可用 | Facade `undo`、`redo` |
| 编辑 | Cut、Copy、Paste | 可用 | `DocCutCommand`、`DocCopyCommand`、`DocPasteCommand` |
| 编辑 | Paste without formatting | 置灰 | SDK 不支持 |
| 编辑 | Select all | 可用 | `DocSelectAllCommand` |
| 编辑 | Delete | 可用 ⚠ | `DeleteLeftCommand` |
| 编辑 | Find and replace | 置灰 | 需要查找替换插件 |
| 查看 | Mode、Show print layout、Show ruler、Show non-printing characters | 置灰 | SDK 不支持 |
| 查看 | Comments | 置灰 | 等服务端 |
| 查看 | Collapse tabs & outlines sidebar、Show equation toolbar | 不出现 | 无对应能力 |
| 查看 | Full screen | 可用 | 浏览器全屏 |
| 插入 | Image | 置灰 | 需要 `docs-drawing` 插件 |
| 插入 | Table | 可用 | `CreateDocTableCommand`，提供 2×2 到 5×5 |
| 插入 | Link | 置灰 | 需要 `docs-hyper-link` 插件 |
| 插入 | Drawing | 置灰 | SDK 不支持 |
| 插入 | Chart、Equation | 置灰 | 需要对应的 Pro 插件 |
| 插入 | Horizontal line | 可用 | `HorizontalLineCommand` |
| 插入 | Break、Bookmark | 置灰 | SDK 不支持 |
| 插入 | Comment | 置灰 | 等服务端 |
| 插入 | Building blocks、Smart chips、Audio buttons、eSignature、Symbols、Tab、Page elements | 不出现 | Google 专属或无对应能力 |
| 格式 | Text › 粗体、斜体、下划线、删除线、上标、下标 | 可用 | `SetInlineFormat*Command` |
| 格式 | Paragraph styles | 可用 | `SetParagraphNamedStyleCommand`，普通文本、标题、标题 1 到 3 |
| 格式 | Align & indent › 左、中、右、两端 | 可用 | `AlignLeftCommand` 等四个命令。缩进增减未提供 |
| 格式 | Line & paragraph spacing、Columns | 置灰 | SDK 不支持 |
| 格式 | Bullets & numbering | 可用 | `OrderListCommand`、`BulletListCommand`、`CheckListCommand` |
| 格式 | Headers & footers、Page numbers、Page orientation | 置灰 | SDK 不支持 |
| 格式 | Switch to Pageless format | 可用 | `SwitchDocModeCommand` |
| 格式 | Table › 插入行列、删除行列、删除表格 | 可用 | `DocTableInsert*Command`、`DocTableDelete*Command` |
| 格式 | Image | 置灰 | 需要 `docs-drawing` 插件 |
| 格式 | Borders & lines、Clear formatting | 置灰 | SDK 不支持 |
| 工具 | Spelling and grammar、Accessibility | 置灰 | SDK 不支持 |
| 工具 | Word count | 置灰 | 计划实现，可由正文文本计算 |
| 工具 | Notification settings | 置灰 | 等服务端 |
| 工具 | Review suggested edits、Compare documents、Citations、Line numbers、Linked objects、Dictionary、Translate document、Voice typing、Preferences | 不出现 | Google 专属或无对应能力 |
| 顶层 | Extensions | 不出现 | Google 专属 |

## 工具栏

撤消、重做、缩放、段落样式、字体、字号、粗体、斜体、下划线、删除线、文字颜色、突出显示颜色、四种对齐、核对清单、项目符号、编号。顺序与 Google Docs 一致，两种颜色使用 Google 的 10×8 色板。

与 Google 的差距：格式按钮还不回显光标处的格式，SDK 没有提供读取光标格式的 Facade。打印、格式刷、链接、评论、图片、行间距、缩进增减这些按钮还没有。
