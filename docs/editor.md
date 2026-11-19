# 编辑器界面对照表

七款编辑器共用一个外壳 [Editor.tsx](../src/platform/editor/Editor.tsx)，样式在 [ui.css](../src/platform/ui/ui.css)。对照对象是 Google 的编辑器外壳（Docs、Sheets、Slides 相同），2026-11-19 在 2152px 宽的窗口里从 Google Slides 读取尺寸。菜单内容的对照见 [menus](menus)。

## 标题栏实测值

| 部位 | Google | 本应用 |
| --- | --- | --- |
| 整体 | 标题和菜单两行共 60px，背景 `#f8fafd`，下面是 40px 的工具栏胶囊（左右 16px，圆角 28px，`#f0f4f9`） | 相同。工具栏在 y=66，Google 是 65 |
| 产品图标 | 48px 圆形链接在 (8, 7)，图标 36px，回到该产品的首页 | 相同。图标是本应用自己的产品标记 |
| 文件名 | x=54、y=10，高 24px，18px 字，宽度随文字 | 相同。用一个隐藏的同字号副本撑开输入框 |
| 名称后的图标 | 星标、移动、云状态，各 28px，间距 4px | 相同。移动打开移动对话框。云图标表示已保存到本地，保存中在图标旁显示「Saving…」，失败时变成重试按钮 |
| 菜单栏 | x=54、y=34，按钮高 24px，内边距 2px 7px，14px 字 | 相同 |
| 右侧 | 版本记录和评论两个 42px 圆形按钮，Slides 另有 Slideshow 胶囊，Share 是 `#c2e7ff` 的 40px 分体胶囊，最右是头像 | 版本记录置灰（等服务端）。评论按钮执行该产品的 View › Comments，没有评论的产品不显示。Share 打开一个小菜单：Share with others 置灰，Copy link 可用。没有账号，所以没有头像。Meet 和 Gemini 不出现 |

## 菜单

| 项目 | Google | 本应用 |
| --- | --- | --- |
| 条目 | 高 32px，18px 图标在 x=13，文字从 x=38 开始，14px 字 | 相同 |
| 图标 | 大多数一级条目有图标，子菜单用实心小三角 | 图标集中在 [menuIcons.ts](../src/platform/ui/menuIcons.ts)，按条目 ID 对应，产品的菜单定义不用改。图标是 Material Symbols，子菜单同样是小三角 |
| 面板 | 白底，圆角 0 4px 4px 4px，阴影 `0 2px 6px 2px rgba(0,0,0,.15)` | 相同，最小宽度 280px |

## 工具栏

2026-11-19 在 2152px 宽的窗口里从 Google Docs、Sheets、Slides 各一个可编辑的文件读取了工具栏的 DOM 尺寸和顺序。组件是 [Toolbar.tsx](../src/platform/ui/Toolbar.tsx)，各产品的条目在同名的 `.menus.ts` 里。

| 部位 | Google | 本应用 |
| --- | --- | --- |
| 按钮 | 30×30 的盒子，每 32px 一个，圆角 4px，图标 20px | 相同，图标是 Material Symbols，20px |
| 分隔线 | 1×20，`#c4c7c5`，左右各 3px，跨过分隔线的两个按钮相距 9px | 相同 |
| 下拉框 | 14px/500 的 Google Sans，`rgb(31 31 31 / 70%)`。文字从 +11px 开始，宽度固定（样式 80px、字体 55px），放不下就省略。三角在文字后 5px。整体样式 122px、字体 97px、缩放 75px | 相同，缩放 76px |
| 字号 | 减号 24×24、输入框 34×24、加号 24×24，间距 3px，共 88px | 相同，输入数字后回车生效 |
| 箭头的留白 | 下拉箭头不贴边：工具栏下拉框的三角离右边 13px，对齐这类图标加三角的按钮约 6px，编辑模式 12px | 相同。全应用带箭头的控件都按这个规则量过一遍：设置里的语言下拉框原来用浏览器自带的箭头，贴着边框，现在自己画，离右边 12px；首页的「Owned by anyone」从 5px 调到 8px；编辑模式从 0 调到 12px |
| 带菜单的按钮 | 颜色、边框、函数、「123」更多格式：32px，没有三角。对齐、换行、旋转：图标加三角共 39px。列表和合并单元格是拆分按钮：30px 的按钮加 12px 的三角 | 相同 |
| 选中的按钮 | `#d3e3fd` | 相同 |
| 展开的列表 | 白底，圆角 4px，条目高 32px | 相同，用的是菜单的同一套尺寸 |
| 两端 | 最左边是 100×38 的「Menus」搜索框（Alt+/），输入后列出匹配的菜单项。最右边 Docs 有编辑模式（Editing），三款都有收起菜单的箭头（Ctrl+Shift+F） | 相同。搜索框列出最多 8 个匹配的菜单项和它所在的菜单，回车执行，不可用的条目置灰。编辑模式只有 Editing 可选，Suggesting 和 Viewing 置灰（SDK 没有建议模式，只读视图还没接）。收起后标题和菜单栏隐藏，只留工具栏 |
| 顺序 | 缩放在第一组里，前面没有分隔线。Docs 从对齐到清除格式是一组。Slides 的 Background、Theme、Transition 各自用分隔线隔开 | 相同 |

各产品的条目：

| 产品 | Google 的工具栏 | 本应用 |
| --- | --- | --- |
| Docs | 撤消、重做、打印、拼写检查、格式刷、缩放 ｜ 样式 ｜ 字体 ｜ 字号 ｜ 粗体、斜体、下划线、文字颜色、突出显示颜色 ｜ 链接、评论、图片 ｜ 对齐、行距、核对清单、项目符号、编号、减少缩进、增加缩进、清除格式 ｜ 输入工具 | 相同。拼写检查和输入工具不出现（SDK 没有）。删除线只在 Format › Text 里 |
| Sheets | 撤消、重做、打印、格式刷、缩放 ｜ 货币、百分比、减少小数位、增加小数位、123 ｜ 字体 ｜ 字号 ｜ 粗体、斜体、删除线、文字颜色 ｜ 填充颜色、边框、合并 ｜ 水平对齐、垂直对齐、换行、旋转 ｜ 链接、评论、图表、筛选、筛选视图、函数 | 相同。筛选视图不出现。下划线只在 Format › Text 里 |
| Slides | 新幻灯片 ｜ 撤消、重做、打印、格式刷、放大、缩放 ｜ 选择、文本框、形状、线条 ｜ 评论 ｜ Background ｜ Layout ｜ Theme ｜ Transition | 工具只显示图标，最后三项是文字。选择、线条、Layout 不出现（SDK 没有对应的命令）。字体、字号、粗体等文字格式一直显示，Google 只在选中文本框时显示 |

### 组件

编辑器的工具栏和菜单栏用 [Base UI](https://base-ui.com) 的无样式组件（`@base-ui/react` 1.9.0）：下拉列表、菜单和子菜单、颜色面板、字号输入。它负责定位、键盘操作和焦点，样式是上面这些实测值。弹层关闭后焦点回到编辑器，选完颜色、样式或菜单项可以接着打字；在菜单栏里左右移动时焦点留在菜单栏里。

Drive、单品首页和标题栏的弹出菜单，以及对话框，也都用 Base UI：弹出菜单和对话框在 [src/platform/overlays](../src/platform/overlays)，Drive 的菜单在 [menus.tsx](../src/apps/drive/menus.tsx)。Base UI 放进首页脚本会超出体积预算（实测 Popover 压缩后 40 KB，加上 Menu 63 KB，再加 Dialog 66 KB），所以这两处各是一个单独的分块，随首页一起开始下载；到达之前按钮照常显示，这时按下去会在代码到达后立刻打开。首页脚本仍是 91 KB 左右。

### 图标

界面上的图标来自 [Material Symbols](https://fonts.google.com/icons)（Outlined，字重 400，Apache-2.0），也就是 Google 编辑器用的那一族。[scripts/icons.mjs](../scripts/icons.mjs) 里有一张表，写明代码里的每个图标名用哪个 symbol；运行 `node scripts/icons.mjs` 会从 `@material-symbols/svg-400` 读出路径，生成 [src/platform/ui/icons](../src/platform/ui/icons)，每个图标一个模块，所以每个页面只带自己用到的图标。[symbol.tsx](../src/platform/ui/symbol.tsx) 把路径包成组件，接受原来 lucide 图标的那些属性，调用的地方没有改。

没有换的只有七个产品图标里的图形（Docs、Sheets 等），它们是本应用自己的标志，仍然用 lucide 的线条画。哪个 symbol 对应 Google 的哪个按钮是凭名称选的，没有逐个和 Google 的图标比对像素。

### 光标处的格式

三款产品的工具栏都显示选区的格式。Docs 的 Facade 没有读取光标格式的方法，[doc.ts](../src/apps/office/doc.ts) 直接问 SDK 的选区服务，再用 `getStyleInTextRange` 读选区覆盖的文字样式，段落样式取光标所在段落的命名样式。标题的字号按文字自己的设置显示；标题样式自带的粗体不算作按下了粗体，和 Google 一样。

和 Google 还不一样的地方：

- 项目符号和编号的小三角列出的是 SDK 的六种预设，用文字描述，Google 用的是图示。核对清单只有一种预设，没有小三角。
- 编辑模式的按钮比 Google 的窄（Google 是 161px），Suggesting 和 Viewing 不能用。

## 原来右上角的「Download snapshot」

这个按钮占着 Google 放 Share 的位置，现在去掉了。Univer 快照在 **File › Download › Univer snapshot (.univer.json)**，Drive 里对编辑器文件选「下载」也是这个格式。

## 还没有的

- 头像和账号菜单、Share 对话框、版本记录面板，都等服务端。
- 工具栏已按实测值对照，剩下的差别列在「工具栏」一节。
- Base 和 Board 保留 SDK 自己的工具条，标题栏以下不是 Google 的布局。

菜单栏有菜单打开时，编辑器区域被设为 `inert`。原因是实测到的一个问题：文件刚打开的头一两秒里，SDK 的编辑器在就绪时会把焦点拿到自己的输入框上（子菜单打开约 100 毫秒后发生），子菜单随即被关掉。`inert` 的元素拿不到焦点，菜单关闭后恢复。
