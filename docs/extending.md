# 新增应用和服务端模块

工作区的结构见 [architecture.md](architecture.md) 的 **2.1**。这一篇说怎么往里加东西，以及计划中的视频编辑、图片裁剪、会议、聊天、邮件各自还缺什么。

## 三种扩展

| 要加的东西 | 做什么 | 例子 |
| --- | --- | --- |
| 创建文件的应用 | `src/apps/<名字>/` 下一份清单和一个编辑器模块，再在 [src/apps/index.ts](../src/apps/index.ts) 里加一行 | 视频编辑、图片裁剪 |
| 没有文件的应用 | 一份清单和它自己的页面，同样加一行 | 会议、聊天、邮件 |
| 服务端能力 | `server/modules/<名字>` 一个模块，在 [server/main.ts](../server/main.ts) 的列表里加一行，在 [shared/api.ts](../shared/api.ts) 里写它的状态和路由 | 会议信令、消息存储、邮件收发、视频转码 |

加完后跑 `pnpm check`：它做页面和服务端的类型检查，并检查依赖方向（平台不引用应用，应用之间、模块之间互不引用）。两个应用都要用的东西放进 `src/platform`，两个模块都要用的放进 `server/core`。

## 创建文件的应用

清单声明应用和它的文件类型。平台根据清单把它放进启动器、Drive 的新建菜单和类型筛选，给它一个首页，并在打开文件时加载它的编辑器。

```tsx
// src/apps/video/manifest.tsx
import type { AppManifest } from "../../platform/apps";
import { FileAppHome } from "../../platform/home";
import { Clapperboard } from "../../platform/ui/icons";

export const video: AppManifest = {
  id: "video",                 // 地址是 #/video
  name: "Video",
  color: "#c5221f",
  icon: Clapperboard,
  Page: FileAppHome,           // 平台的首页：模板、最近文件、搜索
  kinds: [{
    id: "video",               // 写进每个文件，定下来就不能改
    label: "Video", plural: "Videos", title: "Untitled video",
    color: "#c5221f", icon: Clapperboard,
    frame: "slide",            // 卡片上的画面比例：page、sheet 或 slide
    // 编辑器在打开文件时才加载，不要在清单里直接 import 它
    editor: async () => (await import("./editor")).editor,
  }],
};
```

编辑器模块实现 [src/platform/editor/session.ts](../src/platform/editor/session.ts) 里的接口，其余的（标题栏、重命名、星标、移动、保存状态、菜单栏、工具栏、离开时保存、封面刷新）由平台的编辑器外壳提供：

```ts
// src/apps/video/editor.ts
import type { EditorModule } from "../../platform/editor/session";

export const editor: EditorModule = {
  async mount(container, file, data, { locale }) {
    // 在 container 里建起编辑界面，data 是上次 save() 返回的内容，新文件时为 undefined
    return {
      save: () => project,                 // 要保存的内容，结构由编辑器自己定
      preview: () => "",                    // 给文件列表用的文字预览
      watch: ({ edited, acted, grew }) => stop,   // 内容变了调 edited()，外壳负责保存
      zoom: (ratio) => {},
      dispose: () => {},
    };
  },
  menus: (session) => [/* 菜单栏，数据驱动，见 src/platform/ui/menu.ts */],
  toolbar: (session) => [/* 工具栏条目，见 src/platform/ui/Toolbar.tsx */],
};
```

文件类型还能声明这些，都是可选的：

| 字段 | 作用 |
| --- | --- |
| `View` | 代替 `editor`：一整页自己的界面，用于只看不编辑的类型（Drive 的上传件预览就是这样） |
| `Miniature` | 没有封面时在卡片上画的示意图。不声明就显示图标 |
| `cover` | 让服务端从保存的内容画封面，`unit` 是 [shared/api.ts](../shared/api.ts) 里列出的类型 |
| `templates` | 首页模板条里的模板 |
| `converts`、`convertsOnUpload` | 哪些扩展名的上传文件可以用它打开；哪些在上传时直接转成它 |
| `creatable: false` | 不出现在新建菜单里 |

图片裁剪编辑的是上传的图片。给它的文件类型声明 `converts: ["png", "jpg", …]`，Drive 的「打开方式」里就会出现它：选中后在原图旁边生成一个这种类型的新文件，第一次打开时外壳把原图的字节交给编辑器的 `exchange.importFile`，转成编辑器自己的内容，原图不动。直接改写上传件本身（不另存文件）现在不支持。

图标来自 Material Symbols，要用的图标先加到 [scripts/icons.mjs](../scripts/icons.mjs) 的表里再运行一次。界面文字用英文原文作键，中文加在 [zh-CN.ts](../src/platform/i18n/zh-CN.ts)。

## 没有文件的应用

会议、聊天、邮件没有文件类型，只有页面。地址 `#/<id>` 和它下面的一切都交给应用的页面，`route` 是 `#` 后面的完整地址。

```tsx
// src/apps/meet/manifest.tsx
import { lazy } from "react";
import type { AppManifest } from "../../platform/apps";
import { Videocam } from "../../platform/ui/icons";

export const meet: AppManifest = {
  id: "meet",
  name: "Meet",
  color: "#00832d",
  icon: Videocam,
  Page: lazy(() => import("./Meet")),           // 收到 { app, route, files }
  title: (route) => route.split("/")[2],        // 标签页标题里应用名前面的部分
};
```

页面里可以用平台的启动器（`AppsLauncher`）、账号菜单（`AccountMenu`）、图标（`ProductIcon`）、弹出菜单和对话框，保持和其他应用一致的顶栏：启动器后面跟着账号头像。

## 服务端模块

模块在启动时拿到上下文：配置、Fastify 应用、HTTP 服务（WebSocket 升级用它）、请求的身份、路由守卫、自己的数据目录。模块有两类调用者：页面走 HTTP 路由，AI 助手这样的程序走 MCP 工具。两者写在同一个模块里，都会被告知调用者是谁（Principal），见 [identity-and-mcp.md](identity-and-mcp.md)。

```ts
// server/modules/meet.ts（示意。ws 需要先加进依赖）
import { WebSocketServer } from "ws";
import { API } from "../../shared/api.ts";
import type { ServerModule } from "../core/module.ts";

export const meet: ServerModule = {
  name: "meet",
  async start({ app, http, identify, allow, directory }) {
    const rooms = new Map();
    const sockets = new WebSocketServer({ noServer: true });
    http.on("upgrade", (request, socket, head) => {
      if (!request.url?.startsWith(`${API}/meet/`)) return;
      const user = identify(request);           // 本地模式是固定的本地用户，有账号时是登录的人；没登录是 undefined
      sockets.handleUpgrade(request, socket, head, (peer) => { /* 信令 */ });
    });
    // allow("write")：没登录回 401，没有写权限回 403，通过后 request.principal 是调用者。
    // schema 用来校验输入，也是接口文档（GET /workspace-api/openapi.json）的来源。
    app.post(`${API}/meet/rooms`, {
      preHandler: allow("write"),
      schema: { summary: "Create a meeting room", tags: ["meet"], body: { type: "object", properties: { title: { type: "string" } } } },
    }, async (request) => { /* 建房间 */ });
    return {
      status: () => ({ rooms: rooms.size }),    // 页面通过 serverStatus() 的 modules.meet 读到
      tools: [{                                 // MCP 客户端在 POST /workspace-api/mcp 看到并调用
        name: "meet_create_room",
        description: "Creates a meeting room and returns the link to join it.",
        input: { type: "object", properties: { title: { type: "string" } } },
        scope: "write",
        call: async ({ title }, principal) => ({ text: createRoom(String(title ?? ""), principal.user).link }),
      }],
      close: () => sockets.close(),
    };
  },
};
```

模块之间不互相引用。一个模块要用到工作区里的文件时（读快照、保存、新建），向 [server/main.ts](../server/main.ts) 要 [server/core/documents.ts](../server/core/documents.ts) 里的 `Documents` 接口，`office` 模块就是这样做的：`office(documentsOf(fileStore))`。

然后在 [server/main.ts](../server/main.ts) 的 `modules` 里加上它，在 [shared/api.ts](../shared/api.ts) 的 `ModuleStatus` 和 `routes` 里写上它的状态和路由。页面这边用 `serverStatus()` 判断模块在不在：服务端没开或者没装这个模块时，应用照常显示，只把依赖它的入口置灰并说明原因。

服务端代码由 Node 直接运行 TypeScript（`--experimental-strip-types`），所以只能用可以直接擦除的语法：不用 `enum`、参数属性和命名空间，类型导入写 `import type`，相对路径带 `.ts` 后缀。`tsconfig.server.json` 会检查这些。

## 计划中的应用还缺什么

下面是计划中的应用要用到的平台能力和它们的现状。账号和服务端存储是会议、聊天、邮件的前提，这两样已经有了。

| 能力 | 现状 | 谁需要 |
| --- | --- | --- |
| 账号与身份 | 有。本地模式是固定的一位用户；`WORKSPACE_AUTH=oidc` 时人们用 OIDC 登录，有登录页、头像和账号菜单。还没有成员和角色，也没有给程序的令牌。见 [identity-and-mcp.md](identity-and-mcp.md) | 会议、聊天、邮件；Share、多人评论、版本历史；对外的 MCP |
| 服务端存储与同步 | 文件目录和内容已经在服务端（`files` 模块，SQLite）。每个人有自己的文件，还不能共享；别的浏览器的改动要等切回标签页才看到 | 所有多人功能；聊天记录、邮件、会议记录 |
| 实时通道 | 只有 Univer 自己的协作通道。模块可以用 `http` 自己接 WebSocket，但没有共用的订阅和在线状态 | 会议信令、聊天、通知 |
| 通知与未读数 | 没有。启动器和标签页标题不显示未读 | 聊天、邮件、会议邀请 |
| 媒体处理 | 服务端没有转码和合成。浏览器能做预览，导出成片需要服务端 | 视频编辑 |
| 应用自己的浏览器数据 | 一个数据库、三张表（文件、内容、封面），都在 [storage.ts](../src/platform/storage.ts) 里。应用要存别的东西时再开放按应用建表 | 聊天和邮件的离线缓存、视频的素材索引 |
| 按应用拆分的语言包 | 中文是一个文件，随语言加载。应用多了以后按应用拆开，各自随应用加载 | 所有新应用 |

每个应用都要支持 MCP，所以顺序是：服务端存储（完成），账号（完成），文件工具和给程序的授权（进行中），然后才是新应用，每个新应用的模块同时带上路由和工具。视频编辑和图片裁剪的界面部分只用现有的平台能力，可以和前几步并行做。详细的顺序在 [identity-and-mcp.md](identity-and-mcp.md) 末尾。
