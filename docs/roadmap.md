# 工作包

要做的事按工作包分，每个包有归属目录、依赖、契约和验收条件，可以交给一个 agent 独立完成。协作规则见 [AGENTS.md](../AGENTS.md)，设计背景见 [identity-and-mcp.md](identity-and-mcp.md) 和 [extending.md](extending.md)。

状态：`待做`、`进行中`、`完成`。开始一个包时把状态和分支名写在表里，单独提交。

## 基础（按顺序）

| 编号 | 工作包 | 归属目录 | 依赖 | 状态 |
| --- | --- | --- | --- | --- |
| S1 | 服务端换 Fastify，路由带 Schema，生成 OpenAPI | `server/core`、现有两个模块 | 无 | 完成。升 Node 24 没做，等开发环境有 Node 24 |
| S2 | 文件存储模块：目录、内容、上传件的接口，SQLite 实现（`libsql`，`.data/workspace.sqlite`），带升级脚本 | `server/modules/files`、`server/db`、`shared/api.ts` | S1 | 完成 |
| P1 | 页面存储改为可换的端口：本地实现和服务端实现，现有浏览器数据的一次导入 | `src/platform/storage*` | S2 的契约 | 完成 |
| S3 | 账号：用户与会话的存储，OIDC 登录，`identify` 读会话 | `server/core/identity*`、`server/modules/identity` | S2 | 完成。只有 OIDC；成员管理和从提供方同时退出没做 |
| P2 | 登录页、头像和账号菜单 | `src/platform` | S3 的契约 | 完成。头像和面板取自 google.com 的实测值；登录页的版式没有实测 |
| S4 | 文件工具：列出、读取、创建、导出，在无界面的 Univer 里修改文档内容 | `server/modules/files`、`server/modules/office` | S2 | 进行中：列出、读取、整理、新建文档，以及表格和文档内容的读写有了（[决定 0002](decisions/0002-document-tools.md)）；幻灯片、智能表格、白板的内容和导出没有 |
| S5 | 给程序的授权：OAuth 2.1 授权服务器、个人访问令牌，MCP 端点对外 | `server/modules/identity` | S3 | 待做 |
| S6 | 按文件和空间的权限，Share 对话框 | `server/modules/permissions`、`src/platform` | S3 | 待做 |

## 应用（基础到位后可以并行）

| 编号 | 工作包 | 归属目录 | 依赖 | 状态 |
| --- | --- | --- | --- | --- |
| A1 | 图片裁剪：编辑器模块，从上传的图片打开，导出 | `src/apps/image` | 无（界面部分）；S2（保存到服务端） | 待做 |
| A2 | 视频编辑：时间线编辑器，浏览器内预览 | `src/apps/video` | 无（界面部分） | 待做 |
| A3 | 媒体模块：转码、合成成片、缩略图，以及对应的工具 | `server/modules/media` | S2 | 待做 |
| A4 | 实时通道：共用的订阅、在线状态、通知与未读数 | `server/core`、`src/platform` | S3 | 待做 |
| A5 | 聊天：频道、消息、搜索，以及对应的工具 | `src/apps/chat`、`server/modules/chat` | A4 | 待做 |
| A6 | 会议：房间、信令、媒体转发，以及对应的工具 | `src/apps/meet`、`server/modules/meet` | A4 | 待做 |
| A7 | 邮件：收发、会话视图、附件存入 Drive，以及对应的工具 | `src/apps/mail`、`server/modules/mail` | S3 | 待做 |

现在就能并行开工的：S4 剩下的部分，S5，S6，A1、A2 和 A7。

## 每个包的验收条件

所有包都要满足 [AGENTS.md](../AGENTS.md) 的“完成的标准”。下面是各自多出来的。

| 编号 | 验收 |
| --- | --- |
| S1 | 现有 15 个端到端测试不改就通过；`/workspace-api/openapi.json` 列出全部路由；MCP 端点和 Univer 的通道照常工作；[0001-stack.md](decisions/0001-stack.md) 的状态更新 |
| S2 | 目录的增删改查、内容读写、上传件的接口有测试；数据在 `.data/workspace.sqlite`，上传件在 `.data/files/`；模块只通过自己的存取接口用数据库，SQL 只在 `server/db/sqlite/` 里（[0001-stack.md](decisions/0001-stack.md) 的四条）；接口全部经过 `allow` |
| P1 | 关掉服务时本地实现照常工作；连上服务时换一个浏览器能看到同样的文件；导入不丢文件、层级和上传件 |
| S3 | 用一个测试用的 OIDC 提供方走通登录和退出；未登录时路由回 401、页面去登录页；`local` 模式不变 |
| P2 | 头像和账号菜单对照 Google 的实测值；登录页列出服务端报告的登录方式 |
| S4 | 一个 MCP 客户端能列出文件、读出一张表的内容、改一个单元格并在页面上看到；没有写权限时看不到写的工具 |
| S5 | 一个 MCP 客户端从未授权到拿到令牌、调用工具的全过程有测试；令牌可以撤销 |
| S6 | 没有权限的人读不到文件，路由和工具的结果一致 |
| A1、A2 | 用平台的编辑器外壳，不自己做标题栏和保存；从 Drive 新建、打开、重命名、移动都能用；首页脚本不变大 |
| A3 | 一段视频能导出成片；任务排队执行，页面能看到进度；失败有明确的原因 |
| A4 | 两个浏览器之间消息在一秒内到达；断线后自动重连并补上漏掉的 |
| A5、A6、A7 | 界面对照 Google Chat、Meet、Gmail 的实测值；每个用户能做的操作都有对应的工具 |
