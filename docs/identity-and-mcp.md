# 账号与 MCP

所有应用（现有的七款编辑器和 Drive，以及计划中的视频编辑、图片裁剪、会议、聊天、邮件）都要能被 AI 助手通过 MCP 调用，工作区也要有账号。这一篇说这两件事在架构里的位置、现在已经有的部分和还没有的部分。结构本身见 [architecture.md](architecture.md) 的 **2.1**，怎么加模块见 [extending.md](extending.md)。

## 参考：univer-workspace 的做法

对照的是 [dream-num/univer-workspace](https://github.com/dream-num/univer-workspace) 2026-11-19 的 `main`（`7ee932c`）。

| 方面 | 它怎么做 |
| --- | --- |
| 数据 | 服务端是唯一的权威：产品数据、协作数据、文件字节分开存，身份和权限都由它判定。浏览器、命令行、Agent、MCP 走的是同一套 HTTP 接口 |
| 服务端结构 | `main.ts` 读配置并监听，`app.ts` 挂载各模块的 Router。业务按模块组织（`modules/identity`、`nodes`、`permissions`、`exchange` 等），Univer SDK 集中在 `integrations/univer` |
| 登录 | 都在 identity 模块里：密码、邮箱验证码、GitHub、Google、Discord。没有通用的 OIDC，也没有 SAML |
| 给程序的授权 | 工作区自己是 OAuth 授权服务器：个人访问令牌、给 MCP 客户端的 OAuth（客户端自助注册）、令牌换短期会话 |
| MCP | 独立的应用 `apps/mcp`，用 Streamable HTTP。网关没有数据库，拿调用者的令牌向工作区换一个短期会话，再调工作区的 HTTP 接口，所以权限仍由工作区判定。文档内容的读写在另一组进程里用无界面的 Univer 执行，截图和导出 PDF 再交给渲染进程 |

可以直接借鉴的有三点：服务端是数据和权限的唯一权威；MCP 不是第二条通往数据的路，它和页面受同一套规则约束；登录方式是可替换的，登录的结果是统一的。

## 分层

```mermaid
flowchart TB
    subgraph In["证明身份"]
        People["人登录：local、密码、OAuth 2.0、OIDC、SAML"]
        Programs["程序拿令牌：MCP 客户端、命令行（工作区作为 OAuth 2.1 授权服务器）"]
    end
    Identify["identify(请求) → Principal：是谁、是人还是 Agent、能读还是能写"]
    Routes["HTTP 路由（页面用）"]
    Tools["MCP 工具（程序用）"]
    Modules["模块：exchange、covers，以后的 files、meet、chat、mail、media"]
    People --> Identify
    Programs --> Identify
    Identify --> Routes --> Modules
    Identify --> Tools --> Modules
```

所有入口都经过 [server/core/identity.ts](../server/core/identity.ts) 的 `identify`：HTTP 路由、Univer 的协作通道、MCP 工具。它把请求变成一个 `Principal`（[shared/api.ts](../shared/api.ts)）：哪个用户、是人还是 Agent、有哪些权限范围。模块只认 Principal，不关心对方是怎么登录的。

## OAuth 2.0、OIDC、SAML 各在哪里

这三个名字经常放在一起说，但在架构里是两个方向。

| 方向 | 工作区的角色 | 协议 | 说明 |
| --- | --- | --- | --- |
| 人登录工作区 | 依赖方（接受别人签发的身份） | OIDC | 首选。Google、微软 Entra、Okta、Keycloak、Auth0 和大多数企业目录都支持，一套实现覆盖全部 |
| | | OAuth 2.0 | 只有 OAuth、没有 OIDC 的提供方用它，比如 GitHub。每家取用户信息的接口不同，要各写一小段 |
| | | SAML 2.0 | 只支持 SAML 的企业身份系统用它。协议重、坑多，不要自己实现 |
| | | 密码、邮箱验证码 | 自己管理凭据，小团队自部署时用 |
| 程序代表人访问 | 授权服务器（自己签发令牌） | OAuth 2.1 | MCP 规范对走 HTTP 的服务端的要求：带 PKCE 的授权码流程、受保护资源元数据、客户端注册。命令行和第三方应用也用它 |
| | | 个人访问令牌 | 用户在设置里生成，给脚本用 |

建议：

- **先做 OIDC。** 它覆盖面最大，而且登录的结果（一个经过验证的外部身份）和其他方式一样，后面加方式不用改别处。
- **SAML 不在应用里实现，交给身份代理。** 部署一个 Keycloak、Authentik 或 Zitadel，由它对接企业的 SAML，工作区只跟它说 OIDC。以后确实需要内置时，用 `@node-saml/node-saml` 这类成熟的库，接在同一个位置上。
- **给程序的授权单独做，不和登录混在一起。** 它依赖账号和服务端存储，放在这两样之后。

这些方式的名字已经在 `SignInKind` 里（`local`、`password`、`oauth2`、`oidc`、`saml`）。`WORKSPACE_AUTH` 选择登录方式，现在只有 `local` 可用。写成别的值服务拒绝启动并说明原因，不会出现“以为要登录、实际上敞开着”的情况。

## MCP

模块在提供 HTTP 路由的同一处声明工具（[server/core/module.ts](../server/core/module.ts) 的 `Tool`）：名字、给模型看的说明、参数的 JSON Schema、需要的权限范围、实现。[server/core/mcp.ts](../server/core/mcp.ts) 把所有模块的工具汇总到 `POST /workspace-api/mcp`：

- 用官方的 `@modelcontextprotocol/sdk`，协议是 Streamable HTTP，不保留会话，每个请求一问一答，放在代理后面或多实例部署都一样。
- 调用者只看得到自己权限范围内的工具。工具执行失败时把原因作为结果返回，不让请求失败。
- 只接受发给本机的请求（校验 Host），防止别的网页借浏览器访问它。

univer-workspace 把 MCP 做成独立的网关进程，我们现在放在同一个进程里。两种做法的约束是同一条：工具只调用模块自己的实现，并带着 Principal。守住这一条，以后要拆成独立网关时，工具的定义不用改。

现在有四个工具：

| 工具 | 来自 | 作用 |
| --- | --- | --- |
| `workspace_status` | 服务端入口 | 报告哪些模块在运行、各自能做什么 |
| `render_first_page` | covers | 把一份 Univer 快照的第一页画成 PNG |
| `files_list` | files | 列出工作区里的文件和文件夹（不含回收站） |
| `file_read` | files | 按 ID 读一个文件：编辑器文件返回 Univer 快照，上传的文本文件返回文本 |

在 MCP 客户端里把地址填成 `http://127.0.0.1:3010/workspace-api/mcp` 就能连上。

文件目录和内容现在由服务端保存（见 [architecture.md](architecture.md) 的 **3**），所以工具能读到工作区里的文件。**还没有写的工具**：新建、改名、移动文件，以及“在这张表里加一列”这类对文档内容的修改，后者要在服务端用无界面的 Univer 执行，是工作包 S4。

## 已有的和还没有的

| 部分 | 状态 |
| --- | --- |
| 所有入口统一经过 `identify`，得到 Principal | 有 |
| 路由按权限范围守卫（`allow("read")`、`allow("write")`） | 有。现有两条路由已经加上 |
| `GET /workspace-api/session`：当前是谁、有哪些登录方式 | 有。本地模式下返回固定的本地用户 |
| 模块声明工具，MCP 端点汇总并按权限过滤 | 有 |
| 登录方式的种类和配置入口 | 有名字和开关，只有 `local` 实现了 |
| 用户、会话、成员的存储 | 没有 |
| OIDC、OAuth 2.0、SAML、密码登录 | 没有 |
| 页面上的登录页、头像和账号菜单 | 没有 |
| 文件目录和内容存在服务端 | 有。SQLite，`.data/workspace.sqlite`，上传件在 `.data/blobs/` |
| 给 MCP 客户端的 OAuth 2.1 授权、个人访问令牌 | 没有。MCP 端点现在只在本机可用 |
| 读工作区文件的工具 | 有（`files_list`、`file_read`） |
| 写工作区文件的工具，各新应用的工具 | 没有 |
| 按文件、按空间的权限 | 没有。现在只有读和写两个范围 |

## 顺序

1. **服务端存储**（已完成）：文件目录、内容和上传件在服务端，页面通过 [storage.ts](../src/platform/storage.ts) 读写。浏览器里原有的文件在第一次连上服务端时搬过去。
2. **账号**：用户和会话的存储，OIDC 登录，页面上的登录页和头像。`identify` 从固定用户改为读会话。
3. **文件工具**：列出、读取、创建、导出，以及在无界面的 Univer 里执行对文档内容的修改。到这一步现有七款产品才算支持 MCP。
4. **给程序的授权**：OAuth 2.1 授权服务器和个人访问令牌，MCP 端点可以对外。
5. **新应用**：每个应用的服务端模块同时带上路由和工具，做完就支持 MCP。
