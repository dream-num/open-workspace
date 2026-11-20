# Open Workspace 产品需求与技术方案

Open Workspace 为个人和团队试用者提供一个统一的文件入口，可以整理文件，并用 Univer 打开和编辑文档、智能文档、表格、演示文稿、多维表格、白板和 PDF。文件管理页（Drive）参考 Google Drive：它装下所有产品的文件，也装图片、视频、Markdown 等任意附件，并用「项目」分组。七款产品各有单品首页和编辑器，菜单与工具栏对照 Google 的同类产品，界面由应用自建。

**当前版本**是浏览器本地单用户版，七款产品都能完成「创建 → 整理 → 编辑 → 保存 → 再次打开」，Docs、Sheets、Slides 另有模板。Univer 1.5.2 里不依赖服务端的能力已全部装配，菜单对照见 [docs/menus](menus)。服务端已经起步：仓库里的 Node 服务用 Univer Server SDK 做 Office 和 PDF 的导入导出（见 **3.4**），并用无头浏览器画文件封面（见 **3.5** 和 [covers.md](covers.md)）。Drive 的预览、项目和 Office 文件的处理见 [drive.md](drive.md)。**还没做的**是账号、跨设备文件、协作、多人评论和版本历史。

## 1. 产品需求

### 1.1 范围

| 范围内 | 对照对象 |
| --- | --- |
| 文件管理页 Drive：文件、附件预览、项目 | Google Drive。项目参照 Google 的共享云端硬盘和 univer-workspace 的空间 |
| Docs、Sheets、Slides | Google Docs、Sheets、Slides |
| Smart Docs（智能文档） | Google Docs 的无页面格式。这里单独成品，对应 SDK 的现代文档：一页到底、按块书写 |
| Base、Board、PDF | Google 没有对应产品，参照同类产品的常见布局和 SDK 自带界面 |
| 服务端：账号、空间与目录、权限、协作、评论、版本历史、导入导出 | Google Drive 的共享与版本行为 |

**不在本文范围。** Google Workspace 的邮件、日历、会议、聊天、表单、站点等其他产品。Apps Script 与扩展程序。移动端编辑（保留移动端导航）。Univer SDK 没有提供的编辑能力，按 **1.6** 处理。

### 1.2 核心用户场景

| 场景 | 用户操作 | 完成条件 |
| --- | --- | --- |
| 从统一入口管理工作资料 | 在首页查看跨类型文件，搜索或进入文件夹，也可切换到列表视图 | 能找到目标文件，看到类型和活动时间，并用对应编辑器或预览打开 |
| 从单品首页开始工作 | 进入七款产品任一首页，选择空白文件或模板 | 创建同类型的新文件，立即打开编辑器，原模板还能再次使用 |
| 继续上次工作 | 从「最近打开」、星标、文件夹或单品首页进入原文件 | 各入口指向同一个文件 ID，名称、位置和内容来自同一份数据 |
| 用熟悉的菜单编辑 | 在编辑器顶部按 Google 的菜单位置找到操作 | 可用项执行真实操作并可撤销，SDK 不支持的项置灰或不出现 |
| 清理和恢复文件 | 移入回收站、恢复或确认永久删除 | 常规视图与回收站状态一致。恢复后可继续编辑或下载原内容 |
| 交付本地文件 | 下载上传的原文件，或导出编辑器内容 | 下载内容可以在对应工具中使用，界面明确显示实际导出的格式 |
| 与他人协作（服务端阶段） | 登录后把文件链接发给另一位成员 | 两个独立浏览器看到同一份内容并实时同步，无权限的成员无法读取或提交 |

### 1.3 页面与入口

| 路由 | 页面 | 主要内容 |
| --- | --- | --- |
| `#/` | Drive 首页 | 布局对照 Google Drive：搜索、新建菜单、建议的文件。逐项对照见 [drive.md](drive.md) |
| `#/files`、`#/folder/:id` | 我的文件、文件夹 | 当前层级文件和子目录、父目录面包屑、文件操作与视图切换 |
| `#/projects`、`#/project/:id` | 项目列表、项目 | 项目是和「我的文件」并列的顶层容器，里面可以建文件夹和任何文件。侧栏列出全部项目 |
| `#/recent`、`#/starred`、`#/trash`、`#/storage` | 最近打开、星标、回收站、存储空间 | 按日期分组的访问记录、星标集合、回收站的恢复和永久删除、按大小排列的上传件和浏览器存储用量 |
| `#/doc`、`#/smartdoc`、`#/sheet`、`#/slide`、`#/base`、`#/board`、`#/pdf` | 七个单品首页 | 布局对照 Google Docs 首页：顶栏和搜索、抽屉（产品列表、设置、帮助、Drive）、模板带、最近文件的网格或列表、所有者筛选、排序和文件选择器。逐项对照见 [home.md](home.md) |
| `#/file/:id` | 编辑器或 Drive 预览 | 编辑器文件加载对应的 Univer 编辑器。上传件进入 Drive 预览：图片、视频、音频、PDF、Markdown 和文本直接显示，其他类型提供下载。无效链接显示提示和返回入口 |

桌面优先展示侧栏、菜单栏与完整工具栏，`Cmd/Ctrl+K` 聚焦工作区搜索。窄屏收起工作区侧栏，保留搜索、新建和类型导航，编辑器菜单栏与工具栏可横向浏览。验证以 Chrome 桌面编辑和移动端导航为基线。

### 1.4 文件管理行为

- **创建与上传。** 文件夹或项目内创建的文件落在当前位置，工作区和单品首页创建的文件落在根目录。上传件按 Blob 原样保存，名称、类型和大小可查，图片在上传时生成缩略图。
- **Office 文件。** 上传的 `.xlsx`、`.docx`、`.pptx`、`.pdf` 默认原样保存，和 Google Drive 一致。「打开方式」用对应编辑器打开：在原件旁边生成一个转换后的编辑器文件，原件不动。设置里打开「转换上传的文件」后，Word、Excel、PowerPoint 文件上传时直接变成编辑器文件。两种方式都由工作区服务转换。
- **项目。** 项目只能在顶层，不能移动到别处。文件和文件夹可以移入项目或项目里的文件夹。项目进回收站时里面的内容一起隐藏。
- **查找与展示。** 搜索按文件名匹配。工作区可以跨类型查找，单品首页限制在对应类型。提供类型筛选、按名称或活动时间排序、列表和网格切换。视图偏好保存在浏览器中。
- **整理。** 重命名、移入文件夹、加星和取消星标从文件操作菜单进入。名称和位置变化保留原文件 ID。移动时校验目标目录可用，并阻止把文件夹移入自身或后代。
- **最近打开。** 成功加载编辑器或上传文件预览后记录打开时间。「最近打开」按打开时间排序，文件内容的修改时间独立记录。
- **回收站。** 文件夹进回收站时，其子项随之从常规视图隐藏。恢复后可重新访问该目录及其可用子项。永久删除前显示确认，成功后同时删除对应目录记录和内容。
- **反馈。** 空目录、零搜索结果、文件不可用、存储失败分别给出明确提示。成功反馈在存储提交后显示。永久删除使用明确的危险动作文案。

### 1.5 编辑器功能

七款编辑器共用标题栏（产品图标、文件名、星标、移动、保存状态，右侧是版本记录、评论和 Share）、菜单栏和工具栏。产品图标和 Google 编辑器一样回到该产品的首页。撤销重做、缩放和下载沿用现有实现。格式命令作用于当前选区，控件反映当前内容状态，动作不可用时说明原因。

| 产品 | 当前已实现 | 还没有的 |
| --- | --- | --- |
| **Sheets** | Excel、CSV、TSV 导入和导出（需要工作区服务）、单元格编辑和公式、排序、过滤器、数据验证、条件格式、查找替换、链接、图片、评论、备注、表格、图表、数据透视表、迷你图、行列分组、形状、切片器、保护范围、命名范围、交替颜色、打印 | 协作、版本历史等服务端。边框线型。详见 [对照表](menus/sheets.md) |
| **Docs** | 分页文档。Word 导入和导出（需要工作区服务）、段落样式、列表、表格、图片、链接、形状、图表、LaTeX 公式、计算公式、高亮块、代码块、引用、内容控件、目录、脚注和尾注、分隔符、页眉页脚、页面设置、评论、查找替换、字数统计、打印 | 协作、版本历史等服务端。工具栏不回显光标处格式。详见 [对照表](menus/docs.md) |
| **Smart Docs** | 不分页的文档，和 Docs 共用一套编辑器和菜单，只出现不依赖分页的条目，另有分栏。Word 文件可以导入成智能文档 | 目录、脚注和尾注、分隔符、页眉页脚、页面设置需要分页，不提供 |
| **Slides** | 版式、文本框、形状、图片、表格、图表、主题、背景、切换效果、演讲者备注、评论、对象对齐分布旋转翻转和层级、复制和删除页面（可撤消）、放映、打印、PowerPoint 导入和导出（需要工作区服务） | 协作、版本历史等服务端。演示者视图、SmartArt、行间距。详见 [对照表](menus/slides.md) |
| **Base** | SDK 的 Base 界面：表、视图、字段、筛选、分组、排序、仪表盘。应用提供标题栏、菜单、评论和水印入口，Excel 和 CSV 导入导出（需要工作区服务） | 版本历史等服务端。SDK 没有打印 |
| **Board** | SDK 的 Board 界面：形状与文本、思维导图、表格、图表、手写。应用提供标题栏、菜单、评论、打印，导出 PNG、JPEG 和 PowerPoint（PPTX 需要工作区服务，导出当前页） | 版本历史等服务端。SDK 不支持导入 Office 文件。素材库需要应用提供素材 |
| **PDF** | 新建空白 PDF，插入文本框、段落、列表、表格、分隔线、图片和页面，批注工具（突出显示、下划线、删除线、手绘），属性面板，缩放，打印。已有的 PDF 经工作区服务导入后可以编辑。详见 [对照表](menus/pdf.md) | SDK 没有评论和版本历史 |

### 1.6 菜单对照规则

菜单栏的结构、顺序、名称和快捷键以 Google 对应产品为准。每个菜单项按下表判定，结果记录在每款产品的菜单对照表 `docs/menus/<product>.md` 中，实现前先填表。

| 判定 | 条件 | 界面表现 |
| --- | --- | --- |
| 可用 | 安装的 SDK 版本里有对应的公开命令或 Facade 方法，并且所需插件已注册 | 正常显示，执行真实操作，状态随选区更新 |
| 置灰 | Google 在该位置有此项，SDK 暂无能力，或依赖尚未交付的阶段（如共享、版本历史） | 显示但不可点，悬停说明原因 |
| 不出现 | 与本产品无关的 Google 专属能力（扩展程序、Apps Script、邮件发送等） | 不占位置 |

| 产品 | 顶层菜单 |
| --- | --- |
| Docs | 文件、编辑、查看、插入、格式、工具、帮助 |
| Sheets | 文件、编辑、查看、插入、格式、数据、工具、帮助 |
| Slides | 文件、编辑、查看、插入、格式、幻灯片、排列、工具、帮助 |
| PDF | 文件、编辑、查看、插入、排列、工具、帮助 |
| Base | 文件、编辑、查看、帮助，其余操作留在 SDK 自带的界面里 |
| Board | 文件、编辑、查看、插入、帮助，其余操作留在 SDK 自带的画布工具条里 |

判定「可用」的依据是安装包的类型声明和运行时的命令注册结果，不凭记忆。一个 Facade 方法存在不代表功能插件已注册，对照表里要同时记录命令 ID 和所需插件。

### 1.7 数据范围

本地版的数据归浏览器配置和站点来源所有。刷新和重新打开同一来源可以恢复已保存内容。换设备、换浏览器配置或清除站点数据后，需要另外保留导出的文件。

当前有原始上传件下载和 `.univer.json` 快照导出。项目内通过 IndexedDB 恢复编辑内容。在线共享、权限、Office 与 PDF 格式转换和跨设备同步由服务端阶段交付。

## 2. 技术架构

### 2.1 应用结构

工作区是一个平台加上装在上面的应用。平台不认识任何一个应用，应用之间也互不引用，新增功能时只在自己的目录里加东西。怎么加见 [extending.md](extending.md)。

```mermaid
flowchart TB
    subgraph Page["页面 src/"]
        Apps["应用 src/apps/*：Drive、七款编辑器，以后的视频、图片、会议、聊天、邮件"]
        List["应用清单 src/apps/index.ts"]
        Platform["平台 src/platform：文件模型与存储、路由、外壳、编辑器外壳、封面、界面组件"]
        List --> Apps --> Platform
    end
    Shared["接口定义 shared/api.ts"]
    subgraph Server["服务端 server/"]
        Main["入口 server/main.ts"]
        Modules["模块 server/modules/*：exchange、covers，以后的 meet、chat、mail"]
        Core["核心 server/core：配置、上下文、身份"]
        Main --> Modules --> Core
    end
    Platform --> Shared
    Modules --> Shared
```

| 层 | 位置 | 职责 |
| --- | --- | --- |
| 应用清单 | [src/apps/index.ts](../src/apps/index.ts) | 唯一列出全部应用的地方，顺序就是启动器里的顺序。新工作区的示例文件在 [samples.ts](../src/apps/samples.ts) |
| 应用 | `src/apps/<应用>/` | 每个应用一份清单（manifest）：名称、颜色、图标、页面，以及它创建的文件类型。文件类型声明怎么打开、缩略图、封面怎么画、能从哪些上传文件转换 |
| 平台 | [src/platform](../src/platform) | 应用共用的一切。启动器、地址、新建菜单、类型筛选、「打开方式」都由清单生成，不写死任何应用 |
| 接口定义 | [shared/api.ts](../shared/api.ts) | 页面和服务端之间的路由、状态和数据类型，只写一份，两边都引用 |
| 服务端 | [server](../server) | 入口只负责启动模块、汇总状态、监听端口。每个模块自己注册路由（给页面）、声明工具（给 MCP 客户端）、报告状态、释放资源。谁在调用由核心统一判定 |

依赖方向由 [scripts/boundaries.mjs](../scripts/boundaries.mjs) 检查，在 `pnpm check` 里运行：平台引用了应用、应用引用了另一个应用、服务端模块引用了另一个模块，都会失败。

Vite 负责开发和静态构建，React 负责外壳与界面。首页与单品首页只读目录元数据和轻量预览，打开文件才加载对应的编辑器和样式。清单随首页加载，所以只放名称、颜色和组件；重的东西（编辑器、SDK）由应用用 `import()` 延迟加载。构建结束时 [scripts/budget.mjs](../scripts/budget.mjs) 检查入口脚本的体积，超出预算（见 **5.3**）构建失败。

平台里的模块：

| 模块 | 职责 |
| --- | --- |
| [应用与文件类型](../src/platform/apps.ts) | 清单的类型定义和已安装应用的查询：按地址找应用，按文件类型找打开它的应用 |
| [工作区外壳](../src/platform/workspace.tsx) | 读取文件目录，按地址显示应用页面或打开文件。`#/file/:id` 交给文件类型所属的应用，`#/<应用>` 是应用自己的页面，其余地址归主应用（Drive）。应用没有安装的文件留在目录里，打开时说明原因 |
| [文件模型](../src/platform/model.ts) 和 [本地存储](../src/platform/storage.ts) | 文件身份、文件夹关系、回收站判定、存储事务和跨标签页通知。文件夹和项目是目录自身的类型，其他类型都来自应用 |
| [编辑器外壳](../src/platform/editor/Editor.tsx) 和 [编辑器接口](../src/platform/editor/session.ts) | 一个打开的文件周围的一切：标题栏、菜单栏、工具栏、保存、重命名、移动、星标、详情、导入导出入口。编辑器是一个模块，只要实现接口里的挂载、菜单和工具，外壳不关心它用什么做成。对照表见 [editor.md](editor.md) |
| [应用首页](../src/platform/home) | 创建文件的应用共用的首页：模板、最近文件、搜索、设置。对照表见 [home.md](home.md) |
| [共用外壳](../src/platform/shell.tsx) 和 [共用样式](../src/platform/styles.css) | 应用图标、启动器、弹出菜单、文件对话框（新建、重命名、移动、永久删除）、下载，以及配色变量、按钮和对话框样式 |
| [文件封面](../src/platform/covers.tsx) 和 [缩略图](../src/platform/Miniature.tsx) | 决定什么时候向服务要封面，缩小、保存并显示；没有封面时显示应用提供的示意图。见 [covers.md](covers.md) |
| [上传文件](../src/platform/uploads.ts) 和 [文件详情](../src/platform/FileDetails.tsx) | 上传件的类型判断、图标和缩略图，哪些应用能打开它；文件信息对话框 |
| [界面组件](../src/platform/ui) 和 [语言包](../src/platform/i18n) | 菜单栏与工具栏组件、菜单定义的类型、Material Symbols 图标（由 `scripts/icons.mjs` 生成）、中英文文案。工具栏和菜单栏用 Base UI 的无样式组件 |
| [服务端客户端](../src/platform/server.ts) | 询问服务端有哪些模块在运行。没有服务端时应用照常工作，依赖某个模块的入口在它出现后才可用 |

现有的应用：

| 应用 | 职责 |
| --- | --- |
| [Drive](../src/apps/drive) | 主应用。文件管理页（导航、筛选、网格和列表、选择、菜单、上传）和上传件的预览页。它拥有 `upload` 这个文件类型。对照表见 [drive.md](drive.md) |
| [Office](../src/apps/office) | 基于 Univer 的七款编辑器，在 [manifest.tsx](../src/apps/office/manifest.tsx) 里各声明为一个应用。[registry.ts](../src/apps/office/registry.ts) 按产品加载模块并把 SDK 的事件翻译给编辑器外壳；[session.ts](../src/apps/office/session.ts) 是 Univer 会话比平台接口多出来的部分（Facade 和命令）。菜单与工具栏在各产品的 `*.menus.ts` 里，[shared.ts](../src/apps/office/shared.ts) 是共用条目，[templates.ts](../src/apps/office/templates.ts) 是模板，[Thumbnail.tsx](../src/apps/office/Thumbnail.tsx) 画示意图 |

### 2.2 Univer 1.5.2 集成

`@univerjs/*` 与 `@univerjs-pro/*` 固定同一个精确版本 **1.5.2**，独立发版的包（如 `@univerjs/icons`）随依赖解析。装配方式照搬 [`all-unit` 示例](https://github.com/dream-num/univer-collaboration-examples/tree/52d0b5b/examples/all-unit)，它与本项目同为 1.5.2，覆盖全部六种 Unit。

| 产品 | 装配方式 | 已注册的能力 |
| --- | --- | --- |
| Sheets | preset 模式。核心 preset 启用公式栏、关闭 SDK 工具栏，再加 10 个功能 preset 和 Pro 的 Advanced preset | 绘图、条件格式、过滤、链接、数据验证、查找替换、备注、排序、表格、评论；Pro：透视表、切片器、打印、图表、透视图、分组、形状、迷你图。另注册十字高亮和水印插件 |
| Docs | preset 模式。核心 preset 关闭 SDK 头部、工具栏和页脚，再加绘图、链接、评论 preset 和 Pro 的 Advanced preset | Pro preset：打印、脚注尾注、计算公式。另注册查找替换、目录、分栏、高亮块、图表、代码块、LaTeX、列表、引用、内容控件、形状、表格、水印插件 |
| Slides | 插件模式 | 图表、表格、评论、打印、水印 |
| Base | 插件模式，Pro 公式引擎、RPC 主线程与 Worker | 仪表盘、评论、水印 |
| Board | 插件模式 | 思维导图、表格、图表、手写、LaTeX、评论、打印和图片导出 |
| PDF | 插件模式。`pdfs-editor` 依赖协作核心插件，需先注册 | 编辑、打印 |

Advanced preset 会同时注册 Office 转换的客户端插件，没有服务端时它不发请求。依赖服务端的客户端包（协作、版本历史、各产品的转换客户端、评论数据源）已经安装，在服务端阶段注册。完整清单以 [package.json](../package.json) 为准。

- **插件模式的四件事相互独立。** 插件注册、`/facade` 副作用导入、样式和语言包要分别到位。`UniverLicensePlugin` 在所有 Pro 插件之前注册。
- **Sheets 和 Docs 用 preset，其余用插件模式。** 没有 preset 的插件通过 `createUniver` 的 `plugins` 选项追加，同一个插件不重复注册。
- **命令按 ID 引用。** 功能插件的许多命令没有从包里导出，菜单用命令 ID 调用，并在运行时确认已注册。
- **命令注册有先后。** 不少功能插件在编辑器渲染完成或进入稳定阶段后才注册命令，菜单在每个生命周期阶段重新生成一次，否则这些条目会被误判为不可用。
- **新文档默认分页。** SDK 新建文档的默认值是无页面格式，应用改用分页格式的空白快照，与 Google Docs 一致。
- **空白内容。** Base、Board、PDF、Slides 的空白快照分别来自 `getBasesEmptySnapshot`、`getBoardsEmptySnapshot`、`getPdfsEmptySnapshot`、`getSlidesEmptySnapshot`。
- **资料优先级。** 安装包的类型声明，其次 docs.univer.ai，其次示例仓库 `main`，最后是各包 README。早于当前发布线的资料只作迁移参考。

### 2.3 自建界面层

应用自己实现一套与 `@univerjs/ui` 职责相同的界面层，Univer 只负责画布、编辑模型和它自带的产品面板。**Univer 自带界面保持原样，不覆盖它的样式。** 这包括画布、公式栏、单元格与文本编辑器、SDK 功能面板和弹层、Base 的视图与字段界面、Board 的画布工具条。`UniverUIPlugin` 仍然注册，因为各产品的 UI 插件依赖它提供的服务，按产品关闭它的头部、工具栏和页脚。

| 界面层部件 | 对应 `@univerjs/ui` 的概念 | 职责 |
| --- | --- | --- |
| 工作台外壳 | Workbench | 标题栏、菜单栏、工具栏、内容区和状态区的布局，七款产品共用 |
| 菜单定义 | 菜单 schema | 每款产品一份按 Google 结构编排的菜单数据：位置、名称、命令 ID、快捷键、判定状态 |
| 命令与状态桥 | `ICommandService`、菜单项的 `hidden$`、`disabled$`、`activated$`、`value$` | 用 `hasCommand` 确认命令已注册。优先复用 SDK 菜单项暴露的状态流回显选区格式，没有状态流的项读取 Facade |
| 菜单与工具栏组件 | Ribbon、下拉与子菜单 | 多级菜单、分隔、勾选、快捷键提示、置灰说明，键盘可完整操作 |
| 浮层 | Dialog、Confirm、Message、Notification | 应用自己的操作（重命名、移动、导入导出、共享）使用自建组件 |
| 快捷键 | `IShortcutService` | 只注册应用外壳的操作。编辑快捷键仍由 SDK 处理 |
| 图标 | 图标注册 | 应用按钮使用 `lucide-react` |
| 语言 | 语言包与 `setLocale` | 应用文案提供 en-US 和 zh-CN 两套，切换时同步切换 SDK 语言。默认跟随浏览器语言，无法识别时用英文，选择保存在浏览器中。SDK 的中文语言包随编辑器按需加载 |

菜单条目的定义见 [menu.ts](../src/platform/ui/menu.ts)。除了名称、快捷键和执行函数，条目还可以声明两种随状态变化的行为：`labelFor` 让文字跟随状态（「创建过滤器」与「移除过滤器」），`blocked` 让条目在当前状态下置灰并说明原因（无页面格式下的脚注）。

界面层目前用带 `ow-` 前缀的普通 CSS 和 CSS 变量实现，见 [ui.css](../src/platform/ui/ui.css)，不依赖 Tailwind。安装 Tailwind CSS v4 后再决定是否迁移，迁移时只加载 `theme` 和 `utilities`，省略 Preflight 全局重置。Univer 的类名带 `univer-` 前缀、变量带 `--univer-tw-` 前缀，不会与应用侧撞名。[Tailwind Preflight](https://tailwindcss.com/docs/preflight#disabling-preflight)

**迁移规则。** Tailwind v4 的工具类位于层叠层内，现有 [styles.css](../src/platform/styles.css) 没有分层，未分层规则的优先级高于任何分层规则。迁移时先把旧样式整体放入比 `utilities` 更低的层，再按组件删除旧规则，避免工具类写了不生效。

配色与 Google Workspace 保持一致。取值于 2026-11-19 从 Google Drive 和 Google Sheets 的线上界面逐项读取，集中定义在 [styles.css](../src/platform/styles.css) 开头的 `--g-*` 变量，工作区和编辑器共用这一套变量。文件类型用 Google 的产品色区分，同时保留可读名称。字体优先使用 Google Sans 和 Roboto，本机没有时回退到现有字体。Univer 侧从完整默认 `Theme` 派生主色后在初始化时传入。SDK 的主题变量写在文档根节点上，同一页面只使用一套主题。

### 2.4 工具栏状态与交互

- **选区。** 鼠标点格式按钮时保留画布选区。键盘进入和退出工具栏时要能看到焦点，并在完成操作后继续编辑。
- **状态。** 格式按钮区分选中、未选中和不可用。Sheets 按活动单元格回显，不扫描整个选区。禁用状态来自实际编辑上下文。撤销和重做沿用 SDK 记录。Slides 内部的文本编辑和放映状态由产品服务负责。
- **交互。** 图标按钮提供可读名称与提示。菜单可用键盘打开、选择与关闭。有多级选项的控件在窄屏上保留同等操作入口。

## 3. 数据与保存

文件目录和内容由工作区服务保存，[files 模块](../server/modules/files) 提供接口，数据在 `.data/workspace.sqlite`，上传件的字节在 `.data/blobs/`。目录的规则（文件夹不能移进自己、删除要先进回收站等）写在 [shared/files.ts](../shared/files.ts) 里，是纯函数，服务端和页面用的是同一份。页面通过 [storage.ts](../src/platform/storage.ts) 读写，它后面有两个实现：[服务端](../src/platform/storage/remote.ts) 和 [浏览器](../src/platform/storage/local.ts)。

- 服务端有 `files` 模块时用服务端。浏览器第一次连上一个没有文件的服务端时，把自己原有的文件和内容搬过去，中断了下次接着搬。
- 没有服务端的页面（比如静态托管的演示）用浏览器的 IndexedDB，下面 **3.1** 说的就是这种情况。
- 用过服务端的浏览器在服务端不在时不退回本地那份，而是提示服务没有运行：把一份旧文件当成工作区显示出来更糟。

封面是各浏览器自己的缓存，始终在 IndexedDB 里。

### 3.1 本地数据模型

| 存储 | 键 | 内容 |
| --- | --- | --- |
| IndexedDB `files` | 文件 ID | 类型、名称、父目录 ID、创建及修改时间、内容最近一次保存的时间、最近打开时间、星标、回收站时间、模板、水印文字、轻量预览与上传件元信息 |
| IndexedDB `content` | 同一文件 ID | 七款产品保存各自的 SDK 快照。上传文件保存原始 Blob |
| IndexedDB `covers` | 同一文件 ID | 文件封面：WebP 图片、宽高、画它时的内容版本。数据库版本 2 新增，见 [covers.md](covers.md) |
| localStorage | 用户界面偏好键 | 文件列表的网格或列表、是否显示模板、是否转换上传的文件、界面语言 |

`parentId` 为 `null` 时表示根目录。同一路由在移动和重命名后仍指向原文件。文件类型在现有的 `doc`、`sheet`、`slide`、`folder`、`upload` 之外增加 `base`、`board`、`pdf`、`smartdoc` 和 `project`，属于新增取值，现有数据无需迁移。此前在 Docs 里切到无页面格式的文档，下次打开时自动归到 Smart Docs。`project` 的 `parentId` 始终为 `null`。编辑器文件带 `importName` 时，内容库里存的还是 Office 原件的字节，编辑器首次打开时经工作区服务转换成快照并清掉这个字段。预览内容从编辑模型或模板生成。新建编辑文件时先写目录，首次挂载时写入编辑器快照。上传件的目录记录与 Blob 在同一事务写入。

### 3.2 保存、并发和异常

1. 编辑器监听当前 Unit 的 SDK mutation，批量合并短时间内的编辑。当前的防抖窗口为 360 毫秒。
2. 快照和预览在同一 IndexedDB 事务保存。界面按最近一次成功提交显示保存状态。失败时保留当前会话内容并显示错误和重试入口，窄屏同样保留。
3. 应用内返回文件列表和导出前等待待保存内容写入。隐藏页面或卸载时尽力提交。浏览器关闭时，尚未落盘的修改会触发浏览器支持的离开提示。
4. 文件目录完成写入后通过 BroadcastChannel 通知其他标签页刷新。本地同一文件在多个窗口同时编辑时，以最后提交的快照为准。
5. 若另一标签页已将文件或父目录移入回收站，存储事务拒绝迟到的快照写入，以免旧编辑器重新写回已删除或回收的内容。
6. 需要改存储结构时使用版本化升级，并用已有快照验证打开、编辑和重新保存。

### 3.3 服务端

现在的服务端是 [server/main.ts](../server/main.ts) 启动的模块：`exchange`（Office 和 PDF 转换，见 **3.4**）、`covers`（文件封面，见 **3.5**）、`files`（文件目录和内容）、`office`（用无界面的 Univer 新建和修改文档，给 MCP 工具用），以及打开账号时的 `identity`（用户、会话、OIDC 登录）。所有入口经过 [server/core/identity.ts](../server/core/identity.ts) 得到调用者：本地模式是固定的一位用户，有账号时是登录的人，每个人只看得到自己的文件；模块的工具通过 `POST /workspace-api/mcp` 提供给 MCP 客户端。账号、登录方式和 MCP 的设计见 [identity-and-mcp.md](identity-and-mcp.md)。数据在 `.data/` 下。下面是多人协作阶段的设计，届时身份、产品库、鉴权各是一个模块，接在同一套机制上。

服务端用 Univer Server SDK 在自己的 Node 后端里组装，不部署独立的 Univer 服务。应用拥有用户、权限、目录、存储和部署，SDK 负责 OT、修订、快照、会话和房间。装配以 [`all-unit` 示例](https://github.com/dream-num/univer-collaboration-examples/tree/52d0b5b/examples/all-unit)的 `server/main.ts` 为起点，再把示例里的固定用户、全部放行和进程内任务换成真实实现。

```text
Transport (HTTP/WS) -> Endpoint (协议、会话、房间) -> Service (生命周期、OT) -> Database Adapter
```

| 模块 | 归属 | 内容 |
| --- | --- | --- |
| 身份 | 应用 | 登录与会话。在 `transport.use()` 里从会话写入 `userID`，不信任客户端传来的用户、成员或修订号 |
| 产品库 | 应用 | 空间、目录树、文件名、星标、最近打开、回收站、成员与角色。与协作库分开存放，只保存 `unitId`，不保存快照或变更 |
| 协作 | SDK | `collaboration-transport-node`、`-endpoint`、`-service` 和 SQLite 适配器。六种 Unit 都支持实时协作 |
| 鉴权 | 应用 + SDK 钩子 | 同时安装 `readUnitData`、`joinUnit`、`submitChangeset` 三个钩子，并实现 `batch_allowed` 接口，四处使用同一套权限规则。创建、删除和恢复 Unit 同样校验 |
| 文件 | SDK | File Service 与 File Endpoint。图片和附件按文件 ID 引用，不以 Base64 写入 Unit |
| 转换 | SDK | Exchange Service 与 `exchange-node`。PDF 转换需要显式导入 `@univerjs-pro/exchange-node/pdf` 并安装对应的原生绑定 |
| 评论与版本历史 | SDK | 各自独立的 Service、Endpoint 和适配器，读写权限要单独配置 |

各产品在服务端阶段能拿到的能力不同，界面按此决定入口显示还是置灰。其中评论和打印不依赖服务端，本地版已经可用：评论保存在文件快照里，只有本机一位作者，多人评论、通知和 @ 提及要等评论服务。

| 能力 | Sheets | Docs | Slides | Base | Board | PDF |
| --- | --- | --- | --- | --- | --- | --- |
| 实时协作 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| 导入导出 | ✓ | ✓ | ✓ | ✓ | 仅导出 PPTX | ✓ |
| 评论 | ✓ | ✓ | ✓ | ✓ | ✓ | 无 |
| 版本历史 | ✓ | ✓ | ✓ | ✓ | ✓ | 无 |
| 打印 | ✓ | ✓ | ✓ | 无 | ✓ | ✓ |

- **创建文件是应用自己的接口。** 先鉴权、写入产品记录和权限，再用服务端生成的 Unit ID 调用 `createUnitFromData()`。协作协议只打开已存在的 Unit。
- **导入导出界面由应用实现。** SDK 自 1.2.0 起不再内置导入导出菜单和进度提示，由 **2.3** 的界面层提供，转换请求走服务端的 Exchange 接口。
- **客户端接入。** 浏览器端注册协作插件后用 `univerAPI.getCollaboration().loadSheetAsync(unitId)` 等方法加载已有 Unit，不在每次访问时新建空白文件。WebSocket 身份通过一次性会话票据传递。
- **运行环境。** 示例工程要求 Node.js 24 以上，SQLite 适配器在安装时编译原生模块。本项目当前声明的是 22.12，进入服务端阶段时以各包的 `engines` 为准升级。
- **从本地版迁移。** 以稳定的文件 ID 为纽带，把 IndexedDB 中的目录和快照导入服务端。验证上传原件、已有快照、文件层级均可恢复。

### 3.4 导入导出服务（已实现）

仓库里的 [server/main.ts](../server/main.ts) 按 Univer 官方的 `exchange` 示例装配 Server SDK：协作 Service、File Service（SQLite 元数据加本地文件）、Exchange Service 和它们的 Endpoint，全部跑在一个 Node 进程里，不需要 Docker。数据写在 `.data/`，不进版本库。

| 项目 | 说明 |
| --- | --- |
| 启动 | `pnpm dev` 先启动它，等它开始监听再启动页面；单独启动用 `pnpm serve`，`pnpm dev` 运行期间不需要再开（脚本不叫 `server`：`pnpm server` 是 pnpm 自带的命令，不会运行脚本，也没有任何输出）。监听 `127.0.0.1:3010`，端口被占用时直接说明原因并退出。开发服务和预览服务把 `/universer-api` 和 `/workspace-api` 代理过去，浏览器只访问页面自己的源 |
| 客户端 | Sheets 和 Docs 的 Advanced preset 自带转换客户端，配置 `universerEndpoint` 即可。Slides、Base、PDF 注册 `UniverExchangeClientPlugin` 和各自的转换客户端。菜单调用 Facade 的 `import…ToSnapshotAsync` 和 `export…BySnapshotAsync` |
| 文件怎么存 | 导入得到的快照作为新文件存进浏览器的 IndexedDB，导出时把当前快照发给服务转换。服务端只保留转换用的临时文件，协作数据库目前是空的 |
| 支持的格式 | 导入：xlsx、xls、csv、tsv（Sheets、Base），docx、doc（Docs 按传统文档导入，Smart Docs 按现代文档导入），pptx、ppt（Slides），pdf（PDF）。导出：xlsx、docx、pptx、pdf |
| Board | Exchange Service 不接受白板，转换客户端也就用不上。服务自己加了一个接口 `POST /workspace-api/export/board`，用 `exchange-node` 的 `exportToBuffer` 把白板快照转成 PPTX：当前页变成一张幻灯片，空白页没有可导出的内容。PNG 和 JPEG 由浏览器端的打印插件导出，不需要服务 |
| Drive 里的 Office 文件 | 「打开方式」和「转换上传的文件」把原件的字节交给一个临时的编辑器实例，走同一条导入路径，结果存成编辑器文件。见 [drive.md](drive.md) |
| 没开服务时 | Import 和需要转换的 Download 条目置灰，提示运行 `pnpm serve`，其他功能不受影响 |
| 授权和额度 | 服务端读环境变量 `UNIVER_LICENSE` 和 `UNIVER_LICENSE_KEY`。没有这对授权时走免费档，每月只能成功导出 10 次，导入不计数。`pnpm license:sync` 会把 univer-workspace 公开的开发授权写进 `.env.local` |
| 自检 | `node scripts/exchange-smoke.mjs` 对运行中的服务做一次 CSV → 快照 → XLSX → 快照的往返 |

### 3.5 文件封面（已实现）

同一个服务还负责画文件封面：`POST /workspace-api/cover/:kind` 收到快照，用 Univer 的渲染运行时在无头浏览器里画出第一页，返回 PNG。封面在关闭编辑器之后生成，文件列表发现封面缺失或过期时补画，打开文件时不生成。时机的依据、每种文件画什么、运行条件和限制都写在 [covers.md](covers.md)。需要先运行一次 `pnpm build:render`，本机要有 Chrome、Chromium 或 Edge。

## 4. 授权

Slides、Base、Board、PDF 属于 Univer Pro，Sheets 和 Docs 现在也注册了 Pro 的 Advanced preset，所以七款编辑器都需要授权。没有授权时功能仍可运行，界面带水印，部分操作受限。本项目在本地开发时沿用 [univer-workspace](https://github.com/dream-num/univer-workspace/tree/5b1641b) 内置的运行时开发授权。

| 项目 | 现状 |
| --- | --- |
| 浏览器授权 | univer-workspace 的 `apps/workspace/web/src/features/editor/features/license.ts`，导出 `UNIVER_LICENSE` |
| 服务端授权 | univer-workspace 的 `apps/workspace/server/src/integrations/univer/license.ts`，导出 `UNIVER_LICENSE` 与 `UNIVER_LICENSE_KEY` |
| 授权域名 | `localhost`、`127.0.0.1`、`app` |
| 有效期 | 2026-11-03 签发，2027-02-03 到期，每 90 天轮换一次 |

- **接入方式。** 授权内容通过 `VITE_UNIVER_LICENSE` 注入浏览器构建，写在 `.env.local` 中，该文件已被 `.gitignore` 排除。`pnpm license:sync` 从公开的 univer-workspace 仓库读取授权并写入 `.env.local`，轮换后重新运行即可。授权内容不提交到本仓库。
- **注册顺序。** `UniverLicensePlugin` 在所有 Pro 插件之前注册。七款编辑器的装配共用同一个注册入口。
- **域名限制。** 开发服务必须通过 `localhost` 或 `127.0.0.1` 访问。部署到其他域名需要另行申请授权。
- **服务端。** univer-workspace 的文档说明 SDK 1.3 起协作与转换服务会校验授权和密钥，缺失时降级到免费额度。进入服务端阶段时用安装的包确认这一行为。

## 5. 质量要求与验收

### 5.1 验收场景

| 场景 | 验收动作和结果 |
| --- | --- |
| 文件目录完整流程 | 创建两层目录并上传文件，重命名、加星、移动后可通过搜索和文件夹找到同一记录。下载内容与原件一致 |
| 回收站与异常 | 回收含文件的目录后，其子文件从常规搜索隐藏。恢复后可重新打开。确认永久删除后，旧链接显示文件不可用 |
| 单品首页和模板 | 依次访问七个单品首页，从空白入口创建文件，有模板的产品再从模板创建一个。初始内容与所选入口一致，各文件独立保存 |
| 菜单对照 | 逐项核对每款产品的菜单对照表。可用项执行后内容变化且可撤销，置灰项不可点并有说明，结构和顺序与 Google 一致 |
| Sheets 编辑 | 编辑公式及其引用单元格，计算结果正确。应用数字和单元格格式后检查快照。刷新后验证公式和格式，公式栏与工作表标签仍可操作 |
| Docs 编辑 | 输入中文并跨段选择后应用格式。检查选区、撤销、保存与重新打开的结果 |
| Slides 编辑 | 新增页面、切换版式、插入文本框和形状，修改后进入及退出放映。重开文件后核对页面顺序与对象内容 |
| Base、Board、PDF 编辑 | 各创建一个文件并完成一次有代表性的编辑：Base 增加字段和记录，Board 添加形状和文本，PDF 插入文本框。刷新后内容仍在 |
| 保存失败和退出 | 制造可恢复的本地存储写入失败，确认当前编辑内容仍在会话中，重试后状态恢复。应用内返回前验证最新一次编辑已落盘 |
| 协作与权限（服务端阶段） | 两个独立浏览器打开同一文件，一端的编辑在另一端出现。只读成员无法提交，无权限成员无法读取或进入房间 |
| 导入导出 | 在 Drive 上传 `.xlsx`、`.docx`、`.pptx`、`.pdf`，用「打开方式」转换为编辑器文件，内容可编辑，原件保留。导出后用对应工具打开。白板导出 PPTX |
| Drive 预览和项目 | 上传图片、视频、音频、PDF、Markdown、文本和一个无法预览的文件，逐个打开核对。新建项目，在里面建文件夹和文件，把「我的文件」里的文件移进去，回收项目后内容一起隐藏 |
| 视觉和无障碍 | 在桌面和窄屏核对导航与菜单。用键盘完成打开文件、切换工具、选择菜单和关闭弹窗。按钮名称、焦点和选中状态清楚 |
| 语言切换 | 在中文和英文之间切换，工作区、菜单栏、工具栏和 SDK 自带界面同步变化，刷新后保持所选语言 |
| 授权 | 通过 `localhost` 打开七款编辑器，画面无水印 |

### 5.2 验收方式

验收以浏览器走查为主，在本机运行的开发服务上逐条执行 **5.1**，每个场景保留截图和读回的数据作为证据。

| 手段 | 用途 |
| --- | --- |
| 在浏览器中操作页面 | 走完整用户流程：点击菜单、输入内容、切换页面、刷新后复查 |
| 读回编辑模型 | 开发模式下把当前编辑器的 `univerAPI` 挂到 `window`，用它读取快照，核对内容和格式确实写入，而不只是看画面 |
| 页面内注入 | 让 IndexedDB 写入暂时失败以验证保存失败场景。派发输入法合成事件验证中文输入不丢字、不重复 |
| 调整窗口宽度 | 验证窄屏导航与菜单 |
| 两个独立的浏览器上下文 | 验证协作同步和权限 |

- **输入法的边界。** 合成事件能覆盖输入结果，覆盖不了真实输入法的候选窗位置和手感，这一项保留为人工抽查。
- **构建与自动化测试。** `pnpm build` 做类型检查和生产构建，`pnpm test:e2e` 运行 21 条 Chrome 测试，并启动预览服务和工作区服务；其中账号的两条另外启动一个用 OIDC 登录的工作区服务和一个测试用的提供方（[tests/accounts.spec.ts](../tests/accounts.spec.ts)），命令见 [README](../README.md)。每个阶段结束时运行一次，新增场景优先补进 [端到端测试](../tests/workspace.spec.ts)，并增加一个窄屏视口。
- **构建内存。** 七款编辑器全量装配后，生产构建的内存峰值约 5 GB，超过 Node 默认的堆上限，构建脚本因此指定了 `--max-old-space-size=8192`。在 8 GB 内存的机器上用这个上限构建，三次里有两次被系统终止，改用 `node --max-old-space-size=6000 node_modules/vite/bin/vite.js build` 后通过。
- **2026-11-19 的结果。** 在 Linux 上用未注入浏览器授权的生产构建运行，工作区服务带开发授权并构建了渲染页面，14 条测试全部通过。菜单逐项验证用的是同一环境的开发服务，结果记在各产品的对照表里。带授权的画面和真实剪贴板、系统打印对话框要在本机浏览器里复查。
- **真实依赖。** 逐项验收使用真实 SDK 与编辑器。测试替身仅用于网络、时间、文件系统或不可用的原生平台边界。

### 5.3 性能预算

以下为建议值，确认后作为回归门槛。基线取自现有生产构建。

| 指标 | 当前（2026-11-19，全量装配后） | 预算 |
| --- | --- | --- |
| 首页入口脚本（gzip） | 90 KB，构建时由 `scripts/budget.mjs` 检查。单品首页和预览页按需加载；中文词典改为用到时才取（约 11 KB），中文用户在首帧之前多取这一个文件；图标每个一个模块，入口只带 Drive 用到的那些。Base UI 只在编辑器的模块里 | 不超过 100 KB |
| 进入文件列表时加载的编辑器模块 | 0 | 保持 0，编辑器与语言包随文件打开按需加载 |
| 编辑器公共模块（gzip） | 2.9 MB，打开任一编辑器时加载 | 待定。这个模块混入了不是每款产品都需要的代码，拆分后再定预算 |
| 各产品自己的模块（gzip） | Sheets 466 KB、Docs 311 KB、Slides 50 KB、Base 59 KB、Board 435 KB、PDF 213 KB | 各自独立分块，互不拖累 |
| 首次可编辑时间 | 未记录 | 七款产品各记录一次冷启动基线，后续回归不超过 20% |

## 6. 实施顺序

| 步骤 | 工作内容 | 状态 |
| --- | --- | --- |
| 0. 准备 | 安装依赖，接入开发授权，启动开发服务 | 完成 |
| 1. 界面层 | 实现 **2.3** 的工作台、菜单、工具栏和浮层 | 完成 |
| 2. 菜单对照 | 为七款产品填写菜单对照表并逐项实现 | 完成，未验证的条目在对照表里标了 ⚠ |
| 3. 新产品 | 接入 Base、Board、PDF 的本地编辑、单品首页和文件类型 | 完成 |
| 3a. 全量能力 | 装配 Univer 1.5.2 里不依赖服务端的全部插件 | 完成 |
| 3b. 单品首页 | 七个单品首页按 Google Docs 首页重做，编辑器的产品图标回到单品首页 | 完成，对照见 [home.md](home.md) |
| 3c. Drive 功能和文档拆分 | 附件预览、项目、Office 文件的打开方式和上传转换。无页面文档拆成 Smart Docs。白板导出 PPTX | 完成，见 [drive.md](drive.md) |
| 3d. Drive 和编辑器界面对照 | Drive 页面按 Google Drive 实测值重做，选择和菜单的行为跟着改。编辑器标题栏按 Google 编辑器实测值重做，菜单加图标，File 菜单补上 Share、Email、Move、Make available offline、Details | 完成，见 [drive.md](drive.md) 和 [editor.md](editor.md) |
| 4a. 导入导出服务 | `server/main.ts` 装配 Server SDK 的协作、File 和 Exchange 服务，编辑器的 Import 和 Download 接到它 | 完成，见 **3.4** |
| 4b. 文件封面 | 服务用 `@univer-cli` 的渲染运行时在无头浏览器里画封面。关闭编辑器后生成，列表显示时补画，按内容版本缓存 | 完成，见 **3.5** 和 [covers.md](covers.md) |
| 4. 服务端 | 按 **3.3** 实现身份、产品库、协作、文件、评论和版本历史，前端切换到服务端数据 | 未开始。客户端包已安装 |
| 5. 验收 | 按 **5.2** 走完全部场景，核对性能预算，同步 README | 本地部分已做，带授权的复查和服务端场景未做 |

依赖清单以 [package.json](../package.json) 为准，全部 `@univerjs/*`、`@univerjs-pro/*` 和 `@univer-cli/*` 固定在 1.5.2。改动依赖后运行 `pnpm install`。服务端依赖在步骤 4 开始时另行安装。

## 7. 待确认与已知限制

| 事项 | 说明 |
| --- | --- |
| 本地源码参考 | 使用 `~/Documents/GitHub/univer-pro`（dev 分支，2026-11-11，包版本标为 1.4.0），包含全部七款产品。`~/repos` 下的 0.6.x 检出不作参考。源码与安装包不一致时以安装包的类型声明为准 |
| Base、Board、PDF 脱离协作运行 | 已验证。三款产品只注册协作核心插件、不接协作客户端，可以在本地新建、编辑和保存 |
| 打开已有 PDF | 运行 `pnpm serve` 后，在 Drive 里对上传的 PDF 选「用 PDF 打开」，或在编辑器里用 File › Import |
| Board 的 Office 导入、PDF 评论与版本历史、Base 打印 | SDK 未提供。Board 的 PPTX 导出每次只有当前页 |
| 文档的两种格式 | 分成两个产品：Docs 是分页文档，Smart Docs 是不分页的现代文档。脚注、尾注、分隔符、页眉页脚只在 Docs 里，分栏只在 Smart Docs 里。两种格式之间不提供切换，SDK 的切换命令会丢掉页眉页脚等分页内容 |
| Drive 和编辑器外观 | 已对照实测。没量的部分：Drive 的预览页、Google 的列表视图（取自 Storage 页）、编辑器工具栏的图标和顺序 |
| Slides 演示者视图 | SDK 在第二个窗口打开观众视图，这个窗口的页面要由应用提供，还没有做 |
| Board 素材库 | 插件已安装，需要应用提供素材包，没有接入 |
| 公共模块偏大 | 见 **5.3**，待拆分 |
| 服务端授权校验 | 两份资料说法不一致，以安装的包为准，见 **4** |
| 右键菜单 | 先沿用 SDK 的右键菜单，是否按 Google 重做在步骤 2 完成后评估 |
| 多窗口同时编辑同一文件 | 本地版以最后提交为准，不提示冲突。服务端阶段由协作解决 |

## 参考资料

- Univer SDK 选型、版本与授权、Web SDK 与 Server SDK 的装配规则。[dream-num/skills · 0bb65e5](https://github.com/dream-num/skills/tree/0bb65e5)
- 六种 Unit 的插件装配与服务端组装。[univer-collaboration-examples · 52d0b5b](https://github.com/dream-num/univer-collaboration-examples/tree/52d0b5b)，重点是 `all-unit`、`permissions`、`file-service`、`exchange`
- 产品库与协作库分离、编辑器按 Unit 类型组织、开发授权的管理方式。[univer-workspace · 5b1641b](https://github.com/dream-num/univer-workspace/tree/5b1641b/apps/workspace/docs)
- 导航、创建与编辑流程。[Google Drive 文件管理](https://support.google.com/drive/answer/2424384) · [Google Docs 单品入口](https://support.google.com/docs/answer/7068618)
