# Slides 菜单对照表

对照对象是 Google Slides，菜单结构于 2026-11-19 从线上界面采集。判定规则见[需求文档 1.6](../architecture.md)，定义在 [slide.menus.ts](../../src/editors/slide.menus.ts)。文件菜单与 [Sheets](sheets.md) 相同。

作用于选中对象的条目通过选区桥接实现：菜单从 SDK 的 `ISlideDrawingStateService` 读取当前选中的对象，没有选中对象时提示无法执行。「计划实现」表示 SDK 有对应能力但还没接。2026-11-19 在浏览器里执行并从编辑模型读回了结果：新建幻灯片、按版式新建、上移、移至开头和末尾、更改背景、插入形状和文本框、删除幻灯片、缩放，以及全选、粗体开关、字号、页面对齐、垂直居中、组合与取消组合、创建副本、置于底层、删除对象。标 ⚠ 的条目还没有在浏览器里验证。

| 菜单 | Google 条目 | 判定 | 实现或原因 |
| --- | --- | --- | --- |
| 编辑 | Undo、Redo | 可用 | Facade `undo`、`redo` |
| 编辑 | Cut、Copy、Paste | 可用 ⚠ | `SlideCutSelectionOperation`、`SlideCopySelectionOperation`、`PasteCommand` |
| 编辑 | Paste without formatting、Find and replace | 置灰 | SDK 不支持 |
| 编辑 | Select all、Delete、Duplicate | 可用 | 选区桥接。创建副本会偏移 20 像素并选中副本 |
| 查看 | Slideshow | 可用 | 放映服务 |
| 查看 | Mode、Motion、Grid view、Show ruler、Guides、Show filmstrip | 置灰 | SDK 不支持 |
| 查看 | Comments | 置灰 | 等服务端 |
| 查看 | Show speaker notes | 置灰 | 计划实现，SDK 有 `setSpeakerNotes` |
| 查看 | Theme builder、Snap to、Live pointers | 不出现 | Google 专属或无对应能力 |
| 查看 | Zoom、Full screen | 可用 | 缩放操作、浏览器全屏 |
| 插入 | Image | 可用 ⚠ | 选择本地图片后调用 `insertImageAsync` |
| 插入 | Text box | 可用 | `insertShape` 加文本 |
| 插入 | Shape | 可用 | `insertShape`，矩形、圆角矩形、椭圆、三角形、菱形、右箭头、星形 |
| 插入 | Diagram、Line | 置灰 | 计划实现，SDK 有 `insertSmartArt` 和线条形状 |
| 插入 | Table、Chart | 置灰 | 需要 `slides-table`、`slides-chart` 插件 |
| 插入 | Word art、Video、Audio、Link、Slide numbers | 置灰 | SDK 不支持 |
| 插入 | Comment | 置灰 | 等服务端 |
| 插入 | New slide | 可用 | `appendSlide` |
| 插入 | Help me visualize、Building blocks、Special characters、Animation、Create a slide、Templates、Placeholder | 不出现 | Google 专属或无对应能力 |
| 格式 | Text › 粗体、斜体、下划线、删除线、字号 | 可用 | 形状文本的 `setBold` 等方法，勾选状态来自选中文本 |
| 格式 | Align & indent › 左、中、右、上、中、下 | 可用 | `setHorizontalAlign`、`setVerticalAlign` |
| 格式 | Line & paragraph spacing、Bullets & numbering、Image、Borders & lines、Format options | 置灰 | 计划实现 |
| 格式 | Table | 置灰 | 需要 `slides-table` 插件 |
| 格式 | Clear formatting | 置灰 | SDK 不支持 |
| 幻灯片 | New slide | 可用 | `appendSlide` |
| 幻灯片 | Create a slide | 可用 | 按 SDK 的 8 种预置版式新建 |
| 幻灯片 | Duplicate slide、Transition | 置灰 | 计划实现 |
| 幻灯片 | Delete slide | 可用 | `deleteSlide`，保留最后一页。已知问题：撤消不会恢复被删除的页面 |
| 幻灯片 | Move slide | 可用 | `moveSlide`，上移、下移、移至开头、移至末尾 |
| 幻灯片 | Change background | 可用 | `setBackground`，5 种纯色 |
| 幻灯片 | Skip slide、Apply layout、Change theme | 置灰 | SDK 不支持。SDK 只能按版式新建，不能给已有页面换版式 |
| 幻灯片 | Beautify as image、Templates、Edit theme | 不出现 | Google 专属 |
| 排列 | Order › 置于顶层、置于底层 | 可用 | `ReorderSlideElementsCommand` |
| 排列 | Align、Center on page | 可用 | 相对页面对齐 |
| 排列 | Group、Ungroup | 可用 | `group`、`ungroup` |
| 排列 | Distribute、Rotate | 置灰 | 计划实现 |
| 工具 | Spelling、Accessibility | 置灰 | SDK 不支持 |
| 工具 | Notification settings | 置灰 | 等服务端 |
| 顶层 | Extensions | 不出现 | Google 专属 |

## 工具栏

新建幻灯片、撤消、重做、缩放、文本框、图片、形状、粗体、斜体、下划线、文字颜色、背景。放映按钮在标题栏右侧。

与 Google 的差距：打印、格式刷、选择工具、线条、版式、主题、切换效果这些按钮还没有。
