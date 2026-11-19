# Docs 菜单对照表

对照对象是 Google Docs，菜单结构于 2026-11-19 从线上界面采集。判定规则见[需求文档 1.6](../architecture.md)，定义在 [doc.menus.ts](../../src/apps/office/doc.menus.ts)，插件装配在 [doc.plugins.ts](../../src/apps/office/doc.plugins.ts)。文件菜单与 [Sheets](sheets.md) 相同。

- **验证方式**：2026-11-19 用无头 Chrome 对开发服务逐项执行，并从文档快照读回结果。打开面板或对话框的条目核对了界面内容。标 ⚠ 的条目还没有验证。
- **Docs 和 Smart Docs 共用这张表。** Docs 是分页文档（SDK 的传统文档，A4），Smart Docs 是不分页的智能文档（SDK 的现代文档），两者是同一个编辑器模块按不同格式挂载。两种格式能用的功能不同：页面设置、目录、脚注、尾注、分隔符、页眉页脚、页码只在分页格式下可用，分栏只在不分页的格式下可用。菜单不置灰这些条目，而是直接不显示另一种格式的条目：Docs 里没有两栏、三栏，Smart Docs 里没有上面那些分页条目。
- **格式之间不切换。** Google 的「Switch to pageless format」没有对应条目。此前在 Docs 里切到无页面格式的文档，下次打开时自动归到 Smart Docs。

| 菜单 | Google 条目 | 判定 | 实现或原因 | 验证 |
| --- | --- | --- | --- | --- |
| 文件 | Page setup | 可用 | `docs.operation.open-page-setting` | 页面设置对话框含纸张和页边距 |
| 文件 | Print | 可用 | `docs.operation.print`，调用浏览器的打印 | ⚠ 无头环境看不到系统打印对话框 |
| 文件 | Import | 可用（需运行 `pnpm serve`） | `importDocToSnapshotAsync`，接受 docx、doc，作为新文档打开。Docs 按传统文档导入，Smart Docs 按现代文档导入 | docx 往返后文字一致，Docs 里格式为分页 |
| 文件 | Download › Microsoft Word (.docx) | 可用（需运行 `pnpm serve`） | `exportDocBySnapshotAsync` | 下载得到 zip 结构的 `.docx` |
| 文件 | Download › PDF Document (.pdf) | 可用 | 打开打印对话框，由浏览器另存为 PDF。Google 是直接下载 | |
| 文件 | Download › Plain Text (.txt) | 可用 | 应用实现：每段一行 | 下载内容与正文一致 |
| 文件 | Download › odt、rtf、html、epub、md | 置灰 | SDK 不能写这些格式 | |
| 编辑 | Undo、Redo、Cut、Copy、Paste、Select all、Delete | 可用 | Facade 与 `Doc*Command` | 已验证全选和撤消 |
| 编辑 | Find and replace | 可用 | `ui.operation.open-replace-dialog` | 命令成功 ⚠ 没有核对对话框内容 |
| 编辑 | Paste without formatting | 置灰 | SDK 不支持 | |
| 查看 | Comments | 可用 | `docs.operation.toggle-comment-panel` | 评论管理面板打开 |
| 查看 | Watermark | 新增 | Univer 水印插件，按文件保存 | 命令成功 |
| 查看 | Mode、Show print layout、Show ruler、Show non-printing characters | 置灰 | SDK 不支持 | |
| 查看 | Full screen | 可用 | 浏览器全屏 | |
| 插入 | Image | 可用 | `doc.command.insert-float-image` | 选择文件后图片对象数为 2（含先插入的形状） |
| 插入 | Table | 可用 | `CreateDocTableCommand`，2×2 到 5×5 | `tables` 为 1 |
| 插入 | Building blocks | 调整 | 用 Univer 的三种块代替 Google 的模板：高亮块、代码块、引用 | `blockRanges` 依次为 1、2、3 |
| 插入 | Smart chips | 调整 | 改为「Content controls」：纯文本、富文本、复选框、下拉列表、日期、图片，`doc.command.insert-sdt` | 四种已验证，`customRanges` 依次增加。富文本和图片 ⚠ |
| 插入 | Link | 可用 | `doc.operation.show-hyper-link-edit-popup`。需要先选中文字，SDK 不支持在光标处直接插入 | 选中 5 个字符后写入 `url: https://example.com` |
| 插入 | Drawing | 调整 | 改为形状子菜单，`doc.command.menu-insert-shape` | 图片对象数为 1 |
| 插入 | Chart | 可用 | `doc.operation.open-doc-chart-insert-dialog` | 图表编辑器对话框打开 |
| 插入 | Equation | 可用 | `docs-latex.operation.open-formula-popup` | LaTeX 输入框打开 |
| 插入 | Formula | 新增 | `docs-formula.operation.open-editor`，可引用表格或多维表格的数据 | 公式编辑器打开 |
| 插入 | Horizontal line | 可用 | `HorizontalLineCommand` | 段落数加 1 |
| 插入 | Break › Column break | 可用 | `docs.operation.insert-column-break`，仅分页格式 | 已写入 |
| 插入 | Break › Section break（下一页、连续） | 可用 | `docs.operation.insert-section-break`，仅分页格式 | `sectionBreaks` 由 1 增至 3 |
| 插入 | Break › Page break | 置灰 | SDK 不支持 | |
| 插入 | Page elements › Header、Footer | 可用 | `doc.command.open-header-footer-panel`，仅分页格式 | `headers` 和 `footers` 各为 1 |
| 插入 | Page elements › Page number | 置灰 | SDK 不支持 | |
| 插入 | Table of contents | 可用 | `doc.operation.insert-table-of-contents`。文档里没有标题时 SDK 不插入 | 有一级标题时写入目录 |
| 插入 | Footnote、Endnote | 可用 | `docs.operation.insert-footnote`、`insert-endnote`，仅分页格式 | `customRanges` 各加 1 |
| 插入 | Comment | 可用 | `docs.operation.start-add-comment`，需要先选中文字 | 评论「Looks good」写入评论资源 |
| 插入 | Bookmark | 置灰 | SDK 不支持 | |
| 插入 | Audio buttons、eSignature、Symbols、Tab | 不出现 | Google 专属或无对应能力 | |
| 格式 | Text › 粗体、斜体、下划线、删除线、上标、下标 | 可用 | `SetInlineFormat*Command` | 已验证粗体 |
| 格式 | Paragraph styles | 可用 | `SetParagraphNamedStyleCommand`，普通文本、标题、副标题、标题 1 到 5 | 已验证 |
| 格式 | Align & indent › 四种对齐 | 可用 | `Align*Command` | 已验证 |
| 格式 | Align & indent › 增加、减少缩进 | 可用 | `doc.command.change-list-nesting-level`，作用于列表项 | 列表层级 0 → 1 → 0 |
| 格式 | Line & paragraph spacing | 可用 | `sidebar.operation.doc-paragraph-setting-panel` | 段落设置面板含缩进和间距 |
| 格式 | Columns › 两栏、三栏 | 可用（仅 Smart Docs） | `doc.command.menu-insert-column-group` | Smart Docs 里执行成功，无报错。Docs 里不显示 |
| 格式 | Columns › More options | 可用（仅 Docs） | `sidebar.operation.doc-section-setting-panel` | ⚠ |
| 格式 | Bullets & numbering | 可用 | `OrderListCommand`、`BulletListCommand`、`CheckListCommand` | 已验证 |
| 格式 | Headers & footers | 可用 | 同「Page elements › Header」 | |
| 格式 | Page orientation | 可用 | 打开页面设置对话框 | |
| 格式 | Switch to pageless format | 不提供 | 两种格式拆成了 Docs 和 Smart Docs 两个产品。SDK 的切换命令会丢掉页眉页脚等分页内容 | Smart Docs 新建文件的 `documentFlavor` 为 2，Docs 为 1 |
| 格式 | Table › 插入行列、删除行列、删除表格 | 可用 | `DocTable*Command` | 已验证 |
| 格式 | Image | 可用 | `sidebar.operation.doc-image` | 图片编辑面板打开 |
| 格式 | Clear formatting | 可用 | `ui.command.clear-formatting` | 命令成功 ⚠ 没有读回格式 |
| 格式 | Page numbers、Borders & lines | 置灰 | SDK 不支持 | |
| 工具 | Word count | 可用 | 应用实现：按空白分词，中日韩文字每个字算一个词 | 提示「Words: 5 · Characters: 26」 |
| 工具 | Spelling and grammar、Accessibility | 置灰 | SDK 不支持 | |
| 工具 | Notification settings | 置灰 | 等服务端 | |
| 工具 | Compare documents、Citations、Translate document、Voice typing 等 | 不出现 | Google 专属或无对应能力 | |

## 工具栏

条目和顺序与 Google Docs 一致：撤消、重做、打印、格式刷｜缩放｜段落样式｜字体｜字号｜粗体、斜体、下划线、文字颜色、突出显示颜色｜链接、评论、图片｜对齐（一个按钮，展开左、中、右、两端）、行间距和段落间距｜核对清单、项目符号、编号、减少缩进、增加缩进｜清除格式。删除线和 Google 一样只在 Format › Text 里。拼写检查按钮不出现，SDK 没有这项能力。

样式、字体、字号和粗体、斜体、下划线按光标处的格式显示（读 SDK 的选区服务，见 [editor.md](../editor.md)）。格式刷只确认了命令成功 ⚠。

## 评论说明

评论在没有服务端时保存在文档快照里，只有本机这一位作者，没有通知和 @ 提及的人员列表。服务端阶段接入评论服务后才有多人评论。
