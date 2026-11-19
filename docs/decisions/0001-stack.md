# 0001 技术栈：全部 TypeScript，运行在 Node 上

日期：2026-11-20。状态：已定，其中“换 Fastify”和“升到 Node 24”还没有执行，见 [roadmap.md](../roadmap.md) 的 S1。

## 决定

| 层 | 用什么 | 说明 |
| --- | --- | --- |
| 语言 | TypeScript | 页面、服务端、脚本、MCP 工具都是。接口定义在 `shared/` 里两边共用 |
| 页面 | React + Vite | 不变 |
| 运行时 | Node.js 的长期支持版 | 现在声明 22.12 以上；做服务端存储时升到 24，和 Univer 的服务端示例、univer-workspace 一致 |
| HTTP 框架 | Fastify | 现在是 Express 5，在做存储接口之前换掉 |
| 校验与接口文档 | 路由上的 JSON Schema | Fastify 用它校验输入、序列化输出，并生成 OpenAPI。MCP 工具的参数本来就是 JSON Schema，一份定义两处用 |
| 数据库 | 本机用 SQLite，多人部署用 PostgreSQL | 每个模块定义自己的存取接口，SQL 写在各驱动的目录里，不引入 ORM。univer-workspace 也是这样分的 |
| 原生加速 | Rust，经 napi-rs 接进 Node，经 WebAssembly 接进浏览器 | 只在量出瓶颈之后，并且只放在一个窄接口后面 |

## 为什么全部用 TypeScript

- 页面、服务端和 MCP 工具共用同一份类型，接口改了哪边没跟上，类型检查当场报错。
- Univer SDK 的浏览器端、服务端和无界面运行时都是 JavaScript 包，换别的语言写服务端就用不了。
- 多个 agent 并行开发时，一种语言、一套检查命令，交接成本最低。

## 运行时：Node，不用 Bun 或 Deno

Univer 的服务端包带原生模块（SQLite 适配器、转换引擎），协作通道要挂在 Node 的 `http.Server` 上，服务端代码靠 Node 直接运行 TypeScript。Bun 在纯 JavaScript 的接口服务上更快，但多篇公开的评测都把原生模块列为它只部分支持的地方（[对照表](https://tech-insider.org/en/bun-vs-nodejs-2026/)、[运行时比较](https://www.pkgpulse.com/guides/nodejs-runtime-comparison)），这正好是我们依赖最重的部分。这次没有实测 Bun：它的可执行文件在开发用的虚拟机里装不上。以后要评估，先确认 Univer 的服务端包能在上面加载。

## HTTP 框架：Fastify

在这台开发机的 Linux 虚拟机里量了一次（4 核，Node 22.23.5，64 个连接，每项 5 秒，压测工具和服务在同一台机器上，只跑了一轮，数字只用来比较相对高低）：

| 框架 | 返回一段 JSON（请求/秒） | 解析并回应一段 JSON（请求/秒） |
| --- | --- | --- |
| 只用 `node:http` | 85,395 | 52,925 |
| Fastify 5.12.8 | 80,032 | 46,442 |
| Hono 4.13.19（`@hono/node-server`） | 75,629 | 44,451 |
| Express 5.3.0 | 16,968 | 13,326 |

公开的评测结论相同，差距小一些：2026 年 9 月在 Node 24 上的一组测试里，Fastify 和 Hono 相差不到 1%（约 9.2 万请求/秒），Express 5 约 6 万（[来源](https://www.techplained.com/hono-vs-express-vs-fastify)）。

Fastify 和 Hono 一样快，选 Fastify 的原因不在速度：

- 我们需要 Node 的 `http.Server`（Univer 的协作通道和 MCP 的传输都挂在上面），Fastify 就是建在它上面的。Hono 的长处是同一份代码能跑在 Bun 和边缘运行时上，我们用不到。
- 路由自带 JSON Schema 校验和序列化，能生成 OpenAPI。存储、聊天、邮件这些接口数量多，需要这个。
- 它的插件封装和我们的模块一一对应：一个模块一个插件，各自的路由和钩子互不影响。

要说清楚的是：框架的开销不是这个项目的瓶颈。转换一个 Office 文件、画一张封面、查一次数据库，都比框架本身慢几个数量级。换框架主要是为了校验和接口文档，速度是顺带的。univer-workspace 至今用的是 Express 5 加 zod。

现在只有四条路由，换的代价小；等存储接口写出来再换就贵了，所以排在存储之前。

## Rust 放在哪里

规则是先量、再换、换在接口后面：

1. 先用 TypeScript 写出来，用真实数据量。
2. 找现成的引擎。视频用 FFmpeg，图片用 libvips（`sharp`），会议的媒体转发用 LiveKit 或 mediasoup，全文搜索用 PostgreSQL 自带的或 Meilisearch。这些比自己写一个 Rust 库省事，也更可靠。
3. 确实没有现成的，才写 Rust：服务端用 napi-rs 做成 Node 的原生模块，浏览器用 WebAssembly。
4. 不管是哪一种，都放在一个 TypeScript 接口后面，接口另一边不知道实现是什么。这样可以先用慢的实现上线，之后再换。

预计会用到原生实现的地方：视频的合成与编码、图片的大图处理、邮件的解析与索引、大表格的计算（Univer 自己负责）。

## 没有选的

| 选项 | 为什么不选 |
| --- | --- |
| Bun、Deno | 见上。原生模块的兼容性是风险，现在没有换的理由 |
| Hono | 和 Fastify 一样快，但它的可移植性我们用不到，而我们需要 Node 的 `http.Server` |
| NestJS | 多一层装饰器和依赖注入。我们的模块约定已经够用，而且服务端代码不经编译直接运行，用不了装饰器 |
| uWebSockets.js | 最快，但不是 Node 的 `http.Server`，Univer 的通道和 MCP 的传输都挂不上去 |
| ORM | 模块自己的存取接口加手写 SQL 更容易看清每个查询；两种数据库各写一份实现 |
