# Open Workspace 产品需求与技术方案

Open Workspace 为个人和团队试用者提供一个统一的文件入口，可以整理文件，并用 Univer 打开和编辑文档、表格、演示文稿、多维表格、白板和 PDF。文件首页参考 Google Drive 的管理流程。六款产品各有单品首页和编辑器，菜单与工具栏对照 Google 的同类产品，界面由应用自建。

**当前版本**是浏览器本地单用户版，六款产品都能完成「创建 → 整理 → 编辑 → 保存 → 再次打开」，Docs、Sheets、Slides 另有模板。**后续分三步交付**：自建界面层，并按 Google 菜单补齐已有的三款编辑器；接入 Base、Board、PDF；用 Univer Server SDK 提供账号、跨设备文件、协作、评论、版本历史与文件转换。

## 1. 产品需求

### 1.1 范围

| 范围内 | 对照对象 |
| --- | --- |
| 文件首页与文件管理 | Google Drive |
| Docs、Sheets、Slides | Google Docs、Sheets、Slides |
| Base、Board、PDF | Google 没有对应产品，参照同类产品的常见布局和 SDK 自带界面 |
| 服务端：账号、空间与目录、权限、协作、评论、版本历史、导入导出 | Google Drive 的共享与版本行为 |

**不在本文范围。** Google Workspace 的邮件、日历、会议、聊天、表单、站点等其他产品。Apps Script 与扩展程序。移动端编辑（保留移动端导航）。Univer SDK 没有提供的编辑能力，按 **1.6** 处理。

### 1.2 核心用户场景

| 场景 | 用户操作 | 完成条件 |
| --- | --- | --- |
| 从统一入口管理工作资料 | 在首页查看跨类型文件，搜索或进入文件夹，也可切换到列表视图 | 能找到目标文件，看到类型和活动时间，并用对应编辑器或预览打开 |
| 从单品首页开始工作 | 进入六款产品任一首页，选择空白文件或模板 | 创建同类型的新文件，立即打开编辑器，原模板还能再次使用 |
| 继续上次工作 | 从「最近打开」、星标、文件夹或单品首页进入原文件 | 各入口指向同一个文件 ID，名称、位置和内容来自同一份数据 |
| 用熟悉的菜单编辑 | 在编辑器顶部按 Google 的菜单位置找到操作 | 可用项执行真实操作并可撤销，SDK 不支持的项置灰或不出现 |
| 清理和恢复文件 | 移入回收站、恢复或确认永久删除 | 常规视图与回收站状态一致。恢复后可继续编辑或下载原内容 |
| 交付本地文件 | 下载上传的原文件，或导出编辑器内容 | 下载内容可以在对应工具中使用，界面明确显示实际导出的格式 |
| 与他人协作（服务端阶段） | 登录后把文件链接发给另一位成员 | 两个独立浏览器看到同一份内容并实时同步，无权限的成员无法读取或提交 |

### 1.3 页面与入口

| 路由 | 页面 | 主要内容 |
| --- | --- | --- |
| `#/` | 工作区首页 | 全局文件搜索、新建与上传、空白文件快捷入口、跨类型文件卡片 |
| `#/files`、`#/folder/:id` | 我的文件、文件夹 | 当前层级文件和子目录、父目录面包屑、文件操作与视图切换 |
| `#/recent`、`#/starred`、`#/trash` | 最近打开、星标、回收站 | 访问记录、星标集合，以及回收站的恢复和永久删除操作 |
| `#/doc`、`#/sheet`、`#/slide`、`#/base`、`#/board`、`#/pdf` | 六个单品首页 | 当前类型的空白入口、模板、文件列表、排序和搜索 |
| `#/file/:id` | 编辑器或上传文件预览 | 根据文件类型加载 Univer 编辑器或文件预览。无效链接显示提示和返回入口 |

桌面优先展示侧栏、菜单栏与完整工具栏，`Cmd/Ctrl+K` 聚焦工作区搜索。窄屏收起工作区侧栏，保留搜索、新建和类型导航，编辑器菜单栏与工具栏可横向浏览。验证以 Chrome 桌面编辑和移动端导航为基线。

### 1.4 文件管理行为

- **创建与上传。** 文件夹内创建的文件落在当前目录，工作区和单品首页创建的文件落在根目录。原始上传件按 Blob 保存，名称、类型和大小可查。普通图片支持预览，其他上传件可下载。本地版把上传的 `.xlsx`、`.docx`、`.pptx`、`.pdf` 作为原始文件管理，服务端阶段提供「转换为在线文件」。
- **查找与展示。** 搜索按文件名匹配。工作区可以跨类型查找，单品首页限制在对应类型。提供类型筛选、按名称或活动时间排序、列表和网格切换。视图偏好保存在浏览器中。
- **整理。** 重命名、移入文件夹、加星和取消星标从文件操作菜单进入。名称和位置变化保留原文件 ID。移动时校验目标目录可用，并阻止把文件夹移入自身或后代。
- **最近打开。** 成功加载编辑器或上传文件预览后记录打开时间。「最近打开」按打开时间排序，文件内容的修改时间独立记录。
- **回收站。** 文件夹进回收站时，其子项随之从常规视图隐藏。恢复后可重新访问该目录及其可用子项。永久删除前显示确认，成功后同时删除对应目录记录和内容。
- **反馈。** 空目录、零搜索结果、文件不可用、存储失败分别给出明确提示。成功反馈在存储提交后显示。永久删除使用明确的危险动作文案。

### 1.5 编辑器功能

六款编辑器共用标题栏（返回、文件名、星标、保存状态）、菜单栏和工具栏。撤销重做、缩放和下载沿用现有实现。格式命令作用于当前选区，控件反映当前内容状态，动作不可用时说明原因。

| 产品 | 当前已实现 | 交付目标 |
| --- | --- | --- |
| **Sheets** | 单元格编辑和公式计算、公式栏、工作表标签。工具栏有字体、字号、粗体、斜体、下划线、文字颜色、对齐和数字格式 | 按 Google Sheets 菜单组织入口。已确认 SDK 有接口的先做：填充色、边框、换行、垂直对齐、选区格式回显。其余逐项按 **1.6** 判定 |
| **Docs** | 文档输入与模板、段落样式、字体、字号、粗体、斜体、下划线和文字颜色 | 按 Google Docs 菜单组织入口。已确认有命令的先做：四种对齐、项目符号、编号和任务列表。链接需要新增文档超链接插件。验证光标、跨段选区、中文输入和工具栏之间的焦点行为 |
| **Slides** | 模板、缩略图、新增幻灯片、文本框、形状和放映 | 按 Google Slides 菜单组织入口。已确认有接口的先做：8 种预置版式、插入图片、形状和 SmartArt、文本格式。放映、页面和对象三个上下文各自显示合适的操作 |
| **Base** | 新建、编辑、保存和再次打开。表、视图、字段、筛选、分组、排序使用 SDK 的 Base 界面 | 新建和打开多维表格。表、字段、记录和视图的编辑使用 SDK 的 Base 界面。应用提供标题栏、文件菜单和首页 |
| **Board** | 新建、编辑、保存和再次打开。画布工具条使用 SDK 的 Board 界面 | 新建和打开白板。画布工具使用 SDK 的 Board 界面，包含形状与文本、思维导图、表格、图表和手写。应用提供标题栏、文件菜单和首页 |
| **PDF** | 新建空白 PDF，使用应用的菜单栏和工具栏插入文本框、段落、列表、表格、分隔线、图片和页面。上传的 PDF 仍按原始文件管理 | 新建空白 PDF 并插入文本框和图片。打开已有 PDF 文件需要服务端转换，随 **3.3** 交付 |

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
| Base、Board、PDF | 文件、编辑、查看、帮助，其余操作留在 SDK 自带的产品工具条里 |

判定「可用」的依据是安装包的类型声明和运行时的命令注册结果，不凭记忆。一个 Facade 方法存在不代表功能插件已注册，对照表里要同时记录命令 ID 和所需插件。

### 1.7 数据范围

本地版的数据归浏览器配置和站点来源所有。刷新和重新打开同一来源可以恢复已保存内容。换设备、换浏览器配置或清除站点数据后，需要另外保留导出的文件。

当前有原始上传件下载和 `.univer.json` 快照导出。项目内通过 IndexedDB 恢复编辑内容。在线共享、权限、Office 与 PDF 格式转换和跨设备同步由服务端阶段交付。

## 2. 技术架构

### 2.1 应用结构

```mermaid
flowchart LR
    Routes["工作区与单品首页"] --> Catalog["文件目录与预览"]
    Routes --> Shell["应用界面层"]
    Shell --> Menus["菜单栏、工具栏与浮层"]
    Menus --> Bridge["命令与状态桥"]
    Bridge --> Adapters["按产品加载的 SDK 适配"]
    Adapters --> Univer["Univer 1.5.2 画布与编辑模型"]
    Univer --> Saving["变更监听与保存"]
    Saving --> Store["IndexedDB，服务端阶段改为 Server SDK"]
    Catalog --> Store
```

Vite 负责开发和静态构建，React 负责路由外壳与应用界面。首页与单品首页只读目录元数据和轻量预览。打开文件才加载对应编辑器 SDK 与样式。一个打开的文件拥有一个 Univer 实例，切换文件时释放订阅、定时器、SDK 实例和挂载节点。

| 现有模块 | 职责 |
| --- | --- |
| [工作区页面](../src/workspace.tsx) | 路由、导航、模板入口、文件列表与文件操作 |
| [文件模型](../src/model.ts) 和 [本地存储](../src/storage.ts) | 文件身份、文件夹关系、回收站判定、存储事务和跨标签页通知 |
| [编辑器外壳](../src/editors/editor.tsx) | 标题栏、保存状态与生命周期，组合菜单栏和工具栏 |
| [会话与产品接口](../src/editors/session.ts) 和 [产品注册表](../src/editors/registry.ts) | 每款产品是一个模块，导出挂载方法、菜单和工具栏。新增产品只需加一个模块和注册表里的一行 |
| [界面层](../src/ui) 和 [语言包](../src/i18n) | 菜单栏与工具栏组件、菜单定义的类型、中英文文案 |
| [共用条目](../src/editors/shared.ts) | 文件、撤消重做、缩放、帮助等各产品共用的菜单与工具 |
| [Sheets](../src/editors/sheet.ts)、[Docs](../src/editors/doc.ts) 和 [Slides](../src/editors/slide.ts) 适配 | SDK 装配、按产品打开与保存。各自的菜单与工具栏定义在同名的 `.menus.ts` 文件中 |
| [模板](../src/templates.ts) 和 [现有样式](../src/styles.css) | 模板数据、示例目录、应用视觉样式 |

### 2.2 Univer 1.5.2 集成

`@univerjs/*` 与 `@univerjs-pro/*` 固定同一个精确版本 **1.5.2**，独立发版的包（如 `@univerjs/icons`）随依赖解析。装配方式照搬 [`all-unit` 示例](https://github.com/dream-num/univer-collaboration-examples/tree/52d0b5b/examples/all-unit)，它与本项目同为 1.5.2，覆盖全部六种 Unit。

| 产品 | 装配方式 | 当前安装情况 |
| --- | --- | --- |
| Sheets | 保留现有 `UniverSheetsCorePreset`，启用公式栏，关闭 SDK 工具栏 | 已安装 |
| Docs | 保留现有 `UniverDocsCorePreset`，关闭 SDK 头部、工具栏和页脚 | 已安装。链接需要新增 `@univerjs/preset-docs-hyper-link` |
| Slides | 插件模式，License、UI、渲染、Docs、Drawing、Slides | 已安装 |
| Base | 插件模式，`bases`、`bases-ui`、`bases-dashboard-ui`、Pro 公式引擎、RPC 主线程与 Worker | 已安装并接入 |
| Board | 插件模式，`boards`、`boards-ui`，以及思维导图、表格、图表、手写、公式插件 | 已安装并接入 |
| PDF | 插件模式，`pdfs`、`pdfs-editor`、`pdfs-ui`。`pdfs-editor` 依赖协作核心插件，需先注册 | 已安装并接入 |

- **插件模式的四件事相互独立。** 插件注册、`/facade` 副作用导入、样式和语言包要分别到位。`UniverLicensePlugin` 在所有 Pro 插件之前注册。
- **新产品用插件模式。** 现有 Sheets、Docs 的 preset 装配保持不变，同一个插件不重复注册。
- **空白内容。** Base、Board、PDF、Slides 的空白快照分别来自 `getBasesEmptySnapshot`、`getBoardsEmptySnapshot`、`getPdfsEmptySnapshot`、`getSlidesEmptySnapshot`。
- **资料优先级。** 安装包的类型声明，其次 docs.univer.ai，其次示例仓库 `main`，最后是各包 README。早于当前发布线的资料只作迁移参考。

### 2.3 自建界面层

应用自己实现一套与 `@univerjs/ui` 职责相同的界面层，Univer 只负责画布、编辑模型和它自带的产品面板。**Univer 自带界面保持原样，不覆盖它的样式。** 这包括画布、公式栏、单元格与文本编辑器、SDK 功能面板和弹层、Base 的视图与字段界面、Board 的画布工具条。`UniverUIPlugin` 仍然注册，因为各产品的 UI 插件依赖它提供的服务，按产品关闭它的头部、工具栏和页脚。

| 界面层部件 | 对应 `@univerjs/ui` 的概念 | 职责 |
| --- | --- | --- |
| 工作台外壳 | Workbench | 标题栏、菜单栏、工具栏、内容区和状态区的布局，六款产品共用 |
| 菜单定义 | 菜单 schema | 每款产品一份按 Google 结构编排的菜单数据：位置、名称、命令 ID、快捷键、判定状态 |
| 命令与状态桥 | `ICommandService`、菜单项的 `hidden$`、`disabled$`、`activated$`、`value$` | 用 `hasCommand` 确认命令已注册。优先复用 SDK 菜单项暴露的状态流回显选区格式，没有状态流的项读取 Facade |
| 菜单与工具栏组件 | Ribbon、下拉与子菜单 | 多级菜单、分隔、勾选、快捷键提示、置灰说明，键盘可完整操作 |
| 浮层 | Dialog、Confirm、Message、Notification | 应用自己的操作（重命名、移动、导入导出、共享）使用自建组件 |
| 快捷键 | `IShortcutService` | 只注册应用外壳的操作。编辑快捷键仍由 SDK 处理 |
| 图标 | 图标注册 | 应用按钮使用 `lucide-react` |
| 语言 | 语言包与 `setLocale` | 应用文案提供 en-US 和 zh-CN 两套，切换时同步切换 SDK 语言。默认跟随浏览器语言，无法识别时用英文，选择保存在浏览器中。SDK 的中文语言包随编辑器按需加载 |

界面层目前用带 `ow-` 前缀的普通 CSS 和 CSS 变量实现，见 [ui.css](../src/ui/ui.css)，不依赖 Tailwind。安装 Tailwind CSS v4 后再决定是否迁移，迁移时只加载 `theme` 和 `utilities`，省略 Preflight 全局重置。Univer 的类名带 `univer-` 前缀、变量带 `--univer-tw-` 前缀，不会与应用侧撞名。[Tailwind Preflight](https://tailwindcss.com/docs/preflight#disabling-preflight)

**迁移规则。** Tailwind v4 的工具类位于层叠层内，现有 [styles.css](../src/styles.css) 没有分层，未分层规则的优先级高于任何分层规则。迁移时先把旧样式整体放入比 `utilities` 更低的层，再按组件删除旧规则，避免工具类写了不生效。

配色与 Google Workspace 保持一致。取值于 2026-11-19 从 Google Drive 和 Google Sheets 的线上界面逐项读取，集中定义在 [theme-google.css](../src/theme-google.css)，工作区和编辑器共用这一套变量。文件类型用 Google 的产品色区分，同时保留可读名称。字体优先使用 Google Sans 和 Roboto，本机没有时回退到现有字体。Univer 侧从完整默认 `Theme` 派生主色后在初始化时传入。SDK 的主题变量写在文档根节点上，同一页面只使用一套主题。

### 2.4 工具栏状态与交互

- **选区。** 鼠标点格式按钮时保留画布选区。键盘进入和退出工具栏时要能看到焦点，并在完成操作后继续编辑。
- **状态。** 格式按钮区分选中、未选中和不可用。Sheets 按活动单元格回显，不扫描整个选区。禁用状态来自实际编辑上下文。撤销和重做沿用 SDK 记录。Slides 内部的文本编辑和放映状态由产品服务负责。
- **交互。** 图标按钮提供可读名称与提示。菜单可用键盘打开、选择与关闭。有多级选项的控件在窄屏上保留同等操作入口。

## 3. 数据与保存

### 3.1 本地数据模型

| 存储 | 键 | 内容 |
| --- | --- | --- |
| IndexedDB `files` | 文件 ID | 类型、名称、父目录 ID、创建及修改时间、最近打开时间、星标、回收站时间、模板、轻量预览与上传件元信息 |
| IndexedDB `content` | 同一文件 ID | 六款产品保存各自的 SDK 快照。上传文件保存原始 Blob |
| localStorage | 用户界面偏好键 | 当前文件列表的网格或列表偏好 |

`parentId` 为 `null` 时表示根目录。同一路由在移动和重命名后仍指向原文件。文件类型在现有的 `doc`、`sheet`、`slide`、`folder`、`upload` 之外增加 `base`、`board`、`pdf`，属于新增取值，现有数据无需迁移。预览内容从编辑模型或模板生成。新建编辑文件时先写目录，首次挂载时写入编辑器快照。上传件的目录记录与 Blob 在同一事务写入。

### 3.2 保存、并发和异常

1. 编辑器监听当前 Unit 的 SDK mutation，批量合并短时间内的编辑。当前的防抖窗口为 360 毫秒。
2. 快照和预览在同一 IndexedDB 事务保存。界面按最近一次成功提交显示保存状态。失败时保留当前会话内容并显示错误和重试入口，窄屏同样保留。
3. 应用内返回文件列表和导出前等待待保存内容写入。隐藏页面或卸载时尽力提交。浏览器关闭时，尚未落盘的修改会触发浏览器支持的离开提示。
4. 文件目录完成写入后通过 BroadcastChannel 通知其他标签页刷新。本地同一文件在多个窗口同时编辑时，以最后提交的快照为准。
5. 若另一标签页已将文件或父目录移入回收站，存储事务拒绝迟到的快照写入，以免旧编辑器重新写回已删除或回收的内容。
6. 需要改存储结构时使用版本化升级，并用已有快照验证打开、编辑和重新保存。

### 3.3 服务端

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

各产品在服务端阶段能拿到的能力不同，界面按此决定入口显示还是置灰。

| 能力 | Sheets | Docs | Slides | Base | Board | PDF |
| --- | --- | --- | --- | --- | --- | --- |
| 实时协作 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| 导入导出 | ✓ | ✓ | ✓ | ✓ | 无 | ✓ |
| 评论 | ✓ | ✓ | ✓ | ✓ | ✓ | 无 |
| 版本历史 | ✓ | ✓ | ✓ | ✓ | ✓ | 无 |
| 打印 | ✓ | ✓ | ✓ | 无 | ✓ | ✓ |

- **创建文件是应用自己的接口。** 先鉴权、写入产品记录和权限，再用服务端生成的 Unit ID 调用 `createUnitFromData()`。协作协议只打开已存在的 Unit。
- **导入导出界面由应用实现。** SDK 自 1.2.0 起不再内置导入导出菜单和进度提示，由 **2.3** 的界面层提供，转换请求走服务端的 Exchange 接口。
- **客户端接入。** 浏览器端注册协作插件后用 `univerAPI.getCollaboration().loadSheetAsync(unitId)` 等方法加载已有 Unit，不在每次访问时新建空白文件。WebSocket 身份通过一次性会话票据传递。
- **运行环境。** 示例工程要求 Node.js 24 以上，SQLite 适配器在安装时编译原生模块。本项目当前声明的是 22.12，进入服务端阶段时以各包的 `engines` 为准升级。
- **从本地版迁移。** 以稳定的文件 ID 为纽带，把 IndexedDB 中的目录和快照导入服务端。验证上传原件、已有快照、文件层级均可恢复。

## 4. 授权

Slides、Base、Board、PDF 属于 Univer Pro。没有授权时功能仍可运行，界面带水印，部分操作受限。本项目在本地开发时沿用 [univer-workspace](https://github.com/dream-num/univer-workspace/tree/5b1641b) 内置的运行时开发授权。

| 项目 | 现状 |
| --- | --- |
| 浏览器授权 | univer-workspace 的 `apps/workspace/web/src/features/editor/features/license.ts`，导出 `UNIVER_LICENSE` |
| 服务端授权 | univer-workspace 的 `apps/workspace/server/src/integrations/univer/license.ts`，导出 `UNIVER_LICENSE` 与 `UNIVER_LICENSE_KEY` |
| 授权域名 | `localhost`、`127.0.0.1`、`app` |
| 有效期 | 2026-11-03 签发，2027-02-03 到期，每 90 天轮换一次 |

- **接入方式。** 授权内容通过 `VITE_UNIVER_LICENSE` 注入浏览器构建，写在 `.env.local` 中，该文件已被 `.gitignore` 排除。`pnpm license:sync` 从公开的 univer-workspace 仓库读取授权并写入 `.env.local`，轮换后重新运行即可。授权内容不提交到本仓库。
- **注册顺序。** `UniverLicensePlugin` 在所有 Pro 插件之前注册。六款编辑器的装配共用同一个注册入口。
- **域名限制。** 开发服务必须通过 `localhost` 或 `127.0.0.1` 访问。部署到其他域名需要另行申请授权。
- **服务端。** univer-workspace 的文档说明 SDK 1.3 起协作与转换服务会校验授权和密钥，缺失时降级到免费额度。进入服务端阶段时用安装的包确认这一行为。

## 5. 质量要求与验收

### 5.1 验收场景

| 场景 | 验收动作和结果 |
| --- | --- |
| 文件目录完整流程 | 创建两层目录并上传文件，重命名、加星、移动后可通过搜索和文件夹找到同一记录。下载内容与原件一致 |
| 回收站与异常 | 回收含文件的目录后，其子文件从常规搜索隐藏。恢复后可重新打开。确认永久删除后，旧链接显示文件不可用 |
| 单品首页和模板 | 依次访问六个单品首页，从空白入口创建文件，有模板的产品再从模板创建一个。初始内容与所选入口一致，各文件独立保存 |
| 菜单对照 | 逐项核对每款产品的菜单对照表。可用项执行后内容变化且可撤销，置灰项不可点并有说明，结构和顺序与 Google 一致 |
| Sheets 编辑 | 编辑公式及其引用单元格，计算结果正确。应用数字和单元格格式后检查快照。刷新后验证公式和格式，公式栏与工作表标签仍可操作 |
| Docs 编辑 | 输入中文并跨段选择后应用格式。检查选区、撤销、保存与重新打开的结果 |
| Slides 编辑 | 新增页面、切换版式、插入文本框和形状，修改后进入及退出放映。重开文件后核对页面顺序与对象内容 |
| Base、Board、PDF 编辑 | 各创建一个文件并完成一次有代表性的编辑：Base 增加字段和记录，Board 添加形状和文本，PDF 插入文本框。刷新后内容仍在 |
| 保存失败和退出 | 制造可恢复的本地存储写入失败，确认当前编辑内容仍在会话中，重试后状态恢复。应用内返回前验证最新一次编辑已落盘 |
| 协作与权限（服务端阶段） | 两个独立浏览器打开同一文件，一端的编辑在另一端出现。只读成员无法提交，无权限成员无法读取或进入房间 |
| 导入导出（服务端阶段） | 上传 `.xlsx`、`.docx`、`.pptx`、`.pdf` 并转换为在线文件，内容可编辑。导出后用对应工具打开 |
| 视觉和无障碍 | 在桌面和窄屏核对导航与菜单。用键盘完成打开文件、切换工具、选择菜单和关闭弹窗。按钮名称、焦点和选中状态清楚 |
| 语言切换 | 在中文和英文之间切换，工作区、菜单栏、工具栏和 SDK 自带界面同步变化，刷新后保持所选语言 |
| 授权 | 通过 `localhost` 打开四款 Pro 编辑器，画面无水印 |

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
- **构建与自动化测试。** `pnpm build` 做类型检查和生产构建，`pnpm test:e2e` 运行现有 4 条 Chrome 测试，命令见 [README](../README.md)。每个阶段结束时运行一次，新增场景优先补进 [端到端测试](../tests/workspace.spec.ts)，并增加一个窄屏视口。
- **真实依赖。** 逐项验收使用真实 SDK 与编辑器。测试替身仅用于网络、时间、文件系统或不可用的原生平台边界。

### 5.3 性能预算

以下为建议值，确认后作为回归门槛。基线取自现有生产构建。

| 指标 | 当前 | 预算 |
| --- | --- | --- |
| 首页入口脚本（gzip） | 73 KB | 不超过 100 KB |
| 进入文件列表时加载的编辑器模块 | 0 | 保持 0，编辑器与语言包随文件打开按需加载 |
| Slides 模块（gzip） | 2.6 MB | 增幅不超过 10% |
| Base、Board、PDF 模块 | 未接入 | 各自独立分块，互不拖累，接入时记录基线 |
| 首次可编辑时间 | 未记录 | 六款产品各记录一次冷启动基线，后续回归不超过 20% |

## 6. 实施顺序

| 步骤 | 工作内容 | 完成条件 |
| --- | --- | --- |
| 0. 准备 | 安装新增依赖，接入开发授权，启动开发服务 | 四款 Pro 编辑器在 `localhost` 无水印，类型检查通过 |
| 1. 界面层 | 实现 **2.3** 的工作台、菜单、工具栏和浮层。先在 Sheets 上跑通，再用于 Docs 和 Slides | 三款编辑器使用同一套外壳，旧工具栏移除，现有 4 条测试通过 |
| 2. 菜单对照 | 为 Docs、Sheets、Slides 填写菜单对照表并逐项实现 | 对照表中每一项都有判定和验收结果，可用项可撤销、重开后保留 |
| 3. 新产品 | 接入 Base、Board、PDF 的本地编辑、单品首页和文件类型 | 六款产品都能完成创建、编辑、保存、再次打开 |
| 4. 服务端 | 按 **3.3** 实现身份、产品库、协作、文件、转换、评论和版本历史，前端切换到服务端数据 | 协作、权限、导入导出三组验收场景通过，本地数据可迁移 |
| 5. 验收 | 按 **5.2** 走完全部场景，核对性能预算，同步 README | 关键场景通过，产品范围与已知限制写入 README |

步骤 0 需要的依赖，版本与 `all-unit` 示例一致：

```sh
pnpm add -E @univerjs/themes@1.5.2 @univerjs/protocol@1.5.2 @univerjs/rpc@1.5.2 \
  @univerjs/engine-formula@1.5.2 @univerjs/preset-docs-hyper-link@1.5.2 \
  @univerjs-pro/collaboration@1.5.2 @univerjs-pro/engine-formula@1.5.2 \
  @univerjs-pro/engine-chart@1.5.2 @univerjs-pro/chart-ui@1.5.2 @univerjs-pro/shape-editor-ui@1.5.2 \
  @univerjs-pro/bases@1.5.2 @univerjs-pro/bases-ui@1.5.2 \
  @univerjs-pro/bases-dashboard@1.5.2 @univerjs-pro/bases-dashboard-ui@1.5.2 \
  @univerjs-pro/boards@1.5.2 @univerjs-pro/boards-ui@1.5.2 \
  @univerjs-pro/boards-mind@1.5.2 @univerjs-pro/boards-mind-ui@1.5.2 \
  @univerjs-pro/boards-table@1.5.2 @univerjs-pro/boards-table-ui@1.5.2 \
  @univerjs-pro/boards-chart@1.5.2 @univerjs-pro/boards-chart-ui@1.5.2 \
  @univerjs-pro/ink@1.5.2 @univerjs-pro/ink-ui@1.5.2 \
  @univerjs-pro/docs-latex@1.5.2 @univerjs-pro/docs-latex-ui@1.5.2 \
  @univerjs-pro/pdfs@1.5.2 @univerjs-pro/pdfs-editor@1.5.2 @univerjs-pro/pdfs-ui@1.5.2
pnpm add -D tailwindcss @tailwindcss/vite
```

安装后检查 lockfile 中每个发布组只有一个版本。服务端依赖在步骤 4 开始时另行安装。

## 7. 待确认与已知限制

| 事项 | 说明 |
| --- | --- |
| 本地源码参考 | 使用 `~/Documents/GitHub/univer-pro`（dev 分支，2026-11-11，包版本标为 1.4.0），包含全部六款产品。`~/repos` 下的 0.6.x 检出不作参考。源码与安装包不一致时以安装包的类型声明为准 |
| Base、Board、PDF 脱离协作运行 | 已验证。三款产品只注册协作核心插件、不接协作客户端，可以在本地新建、编辑和保存 |
| 打开已有 PDF | 依赖服务端转换，步骤 3 只交付空白 PDF 的编辑 |
| Board 导入导出、PDF 评论与版本历史 | SDK 未提供，对应入口置灰 |
| 服务端授权校验 | 两份资料说法不一致，以安装的包为准，见 **4** |
| 右键菜单 | 先沿用 SDK 的右键菜单，是否按 Google 重做在步骤 2 完成后评估 |
| 多窗口同时编辑同一文件 | 本地版以最后提交为准，不提示冲突。服务端阶段由协作解决 |

## 参考资料

- Univer SDK 选型、版本与授权、Web SDK 与 Server SDK 的装配规则。[dream-num/skills · 0bb65e5](https://github.com/dream-num/skills/tree/0bb65e5)
- 六种 Unit 的插件装配与服务端组装。[univer-collaboration-examples · 52d0b5b](https://github.com/dream-num/univer-collaboration-examples/tree/52d0b5b)，重点是 `all-unit`、`permissions`、`file-service`、`exchange`
- 产品库与协作库分离、编辑器按 Unit 类型组织、开发授权的管理方式。[univer-workspace · 5b1641b](https://github.com/dream-num/univer-workspace/tree/5b1641b/apps/workspace/docs)
- 导航、创建与编辑流程。[Google Drive 文件管理](https://support.google.com/drive/answer/2424384) · [Google Docs 单品入口](https://support.google.com/docs/answer/7068618)
