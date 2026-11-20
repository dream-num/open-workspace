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
    Modules["模块：exchange、covers、files、office、identity，以后的 meet、chat、mail、media"]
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

这些方式的名字已经在 `SignInKind` 里（`local`、`password`、`oauth2`、`oidc`、`saml`）。`WORKSPACE_AUTH` 选择登录方式，现在 `local` 和 `oidc` 可用。写成别的值，或者 `oidc` 的设置不全，服务拒绝启动并说明原因，不会出现“以为要登录、实际上敞开着”的情况。

## 账号现在怎么工作

`WORKSPACE_AUTH=local`（默认）是自己用的工作区：没有账号，所有请求都是同一位本地用户。`WORKSPACE_AUTH=oidc` 打开账号，由 [server/modules/identity](../server/modules/identity/index.ts) 负责，协议部分用 `openid-client`（通过 OpenID 认证的库），自己不实现校验。

| 设置 | 含义 |
| --- | --- |
| `WORKSPACE_URL` | 人们打开工作区用的地址，比如 `https://workspace.example.com`，开发时是 `http://localhost:5173`。登录后浏览器回到这里，会话也只对这个地址的页面有效 |
| `WORKSPACE_OIDC_ISSUER` | 提供方的地址。必须是 https，只有本机上的提供方（测试、本地的 Keycloak）可以是 http |
| `WORKSPACE_OIDC_CLIENT_ID`、`WORKSPACE_OIDC_CLIENT_SECRET` | 提供方给这个工作区的客户端 ID 和密钥。密钥只在服务端，写在不进仓库的 `.env.local` 里；公开客户端可以不填密钥 |
| `WORKSPACE_OIDC_NAME` | 登录页按钮上的名字，默认是 Single sign-on |
| `WORKSPACE_OIDC_DOMAINS` | 可选，逗号分隔的邮箱域名。填了以后只接纳邮箱已验证并且属于这些域名的人。用 Google 这类谁都能注册的提供方时必须填，否则任何人都能进来 |

在提供方那边登记的回调地址是 `<WORKSPACE_URL 的源>/workspace-api/sign-in/oidc/callback`，服务启动时会把它打印出来。

```mermaid
sequenceDiagram
    participant B as 浏览器
    participant W as 工作区服务
    participant P as 提供方
    B->>W: GET /workspace-api/session
    W-->>B: principal 为空，methods 里有 oidc
    B->>W: GET /workspace-api/sign-in/oidc?return=#/…
    W-->>B: 记下这次尝试，跳到提供方（带 state、nonce、PKCE）
    B->>P: 登录
    P-->>B: 带着 code 和 state 跳回 callback
    B->>W: GET …/callback
    W->>P: 用 code 和 PKCE 换 ID Token，校验签名、iss、aud、nonce
    W-->>B: 建立会话（Cookie），跳回原来的地址
```

几条规则：

- **会话**是一个随机令牌，放在 `HttpOnly`、`SameSite=Lax` 的 Cookie 里，数据库只存它的 SHA-256，有效期 30 天。地址是 https 时 Cookie 带 `Secure` 和 `__Host-` 前缀。
- **只认自己页面发来的请求。** 请求带着 `Origin` 而且不是 `WORKSPACE_URL` 的源，就当作没有登录。所有入口都经过 `identify`，所以这条规则对 HTTP 路由、Univer 的通道（包括 WebSocket 升级）和 MCP 同样生效。
- **一个人**由提供方给的 `(issuer, subject)` 认定。名字、邮箱和头像每次登录都从提供方更新。
- **第一位登录的人接手本地工作区**：他的账号沿用本地用户的 ID，开账号之前的文件就归他，不需要迁移数据。之后每个人有自己的文件，互相看不到（共享是工作包 S6）。
- **登录的每一步只能用一次**：尝试记在服务端，并用 Cookie 绑在发起它的浏览器上，10 分钟内有效；`return` 只接受页面内的地址（`#/…`），不能被用来跳到别的站点。
- 登录不成功时浏览器带着 `?sign-in-error=` 回到页面：`denied`（在提供方点了取消）、`not-allowed`（不在允许的域名里）、`failed`（其他情况，原因在服务端日志里）。
- **MCP** 在有账号的工作区里暂时不可用：程序还没有办法证明自己代表谁，要等工作包 S5 的令牌。本地模式不受影响。

页面这边：[workspace.tsx](../src/platform/workspace.tsx) 先问会话，没登录就显示登录页（[SignIn.tsx](../src/platform/SignIn.tsx)），列出服务端报告的登录方式；登录后每个页面右上角是头像和账号菜单（[AccountMenu.tsx](../src/platform/AccountMenu.tsx)），尺寸取自 Google 的账号按钮和面板。会话中途失效时，下一次请求得到 401，页面回到登录页，登录后回到原来的地址。本地模式下头像是“本地用户”，菜单里说明这个工作区没有账号。

加一种登录方式（比如 GitHub 的 OAuth 2.0，或者内置的 SAML）是实现 [provider.ts](../server/modules/identity/provider.ts) 里的 `SignInProvider`：`begin` 给出要去的地址，`complete` 校验回来的结果并说出是谁。记录尝试、接纳用户、建立会话都在模块里，不用重写。

## MCP

模块在提供 HTTP 路由的同一处声明工具（[server/core/module.ts](../server/core/module.ts) 的 `Tool`）：名字、给模型看的说明、参数的 JSON Schema、需要的权限范围、实现。[server/core/mcp.ts](../server/core/mcp.ts) 把所有模块的工具汇总到 `POST /workspace-api/mcp`：

- 用官方的 `@modelcontextprotocol/sdk`，协议是 Streamable HTTP，不保留会话，每个请求一问一答，放在代理后面或多实例部署都一样。
- 调用者只看得到自己权限范围内的工具。工具执行失败时把原因作为结果返回，不让请求失败。
- 只接受发给本机的请求（校验 Host），防止别的网页借浏览器访问它。

univer-workspace 把 MCP 做成独立的网关进程，我们现在放在同一个进程里。两种做法的约束是同一条：工具只调用模块自己的实现，并带着 Principal。守住这一条，以后要拆成独立网关时，工具的定义不用改。

现在有十五个工具：

| 工具 | 来自 | 作用 |
| --- | --- | --- |
| `workspace_status` | 服务端入口 | 报告哪些模块在运行、各自能做什么 |
| `render_first_page` | covers | 把一份 Univer 快照的第一页画成 PNG |
| `files_list` | files | 列出工作区里的文件和文件夹（不含回收站） |
| `file_read` | files | 按 ID 读一个文件：编辑器文件返回 Univer 快照，上传的文本文件返回文本 |
| `folder_create` | files | 新建文件夹或项目 |
| `file_update` | files | 改名、移动、加星标，只改给出的那几项 |
| `file_trash`、`file_restore` | files | 移到回收站（连同里面的内容）、从回收站恢复 |
| `file_copy` | files | 复制一个文件和它的内容 |
| `document_create` | office | 新建表格、文档、智能文档、幻灯片、智能表格或白板。表格可以带初始的行，智能文档可以带 Markdown，文档可以带段落 |
| `sheet_read` | office | 读一张表的单元格：给出的范围，或者全部内容。返回算好的值和公式 |
| `sheet_write` | office | 从某个单元格开始写入若干行。`=` 开头的是公式，写完会算出结果；指定的工作表不存在就新建 |
| `sheet_reshape` | office | 插入或删除行、列，新建、改名或删除工作表 |
| `doc_read` | office | 读文档或智能文档的文字，一段一行，标题以 `#` 开头 |
| `doc_write` | office | 在末尾追加段落，或者整篇替换（智能文档用 Markdown） |

改动文件的工具需要写权限，没有写权限的调用者在列表里看不到它们。整理文件的工具走的是页面路由用的同一套目录规则（[shared/files.ts](../shared/files.ts)）：项目只能在顶层，文件夹不能移进自己，目标文件夹必须存在。规则不允许时工具把原因作为结果返回。彻底删除没有做成工具，留给人来做。

`office` 模块的工具在服务端用无界面的 Univer 改文件（[headless.ts](../server/modules/office/headless.ts)），和编辑器是同一套模型，所以公式会算出来，页面能直接打开。它通过 [server/core/documents.ts](../server/core/documents.ts) 的接口用文件，不直接碰数据库，也不引用 `files` 模块。工具的输入是有名字的数据，服务端不执行客户端发来的代码，原因见 [0002-document-tools.md](decisions/0002-document-tools.md)。

在 MCP 客户端里把地址填成 `http://127.0.0.1:3010/workspace-api/mcp` 就能连上。

**还没有的**：幻灯片、智能表格、白板的内容还不能改（只能新建）；表格的格式、图表、筛选没有工具；导出成 Office 文件也没有工具。文件正在页面上打开时，工具的改动要重新打开才看得到，编辑器在这之后的保存会被拒绝并提示刷新，不会盖掉工具写的内容。

## 已有的和还没有的

| 部分 | 状态 |
| --- | --- |
| 所有入口统一经过 `identify`，得到 Principal | 有 |
| 路由按权限范围守卫（`allow("read")`、`allow("write")`） | 有。各模块读写数据的路由都经过它 |
| `GET /workspace-api/session`：当前是谁、有哪些登录方式 | 有。本地模式下返回固定的本地用户，有账号时返回登录的人 |
| 模块声明工具，MCP 端点汇总并按权限过滤 | 有 |
| 登录方式的种类和配置入口 | 有。`local` 和 `oidc` 实现了 |
| 用户和会话的存储 | 有。SQLite，和文件目录在同一个库里。成员和角色没有 |
| OIDC 登录 | 有。授权码流程加 PKCE，可以按邮箱域名限制 |
| OAuth 2.0（GitHub 这类）、SAML、密码登录 | 没有。SAML 建议用身份代理转成 OIDC |
| 页面上的登录页、头像和账号菜单 | 有 |
| 从提供方那边同时退出、管理成员、停用账号 | 没有。退出只结束工作区自己的会话 |
| 文件目录和内容存在服务端 | 有。SQLite，`.data/workspace.sqlite`，上传件在 `.data/blobs/` |
| 给 MCP 客户端的 OAuth 2.1 授权、个人访问令牌 | 没有。MCP 端点现在只在本地模式下、只在本机可用 |
| 读工作区文件的工具 | 有（`files_list`、`file_read`） |
| 整理文件的工具（新建文件夹、改名、移动、星标、回收站、复制） | 有 |
| 新建文档；读写表格和文档内容的工具 | 有（`document_create`、`sheet_*`、`doc_*`） |
| 改幻灯片、智能表格、白板内容的工具；导出；各新应用的工具 | 没有 |
| 保存时的版本检查（别处改过就拒绝） | 有 |
| 按文件、按空间的权限 | 没有。现在只有读和写两个范围，每个人只看得到自己的文件 |

## 顺序

1. **服务端存储**（已完成）：文件目录、内容和上传件在服务端，页面通过 [storage.ts](../src/platform/storage.ts) 读写。浏览器里原有的文件在第一次连上服务端时搬过去。
2. **账号**（已完成）：用户和会话的存储，OIDC 登录，页面上的登录页和头像。有账号时 `identify` 读会话。
3. **文件工具**（进行中）：列出、读取、整理、新建，以及表格和文档内容的读写已经有了。还差幻灯片、智能表格、白板的内容，以及导出。
4. **给程序的授权**：OAuth 2.1 授权服务器和个人访问令牌，MCP 端点可以对外。
5. **新应用**：每个应用的服务端模块同时带上路由和工具，做完就支持 MCP。
