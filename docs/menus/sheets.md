# Sheets 菜单对照表

对照对象是 Google Sheets，菜单结构于 2026-11-19 从线上界面采集。判定规则见[需求文档 1.6](../architecture.md)，定义在 [sheet.menus.ts](../../src/apps/office/sheet.menus.ts)，插件装配在 [sheet.plugins.ts](../../src/apps/office/sheet.plugins.ts)。

- **可用**：已接到公开命令或 Facade 方法。命令类条目在运行时用 `hasCommand` 确认已注册，未注册时自动置灰。
- **置灰**：保留位置，悬停显示原因。现在只剩两类：等服务端，或 SDK 不支持。
- **不出现**：Google 专属能力。
- **验证方式**：2026-11-19 用无头 Chrome 对开发服务逐项执行，并从编辑模型读回结果。下表「验证」一列写的是读回的内容。打开面板或对话框的条目核对了界面截图。
- 标 ⚠ 的条目还没有验证。

## 文件

| Google 条目 | 判定 | 实现或原因 | 验证 |
| --- | --- | --- | --- |
| New、Open、Make a copy、Rename、Move to trash | 可用 | 应用自己的文件操作 | 端到端测试 |
| Import | 可用（需运行 `pnpm serve`） | `importSheetToSnapshotAsync`，接受 xlsx、xls、csv、tsv。结果作为同目录下的新表格打开，至少 1000 行 26 列 | 端到端测试：导入 CSV 后读回单元格。xlsx 往返保留公式和填充色 |
| Share › Share with others、Email、Version history | 置灰 | 等服务端的账号和协作 | |
| Share › Copy link | 可用 | 把当前文件的地址写入剪贴板。Google 的 Publish to web 不出现 | 提示「Link copied」 |
| Download › Univer snapshot | 可用 | 导出 `.univer.json` | 端到端测试 |
| Download › Comma Separated Values (.csv) | 可用 | 活动工作表的已用范围，取显示值，按 CSV 规则加引号 | 下载内容含 `"g,h"` |
| Download › Tab Separated Values (.tsv) | 可用 | 同上，单元格内的换行和制表符换成空格 | 下载内容正确 |
| Download › Microsoft Excel (.xlsx) | 可用（需运行 `pnpm serve`） | `exportSheetBySnapshotAsync` | 端到端测试：下载得到 zip 结构的 `.xlsx` |
| Download › PDF (.pdf) | 可用 | 打开打印对话框，由浏览器另存为 PDF。Google 是直接下载 | |
| Download › OpenDocument (.ods)、Web Page (.html) | 置灰 | SDK 不能写这两种格式 | |
| Move | 可用 | 打开移动对话框，逐级浏览「我的文件」和项目里的文件夹。标题栏的移动图标是同一个入口 | 移到 Operations 后提示「File moved」，返回入口随之变为该文件夹 |
| Make available offline | 置灰并打勾 | 本地版的文件本来就保存在设备上，悬停说明原因 | |
| Details | 可用 | 对话框列出类型、位置、所有者、修改、打开和创建时间 | 内容与文件记录一致 |
| Settings | 调整 | 改为「Language」子菜单 | |
| Print | 可用 | `sheet.operation.print-open` | 打印预览显示 2 页，含纸张、边距、方向、页眉页脚设置 |
| Add shortcut to Drive、Security limitations | 不出现 | Google 专属 | |

## 编辑

| Google 条目 | 判定 | 实现或原因 | 验证 |
| --- | --- | --- | --- |
| Undo、Redo | 可用 | Facade `undo`、`redo` | 已验证 |
| Cut、Copy、Paste | 可用 | `CutCommand`，Facade `copy`、`paste` | ⚠ 无头环境没有剪贴板权限 |
| Paste special › Values only、Format only | 可用 | `SheetPasteValueCommand`、`SheetPasteFormatCommand` | ⚠ 同上 |
| Delete › Values、行、列、Cells and shift up/left | 可用 | `ClearSelectionContentCommand` 等五个命令 | 已验证 |
| Delete › Notes | 可用 | `sheet.command.delete-note` | 备注数 1 → 0 |
| Find and replace | 可用 | `ui.operation.open-replace-dialog` | 对话框含查找和替换输入框 |
| Move | 不出现 | Google 里此项本身为禁用状态 | |

## 查看

| Google 条目 | 判定 | 实现或原因 | 验证 |
| --- | --- | --- | --- |
| Show › Gridlines | 可用 | `ToggleGridlinesCommand` | 已验证 |
| Show › Protected ranges | 可用 | `sheet-permission.operation.openPanel` | 保护面板打开 |
| Show › Crosshair highlight | 新增 | `sheet.operation.toggle-crosshair-highlight`。Google 没有，参照 WPS 的阅读模式 | `getCrosshairHighlightEnabled()` 为 true |
| Show › Formula bar、Formulas | 置灰 | SDK 没有运行时开关 | |
| Freeze | 可用 | Facade `setFrozenRows`、`setFrozenColumns`，`SetSelectionFrozenCommand` | 已验证 |
| Group › 行和列的分组、取消分组 | 可用 | `sheet.command.outline-selected-rows` 等四个命令 | 行号左侧出现分组线，取消后消失 |
| Comments | 可用 | `sheet.operation.toggle-comment-panel` | 评论面板打开和关闭 |
| Watermark | 新增 | Univer 水印插件。按文件保存，提供机密、草稿、请勿复制、文件名四种 | 画布出现水印，选「无水印」后消失 |
| Zoom、Full screen | 可用 | | 已验证 |
| Hidden sheets | 不出现 | 在工作表标签的右键菜单里操作 | |

## 插入

| Google 条目 | 判定 | 实现或原因 | 验证 |
| --- | --- | --- | --- |
| Cells、Rows、Columns、Sheet | 可用 | `InsertRangeMove*ConfirmCommand`、`InsertRow*Command`、`InsertCol*Command`、`InsertSheetCommand` | 已验证 |
| Tables | 可用 | `sheet.operation.open-table-selector` | 弹出「选择表格范围」 |
| Chart | 可用 | `sheet.command.menu-insert-chart`，子菜单提供柱形、条形、折线、面积、饼图、散点、雷达、组合 | `getCharts()` 为 1，画布出现柱形图 |
| Pivot table | 可用 | `sheet.operation.open-pivot-table-range-selector-panel` | 弹出「插入数据透视表」 |
| Sparkline | 新增 | `sheet.operation.open-sparkline-selector`。Google 用 `SPARKLINE` 函数，这里参照 Excel 的入口 | 弹出迷你图范围选择 |
| Image › 单元格内、单元格上方 | 可用 | `sheet.command.insert-cell-image`、`sheet.command.insert-float-image` | 选择文件后 `getImages()` 为 1，单元格数据含图片 |
| Drawing | 调整 | Google 的绘图编辑器没有对应能力，改为形状子菜单，`sheet.command.menu-insert-shape` | 画布出现矩形 |
| Function › SUM、AVERAGE、COUNT、MAX、MIN | 可用 | 通过 Facade 写入公式，参数取活动单元格正上方连续的数字，按原始值判断 | 带百分比格式的列得到 `=SUM(B2:B5)` |
| Function › More functions | 可用 | `formula-ui.operation.more-functions` | 函数列表面板打开 |
| Link | 可用 | `sheet.operation.insert-hyper-link-toolbar` | 链接编辑面板打开 |
| Checkbox | 可用 | `data-validation.command.insert-quick-rule` | 规则类型为 `checkbox`，单元格显示复选框 |
| Dropdown | 可用 | `data-validation.command.addRuleAndOpen` | 规则类型为 `list`，规则面板打开 |
| Comment | 可用 | `sheet.operation.show-comment-modal` | 评论输入框出现 |
| Note | 可用 | `sheet.operation.add-note-popup` | 备注数为 1 |
| Create a canvas、Emoji、Smart chips | 不出现 | Google 专属 | |

## 格式

| Google 条目 | 判定 | 实现或原因 | 验证 |
| --- | --- | --- | --- |
| Number › 9 种常用格式 | 可用 | Facade `setNumberFormat` | 已验证 |
| Number › Custom number format | 可用 | `sheet.operation.open.numfmt.panel` | 数字格式面板打开 |
| Text、Alignment、Wrapping、Rotation、Font size、Merge cells | 可用 | Facade 方法。垂直对齐现在也回显勾选状态 | 已验证 |
| Convert to table | 可用 | `sheet.operation.open-table-selector` | 同「Tables」 |
| Conditional formatting | 可用 | `sheet.operation.open.conditional.formatting.panel` | 规则管理面板打开 |
| Alternating colors | 可用 | Facade `useThemeStyle`，提供默认和 10 种浅色方案 | `getUsedThemeStyle()` 为 `light-blue`，移除后为空 |
| Clear formatting | 可用 | `ClearSelectionFormatCommand` | 已验证 |
| Theme | 置灰 | SDK 不支持 | |

## 数据

| Google 条目 | 判定 | 实现或原因 | 验证 |
| --- | --- | --- | --- |
| Sort sheet › A to Z、Z to A | 可用 | `sheet.command.sort-range-asc-ext`、`-desc-ext`，自动扩展到相邻数据 | B 列变为 10、7、3、1 |
| Sort range › A to Z、Z to A | 可用 | `sheet.command.sort-range-asc`、`-desc` | A 列变为 apple、fig、kiwi、pear |
| Sort range › Advanced range sorting options | 可用 | `sheet.command.sort-range-custom` | 自定义排序对话框 ⚠ 只确认命令成功 |
| Create a filter | 可用 | `sheet.command.smart-toggle-filter`。已有过滤器时文字变为「Remove filter」 | 过滤范围为 `A1:C5`，再次执行后移除 |
| Add a slicer | 可用 | `sheet.operation.open-slicer-insert-dialog`。选区不在表格或透视表内时 SDK 拒绝，应用提示当前选区不可用 | ⚠ 只验证了拒绝的情况 |
| Protect sheets and ranges | 可用 | `sheet-permission.operation.openPanel` | 保护面板打开 |
| Named ranges | 可用 | `sidebar.operation.defined-name` | 定义名称面板打开 |
| Data validation | 可用 | `data-validation.operation.open-validation-panel` | 规则列表面板打开 |
| Split text to columns | 可用 | 应用实现：自动识别逗号、分号、制表符、竖线或空格，写入右侧单元格。SDK 的 `splitTextToColumns` 在范围不从第 1 行开始时会漏掉最后一行 | 四行全部拆成两列 |
| Create filter view | 置灰 | SDK 不支持 | |
| Analyze data、Named functions、Data cleanup、Data connectors 等 | 不出现 | Google 专属或无对应能力 | |

## 工具、帮助

| Google 条目 | 判定 | 实现或原因 |
| --- | --- | --- |
| Spelling、Accessibility | 置灰 | SDK 不支持 |
| Notification settings | 置灰 | 等服务端 |
| Help › Univer documentation | 调整 | 打开 docs.univer.ai |
| Help › Keyboard shortcuts | 置灰 | 命令 `base-ui.operation.toggle-shortcut-panel` 在当前装配下没有注册，注册后自动可用 |
| Gemini、Extensions | 不出现 | Google 专属 |

## 工具栏

条目和顺序与 Google Sheets 一致：撤消、重做、打印、格式刷｜缩放｜货币、百分比、减少小数位、增加小数位、更多格式（123）｜字体｜字号（减号、数字、加号）｜粗体、斜体、删除线、文字颜色｜填充颜色、边框、合并单元格｜水平对齐、垂直对齐、文字换行、文字旋转｜链接、评论、图表、过滤器、函数。

- 已验证：货币得到 `"$"#,##0.00_)…`，百分比得到 `0%`，增减小数位得到 `0.0%` 和 `0%`。垂直对齐、旋转、水平对齐、换行读回 `vt:1, tr:45°, ht:2, tb:3`。合并得到 `A8:B9`。过滤器按钮在有过滤器时显示为选中。
- 两个色板在 Google 的 10×8 色格下方加了「自定义」，调用系统取色器。
- 下划线和 Google 一样只在 Format › Text 里，快捷键是 Ctrl/⌘+U。

与 Google 的差距：边框不能选线型和颜色。格式刷只确认了命令成功，没有验证刷到另一个单元格的结果 ⚠。
