# PDF、Base、Board 菜单对照表

Google 没有这三款产品的对应编辑器。2026-11-19 用无头 Chrome 对开发服务逐项执行并读回了结果，标 ⚠ 的条目还没有验证。文件菜单与 [Sheets](sheets.md) 相同。

## PDF

菜单结构参照本应用的 Docs 和 Slides，再加上 SDK 的 PDF 工具，定义在 [pdf.ts](../../src/apps/office/pdf.ts)。

| 菜单 | 条目 | 判定 | 实现或原因 | 验证 |
| --- | --- | --- | --- | --- |
| 文件 | Print | 可用 | `pdf.operation.print` | 命令成功 ⚠ 无头环境看不到打印对话框 |
| 文件 | Import | 可用（需运行 `pnpm serve`） | `importPdfToSnapshotAsync`，把已有 PDF 作为新文件打开 | 导出的 PDF 再导入后页数一致 |
| 文件 | Download › PDF Document (.pdf) | 可用（需运行 `pnpm serve`） | `exportPdfBySnapshotAsync` | 下载内容以 `%PDF-` 开头 |
| 编辑 | Undo、Redo | 可用 | Facade `undo`、`redo` | 撤消后快照回到上一步的大小 |
| 编辑 | Delete | 可用 | `pdf.command.delete-selection` | ⚠ |
| 编辑 | Find and replace | 置灰 | SDK 不支持 | |
| 查看 | Page thumbnails、Annotations、Continuous scrolling | 可用 | `pdf.operation.toggle-view` | 命令成功 |
| 查看 | Properties panel | 可用 | `pdf.operation.toggle-inspector` | 属性面板显示选中对象的线宽、位置和层级 |
| 查看 | Zoom | 可用 | `pdf.operation.set-zoom-ratio` | 命令成功 |
| 查看 | Comments | 置灰 | SDK 没有 PDF 的评论界面 | |
| 插入 | Image | 可用 | 选择本地图片后调用 `insertImageAsync`，插入到第一页 | 快照增大 |
| 插入 | Text box、Paragraph、List、Table、Horizontal line | 可用 | `PdfInsert*Command`，表格提供 2×2 到 5×5 | 每一步快照都增大 |
| 插入 | Page | 可用 | `PdfInsertPageCommand` | 页数 1 → 2 |
| 排列 | Order › 上移一层、下移一层 | 可用 | `pdf.command.arrange-selection` | ⚠ |
| 排列 | Rotate › 旋转、翻转 | 可用 | `pdf.command.rotate-image-selection`、`pdf.command.flip-selection` | ⚠ |
| 工具 | Select、Highlight、Underline、Strikethrough、Draw | 可用 | `pdf.operation.set-tool-mode` | 五种模式切换成功 |
| 工具 | Clear drawings on this page | 可用 | `pdf.command.clear-active-page-ink` | ⚠ |
| 工具 | Accessibility | 置灰 | SDK 不支持 | |

工具栏：撤消、重做、打印｜缩放｜选择、突出显示、下划线、删除线、手绘｜文本框、图片｜页面。

打开已有的 PDF 文件需要服务端转换，现在只能编辑新建的空白 PDF。

## Base

保留 SDK 自己的布局，表、视图、字段、筛选、分组、排序、仪表盘都在 SDK 界面里。应用提供标题栏和四个菜单，定义在 [base.ts](../../src/apps/office/base.ts)。

| 菜单 | 条目 | 判定 | 实现或原因 | 验证 |
| --- | --- | --- | --- | --- |
| 编辑 | Undo、Redo | 可用 | Facade | |
| 查看 | Comments | 可用 | `base.operation.open-comment-panel` | 评论面板打开 |
| 查看 | Watermark | 可用 | Univer 水印插件 | 命令成功 |
| 文件 | Import | 可用（需运行 `pnpm serve`） | `importBaseToSnapshotAsync`，接受 xlsx、xls、csv、tsv | ⚠ 未单独验证 |
| 文件 | Download › Microsoft Excel (.xlsx) | 可用（需运行 `pnpm serve`） | `exportBaseBySnapshotAsync` | 下载得到 zip 结构的 `.xlsx` |
| 文件 | Print | 置灰 | SDK 没有 Base 的打印 | |

## Board

保留 SDK 的画布工具条，包含形状与文本、思维导图、表格、图表和手写。LaTeX 公式插件已注册，还没有验证 ⚠。应用提供标题栏和五个菜单，定义在 [board.ts](../../src/apps/office/board.ts)。

| 菜单 | 条目 | 判定 | 实现或原因 | 验证 |
| --- | --- | --- | --- | --- |
| 文件 | Download › Microsoft PowerPoint (.pptx) | 可用（需运行 `pnpm serve`） | Server SDK 的 Exchange Service 拒绝白板，所以工作区服务自己提供 `POST /workspace-api/export/board`，用 `exchange-node` 的 `exportToBuffer` 转换。当前页导出为一张幻灯片 | 加一个带文字的形状后下载得到 `Untitled board.pptx`，幻灯片里有这段文字。空白页提示没有可导出的内容 |
| 文件 | Download › PNG、JPEG | 可用 | `boards-print.operation.export-image` | 下载得到 `Untitled board.png` 和 `.jpeg` |
| 文件 | Print | 可用 | `boards-print.operation.print` | 命令成功 |
| 编辑 | Cut、Copy、Delete | 可用 | `board.operation.cut-selection` 等 | ⚠ |
| 查看 | Comments | 可用 | `board.operation.open-comment-panel` | 评论面板打开 |
| 插入 | Chart | 可用 | `board.operation.insert.open-chart-dialog` | 图表对话框打开 |
| 插入 | Comment | 可用 | `board.operation.start-comment-placement` | 命令成功 |

空白白板没有可输出的内容，这时导出图片、导出 PPTX 和打印都会被 SDK 拒绝，应用给出提示。

白板的素材库插件已经安装，没有接入：它需要应用自己提供素材包，没有素材时面板是空的。
