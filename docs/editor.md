# 编辑器界面对照表

七款编辑器共用一个外壳 [editor.tsx](../src/editors/editor.tsx)，样式在 [ui.css](../src/ui/ui.css)。对照对象是 Google 的编辑器外壳（Docs、Sheets、Slides 相同），2026-11-19 在 2152px 宽的窗口里从 Google Slides 读取尺寸。菜单内容的对照见 [menus](menus)。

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
| 图标 | 大多数一级条目有图标 | 图标集中在 [menuIcons.ts](../src/ui/menuIcons.ts)，按条目 ID 对应，产品的菜单定义不用改。用的是 lucide 图标，形状和 Google 的 Material 图标不完全一样 |
| 面板 | 白底，圆角 0 4px 4px 4px，阴影 `0 2px 6px 2px rgba(0,0,0,.15)` | 相同，最小宽度 280px |

## 原来右上角的「Download snapshot」

这个按钮占着 Google 放 Share 的位置，现在去掉了。Univer 快照在 **File › Download › Univer snapshot (.univer.json)**，Drive 里对编辑器文件选「下载」也是这个格式。

## 还没有的

- 头像和账号菜单、Share 对话框、版本记录面板，都等服务端。
- 工具栏没有逐项对照 Google 的图标和顺序，沿用上一轮的定义。
- Base 和 Board 保留 SDK 自己的工具条，标题栏以下不是 Google 的布局。
