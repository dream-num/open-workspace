# 单品首页对照表

七款产品的首页（`#/doc`、`#/smartdoc`、`#/sheet`、`#/slide`、`#/base`、`#/board`、`#/pdf`）共用一个组件 [ProductHome](../src/platform/home/ProductHome.tsx)，布局对照 Google Docs、Sheets、Slides 的首页。尺寸和颜色于 2026-11-19 从线上页面读取计算样式得到，写在 [home.css](../src/platform/home/home.css) 里。Base、Board、PDF 在 Google 没有对应首页，沿用同一布局。

## 布局与实测值

| 区域 | Google 的实测值 | 本应用 |
| --- | --- | --- |
| 顶栏 | 高 64px，白底，内边距 8px。菜单按钮 48px 圆形，图标 `#444746`。产品名 22px，`#1f1f1f`。搜索框最宽 720px、高 48px、底色 `#f0f4f9`，文字 16px，占位文字是 Search | 相同。右侧是语言切换和应用宫格（Drive 加六款产品），Google 在这里放账号头像，本地版没有账号 |
| 抽屉 | 宽 280px，阴影 `0 0 16px rgba(0,0,0,.3)`，0.25 秒滑入。标题行高 64px。条目高 40px，左内边距 24px，右侧圆角 20px，文字 14px/500。分隔线 `#ebebeb`，上下各 6px | 相同。条目是 Docs、Sheets、Slides、Base、Board、PDF，然后是 Settings、Help & Feedback，再是 Drive。底部 Google 放隐私权政策和服务条款，这里显示「本地工作区 · 保存在此设备上」 |
| 模板带 | 通栏底色 `#f0f4f9`。内容宽 1140px。标题 16px，行高 64px。模板预览 Docs 144×185、Sheets 173×130、Slides 173×98，边框 `#c4c7c5`，圆角 4px。说明文字两行，14px，第一行 500 | 相同。Base、Board 用 Sheets 的比例，PDF 用 Docs 的比例 |
| 最近文件标题行 | 高 64px，滚动时吸附在顶栏下方。标题 16px/500。右侧依次是所有者筛选、列表和网格切换、排序、文件选择器 | 相同 |
| 文件卡片 | 宽 210px，间距 20px，最多 5 列。缩略图 Docs 208×263、Sheets 208×157、Slides 208×119。边框 `#c4c7c5`，悬停时变为蓝色。标题 14px/500，`#444746`。时间 12px | 相同。列数随窗口宽度从 5 降到 2 |
| 菜单 | 圆角 4px，上下内边距 6px。筛选和排序的条目高 34px，文件菜单的条目高 40px、带图标 | 相同 |

列表布局和各个对话框没有实测，沿用上面的字号、颜色和间距。Google 的产品图标和四色加号是商标，这里都是自己画的：产品图标是产品色浅色底的圆角方块，图形用同一颜色的深色（列表和菜单里尺寸小，只留图形）；加号是四个胶囊围着一个空心，用 Univer 标志里的四种蓝绿色。

## 入口对照

| Google 的入口 | 本应用 | 说明 |
| --- | --- | --- |
| 主菜单按钮 | 打开抽屉 | 点击抽屉外或按 Esc 关闭 |
| 搜索 | 按名称筛选本产品的文件 | 输入时隐藏模板带，标题变为「搜索结果」。`/` 或 `Cmd/Ctrl+K` 聚焦 |
| Start a new document | 空白文件和模板 | Docs 7 个入口，Sheets 和 Slides 各 6 个，和 Google 首行的数量一致。Smart Docs 4 个。Base、Board、PDF 只有空白文件 |
| Template gallery | 展开或收起全部模板 | Google 会进入分类模板库。这里模板少，直接在原处展开 |
| ⋮ › Hide all templates | 隐藏模板带 | 隐藏后右下角出现新建按钮，在 Settings 里恢复，和 Google 一致 |
| Owned by anyone / Owned by me / Not owned by me | 所有者筛选 | 本地版的文件都属于当前用户，「Not owned by me」为空并说明原因。接入服务端后按真实所有者筛选 |
| List view / Grid view | 切换布局 | 列表按今天、昨天、过去 7 天、过去 30 天、更早分组。偏好保存在浏览器中，和 Drive 页面共用 |
| 排序 | Last opened by me、Last modified by me、Last modified、Title | 本地版里前两个「by me」和不带「by me」的结果相同。卡片上的时间随排序显示「Opened」或「Modified」，没打开过的文件显示「—」 |
| Open file picker | 文件选择器 | 逐级浏览文件夹和项目，只列出本产品的文件 |
| 卡片 ⋮ › Rename | 重命名 | |
| 卡片 ⋮ › Remove | 移至回收站 | 可在 Drive 的回收站恢复 |
| 卡片 ⋮ › Open in new tab | 在新标签页打开 | |
| 卡片 ⋮ › Available offline | 置灰，开关显示为开 | 本地版的文件本来就保存在设备上 |
| 抽屉 › Settings | 语言、是否显示模板、是否转换上传的文件、离线说明 | 和 Drive 页面共用一个设置对话框。「转换上传的文件」对应 Google Drive 设置里的 Convert uploads |
| 抽屉 › Help & Feedback | 快捷键、文件保存位置、Univer 文档链接 | 没有反馈通道 |
| 抽屉 › Drive | 回到 Drive 首页 `#/` | Drive 的右上角有应用入口，可以回到各产品的首页 |
| 编辑器左上角的产品图标 | 回到该产品的首页 | 和 Google 编辑器的「Docs home」一致，离开前先保存 |

## 缩略图

Google 把表格的缩略图画成打印页面的上半部分：页面宽 8.5 英寸，左右各留 0.7 英寸、上方留 0.75 英寸的白边，所以卡片里的内容四周有留白（204px 宽的卡片上左右各 17px、上方 18px），底部被裁掉。Sheets 和 Base 的文件卡片按同样的比例留白，Drive 的卡片也一样。Docs 的缩略图是整页，白边在页面里；Slides 铺满。

模板和文件的缩略图由 [Thumbnail](../src/apps/office/Thumbnail.tsx) 根据模板定义或编辑器保存的文字预览绘制，不加载编辑器。Docs 画成一页纸，Sheets 画成网格并显示模板公式的计算结果，Slides 画成首页幻灯片。模板的配色集中在 [templates.ts](../src/apps/office/templates.ts) 的 `templateStyles`，编辑器按同一套配色生成真实内容，所以缩略图和打开后的文件一致。Base、Board、PDF 目前没有内容预览，显示产品图标。

工作区服务能画封面时，打开并关闭过的文件改为显示真实的第一页，示意图只在封面出现之前使用。见 [covers.md](covers.md)。

文件卡片上的示意图按真实封面的比例画：表格是 640px 宽的网格（行高 24px、11pt 字），文档是 794px 宽的页面（11pt 正文、28pt 标题），幻灯片是 16:9 的画面。这样还没有封面的文件和已经有封面的文件放在一起看是一致的。模板带保留原来放大的画法。
