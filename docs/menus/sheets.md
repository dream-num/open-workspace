# Sheets 菜单对照表

对照对象是 Google Sheets，菜单结构于 2026-11-19 从线上界面采集。判定规则见[需求文档 1.6](../architecture.md)，定义在 [sheet.menus.ts](../../src/editors/sheet.menus.ts)。

- **可用**：已接到公开命令或 Facade 方法。命令类条目在运行时用 `hasCommand` 确认已注册，未注册时自动置灰。
- **置灰**：保留位置，悬停显示原因。原因分为缺插件、等服务端、SDK 不支持、在文件列表中操作。
- **不出现**：Google 专属能力。
- 2026-11-19 在浏览器里逐项执行并从编辑模型读回了结果：格式菜单的文本、对齐、换行、数字、字号、旋转、合并、清除格式，插入行、列、工作表，删除值，网格线，冻结，缩放，撤消。
- 标 ⚠ 的条目还没有在浏览器里验证。

## 文件

| Google 条目 | 判定 | 实现或原因 |
| --- | --- | --- |
| New | 可用 | 子项为表格、文档、演示文稿，在当前目录新建并打开 |
| Open | 可用 | 保存后回到文件列表 |
| Import | 置灰 | 等服务端 |
| Make a copy | 可用 | 复制目录记录和快照，打开副本 |
| Share | 置灰 | 等服务端 |
| Email、Record video、Add shortcut to Drive、Make available offline、Details、Security limitations | 不出现 | Google 专属 |
| Download | 可用 | Univer 快照。xlsx、pdf、csv 置灰，等服务端 |
| Rename | 可用 | 聚焦标题输入框 |
| Move | 置灰 | 目前在文件列表中操作 |
| Move to trash | 可用 | 保存后移入回收站并返回 |
| Version history | 置灰 | 等服务端 |
| Settings | 调整 | 改为「Language」子菜单，切换中英文 |
| Print | 置灰 | 需要 `sheets-print` 插件 |

## 编辑

| Google 条目 | 判定 | 实现或原因 |
| --- | --- | --- |
| Undo、Redo | 可用 | Facade `undo`、`redo` |
| Cut | 可用 | `CutCommand` |
| Copy、Paste | 可用 | Facade `copy`、`paste` |
| Paste special › Values only、Format only | 可用 ⚠ | `SheetPasteValueCommand`、`SheetPasteFormatCommand` |
| Move | 不出现 | Google 里此项本身为禁用状态 |
| Delete › Values | 可用 | `ClearSelectionContentCommand` |
| Delete › 行、列 | 可用 | `RemoveRowConfirmCommand`、`RemoveColConfirmCommand` |
| Delete › Cells and shift up、left | 可用 | `DeleteRangeMoveUpConfirmCommand`、`DeleteRangeMoveLeftConfirmCommand` |
| Delete › Notes | 置灰 | 需要批注插件 |
| Find and replace | 置灰 | 需要 `sheets-find-replace` 插件 |

## 查看

| Google 条目 | 判定 | 实现或原因 |
| --- | --- | --- |
| Show › Gridlines | 可用 | `ToggleGridlinesCommand`，勾选状态来自 `hasHiddenGridLines` |
| Show › Formula bar、Formulas | 置灰 | SDK 没有运行时开关 |
| Show › Protected ranges | 置灰 | 需要权限插件 |
| Freeze › 行、列 | 可用 | Facade `setFrozenRows`、`setFrozenColumns`，各有 0、1、2 |
| Freeze › Up to current cell | 可用 | `SetSelectionFrozenCommand` |
| Group | 置灰 | 需要 `sheets-outline` 插件 |
| Comments | 置灰 | 等服务端 |
| Hidden sheets | 不出现 | Google 里无隐藏工作表时为禁用状态，后续随工作表管理补 |
| Zoom | 可用 | 50% 到 200%，勾选当前比例 |
| Full screen | 可用 | 浏览器全屏 |

## 插入

| Google 条目 | 判定 | 实现或原因 |
| --- | --- | --- |
| Cells › shift right、down | 可用 | `InsertRangeMoveRightConfirmCommand`、`InsertRangeMoveDownConfirmCommand` |
| Rows › above、below | 可用 | `InsertRowBeforeCommand`、`InsertRowAfterCommand`，参数 `value` 为行数 |
| Columns › left、right | 可用 | `InsertColBeforeCommand`、`InsertColAfterCommand`，参数 `value` 为列数 |
| Sheet | 可用 | `InsertSheetCommand` |
| Generate a table、Pre-built tables | 置灰 | 合并为「Tables」，需要 `sheets-table` 插件 |
| Create a canvas、Kanban board、Dashboard、Emoji、Smart chips | 不出现 | Google 专属 |
| Chart、Pivot table | 置灰 | 需要对应的 Pro 插件 |
| Image | 置灰 | 需要 `sheets-drawing` 插件 |
| Drawing | 置灰 | SDK 不支持 |
| Function › SUM、AVERAGE、COUNT、MAX、MIN | 可用 | 通过 Facade 写入公式，参数取活动单元格正上方连续的数字。关闭 SDK 工具栏后它自带的函数操作没有注册 |
| Function › More functions | 置灰 | 计划实现 |
| Link | 置灰 | 需要 `sheets-hyper-link-ui` 插件 |
| Checkbox、Dropdown | 置灰 | 需要数据验证插件 |
| Comment | 置灰 | 等服务端 |
| Note | 置灰 | 需要批注插件 |

## 格式

| Google 条目 | 判定 | 实现或原因 |
| --- | --- | --- |
| Theme | 置灰 | SDK 不支持 |
| Number | 可用 | Facade `setNumberFormat`，9 种常用格式 |
| Text › 粗体、斜体、下划线、删除线 | 可用 | Facade `setFontWeight`、`setFontStyle`、`setFontLine`，勾选状态来自活动单元格 |
| Alignment › 左、中、右、上、中、下 | 可用 | Facade `setHorizontalAlignment`、`setVerticalAlignment` |
| Wrapping › Overflow、Wrap、Clip | 可用 | Facade `setWrapStrategy` |
| Rotation | 可用 | Facade `setTextRotation`。Stack vertically 未提供 |
| Smart chips | 不出现 | Google 专属 |
| Font size | 可用 | Facade `setFontSize` |
| Merge cells | 可用 | Facade `merge`、`mergeVertically`、`mergeAcross`、`breakApart` |
| Convert to table | 置灰 | 需要 `sheets-table` 插件 |
| Conditional formatting | 置灰 | 需要条件格式的界面插件 |
| Alternating colors | 置灰 | SDK 不支持 |
| Clear formatting | 可用 | `ClearSelectionFormatCommand` |

## 数据、工具、帮助

| Google 条目 | 判定 | 实现或原因 |
| --- | --- | --- |
| Sort sheet、Sort range | 置灰 | 需要 `sheets-sort` 插件 |
| Create a filter、Add a slicer | 置灰 | 需要筛选和切片器插件 |
| Create filter view、Named ranges、Split text to columns | 置灰 | SDK 不支持或未核实 |
| Protect sheets and ranges、Data validation | 置灰 | 需要对应插件 |
| Analyze data、Solve an optimization problem、Create group by view、Named functions、Randomize range、Column stats、Data cleanup、Data extraction、Data connectors | 不出现 | Google 专属或无对应能力 |
| Tools › Spelling、Accessibility | 置灰 | SDK 不支持 |
| Tools › Notification settings | 置灰 | 等服务端 |
| Tools › Create a new form、Suggestion controls、Calculation controls | 不出现 | Google 专属 |
| Gemini、Extensions 顶层菜单 | 不出现 | Google 专属 |
| Help | 调整 | 提供 Univer 文档链接。Keyboard shortcuts 置灰 |

## 工具栏

撤消、重做、缩放、数字格式、字体、字号、粗体、斜体、下划线、删除线、文字颜色、填充颜色、边框、合并单元格、左中右对齐、自动换行。文字颜色和填充颜色使用 Google 的 10×8 色板并可重置，边框提供 10 种选择，这三项都在浏览器里验证过。粗体、斜体、下划线、删除线、对齐、换行、字体和字号会回显活动单元格的格式。

与 Google 的差距：打印、格式刷、货币和百分比快捷按钮、小数位增减、垂直对齐、文字旋转、链接、评论、图表、筛选、函数这些按钮还没有。色板没有自定义颜色，边框不能选线型和颜色。
