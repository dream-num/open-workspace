# PDF 菜单对照表

Google 没有 PDF 编辑器，菜单结构参照本应用的 Sheets、Docs、Slides，定义在 [pdf.ts](../../src/editors/pdf.ts)。文件菜单与 [Sheets](sheets.md) 相同。页面缩略图栏是 SDK 自带的界面。

2026-11-19 在浏览器里执行并从编辑模型读回了结果：插入文本框、段落、列表、分隔线、页面，撤消。标 ⚠ 的条目还没有在浏览器里验证。

| 菜单 | 条目 | 判定 | 实现或原因 |
| --- | --- | --- | --- |
| 编辑 | Undo、Redo | 可用 | Facade `undo`、`redo` |
| 编辑 | Find and replace | 置灰 | SDK 不支持 |
| 查看 | Comments | 置灰 | SDK 没有 PDF 的评论界面 |
| 查看 | Full screen | 可用 | 浏览器全屏 |
| 插入 | Image | 可用 ⚠ | 选择本地图片后调用 `insertImageAsync`，插入到第一页 |
| 插入 | Text box、Paragraph、List、Horizontal line | 可用 | `PdfInsertTextBoxCommand` 等命令 |
| 插入 | Table | 可用 ⚠ | `PdfInsertTableCommand`，参数为行数和列数，提供 2×2 到 5×5 |
| 插入 | Page | 可用 | `PdfInsertPageCommand` |
| 工具 | Accessibility | 置灰 | SDK 不支持 |

工具栏：撤消、重做、文本框、图片、页面。

Base 和 Board 保留 SDK 自己的布局，应用只提供标题栏和文件、编辑、查看、帮助四个菜单，没有单独的对照表。
