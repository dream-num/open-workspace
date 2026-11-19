# 0001 技术栈：全部 TypeScript，运行在 Node 上

日期：2026-11-20。状态：已定。Fastify 已经换上（S1）。“升到 Node 24”还没有执行：开发和验证用的环境都还是 Node 22，在那之前不改 `engines`。

## 决定

| 层 | 用什么 | 说明 |
| --- | --- | --- |
| 语言 | TypeScript | 页面、服务端、脚本、MCP 工具都是。接口定义在 `shared/` 里两边共用 |
| 页面 | React + Vite | 不变 |
| 运行时 | Node.js 的长期支持版 | 现在声明 22.12 以上；做服务端存储时升到 24，和 Univer 的服务端示例、univer-workspace 一致 |
| HTTP 框架 | Fastify 5 | 已经从 Express 5 换过来 |
| 校验与接口文档 | 路由上的 JSON Schema | Fastify 用它校验输入、序列化输出，并生成 OpenAPI。MCP 工具的参数本来就是 JSON Schema，一份定义两处用 |
| 数据库 | 先只用 SQLite，保留换成 PostgreSQL 的路 | 和 Univer Server SDK 走同一条路，见下面“数据库”一节 |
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

换的时候只有四条路由，代价小；等存储接口写出来再换就贵了，所以排在存储之前做完了。

## 数据库：先用 SQLite，和 Server SDK 一致

Univer Server SDK 默认用 SQLite，驱动是 `libsql`，同时发布了 PostgreSQL 的适配器（`@univerjs-pro/collaboration-database-postgres`，1.5.2）。工作区自己的数据跟它走同一条路：

- **现在全部存 SQLite。** 用的就是 SDK 已经带进来的 `libsql`，不加新的依赖。
- **同一个目录，两个文件。** SDK 的协作数据在 `.data/collaboration.sqlite`，工作区自己的数据（文件目录、内容索引、用户、会话，以后的聊天和邮件）在 `.data/workspace.sqlite`。不放进同一个文件，是因为 SDK 的库由 SDK 自己建表、升级和备份，我们的表混进去会被它的升级和备份牵连。两边只靠文件 ID 关联，不需要跨库事务。
- **上传件的字节放在磁盘上**（`.data/files/`），数据库里只记元数据，和 SDK 的做法一样。以后可以换成对象存储。

为了以后能换 PostgreSQL，从第一张表起守住这几条：

1. 每个模块定义自己的存取接口（要什么数据、怎么改），模块的其他代码只用接口。SQL 只出现在 `server/db/sqlite/<模块>/` 里，换数据库就是在 `server/db/postgres/<模块>/` 再写一份实现。不引入 ORM。univer-workspace 也是这样分的。
2. 只用两种数据库都有的东西：主键用文本 ID，时间用整数毫秒，JSON 存成文本，不依赖 SQLite 特有的宽松类型。
3. 建表和改表用按编号排列的升级脚本，每种数据库各一套，启动时执行。
4. 用配置项选择数据库（`WORKSPACE_DATABASE`，现在只有 `sqlite`）。切换时 SDK 那边同时换成它的 PostgreSQL 适配器。

什么时候该换：多个服务实例要共用一份数据，或者同时写入的人多到 SQLite 的单写者模型成为瓶颈。单机自部署和小团队用 SQLite 就够。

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
| 一开始就上 PostgreSQL | 本机开发和单机自部署要多装一个数据库服务。SQLite 一个文件就能跑，够用到需要多实例的时候 |
