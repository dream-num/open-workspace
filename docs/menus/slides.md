# Slides 菜单对照表

对照对象是 Google Slides，菜单结构于 2026-11-19 从线上界面采集。判定规则见[需求文档 1.6](../architecture.md)，定义在 [slide.menus.ts](../../src/apps/office/slide.menus.ts)，装配和选区桥接在 [slide.ts](../../src/apps/office/slide.ts)。文件菜单与 [Sheets](sheets.md) 相同。

- **选区桥接**：作用于选中对象的条目从 SDK 的 `ISlideDrawingStateService` 读取当前选中的对象，没有选中对象时提示无法执行。
- **验证方式**：2026-11-19 用无头 Chrome 对开发服务逐项执行，并从演示文稿模型读回结果。打开面板或对话框的条目核对了界面内容。标 ⚠ 的条目还没有验证。

| 菜单 | Google 条目 | 判定 | 实现或原因 | 验证 |
| --- | --- | --- | --- | --- |
| 文件 | Print | 可用 | `slide.operation.print-open` | 命令成功 ⚠ 没有核对预览内容 |
| 文件 | Import | 可用（需运行 `pnpm serve`） | `importSlideToSnapshotAsync`，接受 pptx、ppt，作为新演示文稿打开 | pptx 往返后页数和文字一致 |
| 文件 | Download › Microsoft PowerPoint (.pptx) | 可用（需运行 `pnpm serve`） | `exportSlideBySnapshotAsync` | 下载得到 zip 结构的 `.pptx` |
| 文件 | Download › PDF Document (.pdf) | 可用 | 打开打印对话框，由浏览器另存为 PDF | |
| 文件 | Download › Plain Text (.txt) | 可用 | 应用实现：各页文字，页与页之间空一行 | |
| 文件 | Download › odp、jpg、png、svg | 置灰 | SDK 不能写这些格式 | |
| 编辑 | Undo、Redo | 可用 | Facade `undo`、`redo` | 见「幻灯片」 |
| 编辑 | Cut、Copy、Paste | 可用 | `SlideCutSelectionOperation`、`SlideCopySelectionOperation`、`PasteCommand` | ⚠ 无头环境没有剪贴板权限 |
| 编辑 | Select all、Delete、Duplicate | 可用 | 选区桥接 | 已验证 |
| 编辑 | Paste without formatting、Find and replace | 置灰 | SDK 不支持 | |
| 查看 | Slideshow | 可用 | 放映服务 | 端到端测试 |
| 查看 | Presenter view | 置灰 | SDK 会在第二个窗口打开观众视图，这个窗口的页面要由应用提供，还没有做 | |
| 查看 | Motion | 可用 | `slide.operation.contextmenu.open-transition-panel` | 切换效果面板打开 |
| 查看 | Comments | 可用 | `slide.operation.open-comment-panel` | 评论面板打开 |
| 查看 | Show ruler | 可用 | `slide.operation.contextmenu.toggle-ruler` | 命令成功 |
| 查看 | Show speaker notes | 可用 | `slide.operation.contextmenu.open-speaker-notes-dialog` | 演讲者备注对话框打开 |
| 查看 | Objects on this slide | 新增 | `slide.operation.contextmenu.open-object-list-panel`，SDK 的图层面板 | 图层面板打开 |
| 查看 | Watermark | 新增 | Univer 水印插件，按文件保存 | 命令成功 |
| 查看 | Mode、Grid view、Guides、Show filmstrip | 置灰 | SDK 不支持 | |
| 查看 | Zoom、Full screen | 可用 | 缩放操作、浏览器全屏 | |
| 插入 | Image | 可用 | 选择本地图片后调用 `insertImageAsync` | ⚠ |
| 插入 | Text box | 可用 | `insertShape` 加文本 | 端到端测试 |
| 插入 | Shape | 可用 | `insertShape`，矩形、圆角矩形、椭圆、三角形、菱形、右箭头、星形、线条 | 四种形状插入后对象数为 4 |
| 插入 | Table | 可用 | Facade `insertTableFromData`，2×2 到 5×5 | `getTables()` 为 1，撤消后为 0 |
| 插入 | Chart | 可用 | `slide.operation.insert.open-chart-dialog` | 图表对话框打开 |
| 插入 | Link | 可用 | `shape-text.operation.show-hyper-link-edit-popup`，作用于形状内选中的文字 | ⚠ |
| 插入 | Comment | 可用 | `slide.operation.start-comment-placement`，执行后在画布上点选位置 | 命令成功 |
| 插入 | New slide | 可用 | `appendSlide` | 端到端测试 |
| 插入 | Diagram | 置灰 | 计划实现，SDK 有 `insertSmartArt` | |
| 插入 | Word art、Video、Audio、Slide numbers | 置灰 | SDK 不支持 | |
| 格式 | Text › 粗体、斜体、下划线、删除线、字号 | 可用 | 形状文本的 `setBold` 等方法 | 已验证 |
| 格式 | Align & indent | 可用 | `setHorizontalAlign`、`setVerticalAlign` | 已验证 |
| 格式 | Bullets & numbering | 可用 | 文档的列表命令，作用于正在编辑的形状文字 | ⚠ |
| 格式 | Format options | 可用 | `slide.operation.contextmenu.open-shape-panel` | 形状格式面板含填充、位置 |
| 格式 | Line & paragraph spacing、Table、Borders & lines、Clear formatting | 置灰 | SDK 不支持 | |
| 格式 | Image | 置灰 | 计划实现，SDK 有图片裁剪 | |
| 幻灯片 | New slide、Create a slide | 可用 | `appendSlide`，8 种预置版式 | 已验证 |
| 幻灯片 | Duplicate slide | 可用 | `AddSlidePageCommand`，复制当前页的数据 | 页数 1 → 2，副本含原有的 2 个对象 |
| 幻灯片 | Delete slide | 可用 | `RemoveSlidePageCommand`，保留最后一页 | 删除后撤消，页面恢复 |
| 幻灯片 | Move slide | 可用 | `moveSlide` | 已验证 |
| 幻灯片 | Change background | 可用 | `slide.operation.contextmenu.open-background-panel` | 背景格式面板含纯色、渐变、图片 |
| 幻灯片 | Transition | 可用 | 同「Motion」 | |
| 幻灯片 | Change theme | 可用 | `slide.operation.change-theme`，SDK 预置的 12 套主题 | 命令成功 ⚠ 没有核对配色 |
| 幻灯片 | Skip slide、Apply layout | 置灰 | SDK 不支持 | |
| 排列 | Order › 置于顶层、上移一层、下移一层、置于底层 | 可用 | `slide.operation.arrange-drawing` | 命令成功 |
| 排列 | Align、Center on page | 可用 | 相对页面对齐 | 已验证 |
| 排列 | Distribute › 水平、垂直 | 可用 | 应用实现，需要选中至少三个对象 | 三个对象的间距变为相等 |
| 排列 | Rotate › 顺时针、逆时针、水平翻转、垂直翻转 | 可用 | `setTransform` | 读回旋转 90°、`flipX` |
| 排列 | Group、Ungroup | 可用 | `group`、`ungroup` | 已验证 |
| 工具 | Spelling、Accessibility | 置灰 | SDK 不支持 | |
| 工具 | Notification settings | 置灰 | 等服务端 | |
| 顶层 | Extensions | 不出现 | Google 专属 | |

## 工具栏

新建幻灯片｜撤消、重做、打印、格式刷｜缩放｜文本框、图片、形状｜字体｜字号（减号、数字、加号）｜粗体、斜体、下划线、文字颜色｜链接、评论｜背景、主题、切换效果。工具和 Google Slides 一样只显示图标，最后三项是文字。表格和图表只在 Insert 菜单里。放映按钮在标题栏右侧。

与 Google 的差距：选择工具、线条和版式按钮没有（SDK 没有对应的命令）。文字格式一直显示，Google 只在选中文本框时显示。

## 已知限制

复制幻灯片时，表格和图表的副本与原件指向同一份数据，改一个另一个也会变。普通形状、文本和图片不受影响。
