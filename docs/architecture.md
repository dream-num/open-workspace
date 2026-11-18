# Open Workspace 技术方案

## 产品范围

主页负责跨类型文件管理。用户可以创建文件与文件夹、上传文件、搜索、查看最近打开的文件、加星、移动文件，以及从回收站恢复或永久删除。Documents、Spreadsheets 和 Presentations 各自提供空白文件、模板与文件列表。入口共用同一份目录，切换入口后可以继续打开同一文件。

应用有独立的视觉系统。编辑区使用 Univer 的文档画布、公式栏和工作表标签、以及幻灯片缩略图和演示画面。工具栏颜色、布局、图标和模板由应用维护。

## Web SDK 接入

| 产品 | 1.5.2 集成 | 工具栏调用 |
| --- | --- | --- |
| Sheets | `UniverSheetsCorePreset` | 对当前选区使用 Facade，包含字号、字形、颜色、对齐及数字格式 |
| Docs | `UniverDocsCorePreset` | 执行 `@univerjs/docs-ui` 公开命令，使用当前文档选区，支持段落样式、字体及颜色 |
| Slides | 公开的 Pro Slides 与 Slides UI 插件 | 使用 Presentation 和 Slide Facade 新增页、文本框与形状，通过 SDK 播放服务进入演示 |

所有同行发布的 `@univerjs/*` 和 `@univerjs-pro/*` 依赖均锁定在 **1.5.2**。`@univerjs/icons` 随 SDK 按自身版本安装。Sheets、Docs 两套预设组合底层插件并装载公开 Facade。Slides 按 Workspace 的做法注册渲染、公共 UI、Docs、Drawing 和 Slides。应用通过配置关闭 SDK 原工具栏，撤销与重做沿用 SDK 的记录。工具栏的鼠标操作保留编辑器选区。Slides 的演示服务通过 SDK 容器获取，不手动构造。安装、CSS、语言包和命令标识均按实际 1.5.2 导出核对。 [Univer 安装文档](https://docs.univer.ai/guides/slides/getting-started/installation) · [Univer UI 架构](https://docs.univer.ai/guides/slides/ui/overview)

仅在进入编辑器路由后按需加载对应 SDK 模块。每次打开文件挂载一个 Univer 实例，离开时释放事件订阅和渲染实例。Slides 仍受 Univer Pro 授权约束，发布时使用部署域名匹配的客户端许可证。

## 数据与持久化

- `files` 保存文件 ID、父目录、名称、星标、访问时间和回收站状态。主页和单品主页共用目录查询。
- `content` 按同一 ID 保存 SDK 快照或上传文件的原始 Blob。列表读取只加载目录与轻量预览。
- 移动时在事务中校验目标目录并阻止循环。父目录处于回收站时，其子项随之隐藏。永久删除同时移除目录记录和内容。
- 编辑器监听 SDK mutation，合并短时间内的变更，在 IndexedDB 事务里一起写入快照与预览。退出编辑器时提交待保存的内容。存储失败在编辑器中显示，用户可重试。
- 多标签页通过 BroadcastChannel 刷新目录。当前方案采用本地单用户存储。实时多人协作、账户、权限、在线分享和 Office 文件转换需要服务端。多个标签编辑同一文件时，以最后提交的快照为准。

## 代码入口

| 模块 | 职责 |
| --- | --- |
| `src/workspace.tsx` | 文件管理、模板入口、搜索、列表状态 |
| `src/storage.ts` | 本地目录、内容持久化、事务与跨标签页通知 |
| `src/editors/editor.tsx` | 共用工具栏、保存状态、编辑器释放 |
| `src/editors/{doc,sheet,slide}.ts` | 分产品的 SDK 组装与编辑操作 |

## 服务端扩展边界

需要团队协作时，可沿用 Univer Workspace 的分工。服务端目录负责 Space、文件夹、资源、回收站和权限。原始上传件和内嵌素材交给 Blob 存储。可编辑 Unit 由 Univer Collaboration SDK 保存 snapshot、changeset 和 revision。打开文件时先校验目录及访问权限，再把可访问的 Unit 交给编辑器。文档变更由协同 SDK 提交，相应的应用工具栏仍走原有的 Facade 和 Command。

多人在线场景需要独立验证两个浏览器会话之间的同步、冲突、权限和断线重连。Office 导入导出可在需要时接入 Univer Exchange，当前本地版本导出的是 SDK JSON 快照。

## 验证方式

`pnpm build` 检查类型并构建本应用。`pnpm test:e2e` 启动一个预览服务，用 Chrome 核对文件上传与整理、表格公式和格式、文档保存以及幻灯片编辑。通过下载真实 SDK 快照检查写入结果，并刷新页面检查恢复路径。

## 上游参考

- 技能仓库的版本、浏览器集成与 Pro 授权说明。 [dream-num/skills，0bb65e5](https://github.com/dream-num/skills/tree/0bb65e5)
- Univer Workspace 的产品目录和内容边界、按产品装配编辑器、关闭默认工具栏及供独立应用使用的 Slides 插件组合。 [dream-num/univer-workspace，09958c2](https://github.com/dream-num/univer-workspace/tree/09958c2)
