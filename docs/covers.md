# 文件封面

Drive 和各产品首页的文件卡片上显示文件第一页的真实画面。封面由工作区服务用无头浏览器画出来（服务端渲染），浏览器只负责在合适的时候请求、缩小和保存。没开服务或条件不满足时，卡片照旧显示 [Thumbnail](../src/apps/office/Thumbnail.tsx) 画的示意图，其他功能不受影响。

## 为什么要一个真浏览器

Univer 在 Node 里的 headless 运行时只有文档模型和 Facade，没有画布。[dream-num/skills 的 univer-node-backend](https://github.com/dream-num/skills) 写明它不建立浏览器画布渲染，也不能截图；`@univerjs-pro/exchange-node` 能输出的格式是 Office 文件和 PDF，没有图片。

官方的截图路线是另一组包，univer-workspace 自己也这么用：

| 包 | 作用 |
| --- | --- |
| `@univer-cli/univer-render-page` | 一个只负责渲染的页面。本仓库的入口在 [render-page](../render-page)，`pnpm build:render` 把它构建到 `dist-render/` |
| `@univer-cli/univer-render-runtime` | 用 puppeteer-core 启动本机的 Chrome、Chromium 或 Edge，打开上面的页面，把快照交给它 |
| `@univer-cli/unit-screenshot` | 选择画哪一部分（表格区域、文档页、幻灯片页、白板内容、多维表视图），返回 PNG |

这样画出来的封面和编辑器里看到的是同一套渲染代码，字体、主题、图表都一致。三个包和其他 Univer 包一样固定在 1.5.2。

## 什么时候生成

### 业界的做法

| 产品 | 做法 | 出处 |
| --- | --- | --- |
| Google Drive | Docs、Sheets、Slides 的缩略图由 Drive 自动生成。第三方应用的缩略图在创建或更新文件时随内容一起上传，并且要求内容每改一次就传一张新的 | [Drive API：Manage file metadata](https://developers.google.com/workspace/drive/api/guides/file) |
| Nextcloud | previewgenerator 监听编辑事件，把要重画的文件记下来，由后台定时任务生成。列表里遇到还没生成的预览时仍然按需生成 | [nextcloud/previewgenerator](https://github.com/nextcloud/previewgenerator) |
| Dropbox | 给所有文件预先生成预览太浪费，完全等到请求时再生成又有延迟，于是在成本和延迟之间折中，用到时才生成 | [Dropbox Dash 的多媒体搜索](https://dropbox.tech/infrastructure/multimedia-search-dropbox-dash-evolution) |
| Figma | 缩略图在后台刷新。刷新不及时是用户长期抱怨的问题，论坛里反复要求一个手动刷新入口 | [Figma 论坛：Refresh thumbnail](https://forum.figma.com/t/refresh-thumbnail/494/) |

共同点有四条：

1. 封面跟着**已保存的内容**走，由保存或编辑事件触发，不由打开触发。
2. 在后台异步生成，不挡住用户的任何操作。
3. 按内容版本缓存，内容没变就不重画。
4. 列表显示时发现封面缺失或过期再补画，作为兜底。新封面到达之前继续显示旧的。

没有哪一家在**打开**文件时生成封面。打开时内容和上一次保存的一样，画出来的还是旧封面；这时浏览器正在加载编辑器，也是最不该加活的时候。

### 本应用的选择

| 时机 | 行为 |
| --- | --- |
| 关闭编辑器（回到列表、切到别的文件） | 等最后一次保存落盘后请求封面。这是主要路径：内容已经定下来，没有人在等 |
| 文件列表显示某个文件 | 文件没有封面时立刻请求；封面比内容旧时，等内容 4 秒没有再变化后请求。覆盖导入、转换、复制得到的文件，以及在编辑器里直接关掉标签页的情况 |
| 打开文件 | 不生成 |
| 编辑过程中 | 当前标签页不生成。别的标签页开着 Drive 时，按上一条在保存停下来之后刷新 |

每个封面记着它是从哪一次保存画出来的（`savedAt`），和文件的当前值相同就不再请求。打开文件看一眼再关掉不会触发重画，[端到端测试](../tests/workspace.spec.ts)里有这一条。

## 流程

```mermaid
sequenceDiagram
    participant E as 编辑器
    participant C as covers.tsx
    participant DB as IndexedDB
    participant S as 工作区服务
    participant B as 无头浏览器
    E->>DB: 保存快照，写入 savedAt
    E->>C: 卸载（coverAfterEditing）
    C->>DB: 读文件和已有封面，版本相同则结束
    C->>S: POST /workspace-api/cover/sheet（快照）
    S->>B: 渲染页面加载快照，截取目标区域
    B-->>S: PNG
    S-->>C: PNG，必要时带裁剪区域
    C->>C: 裁剪，缩到 640px 宽，转成 WebP
    C->>DB: 存入 covers，记下版本
    C-->>C: 通知卡片和其他标签页换图
```

浏览器端的队列一次只处理一个文件，服务端也是一次画一张。无头浏览器在第一次请求时启动，空闲 90 秒后关闭，所以连续的一批封面共用一次启动。

## 每种文件画什么

| 文件 | 截取的内容 | 卡片里怎么放 |
| --- | --- | --- |
| Sheets | 第一个可见工作表左上角约 640×480 的区域，按实际列宽和行高算出范围 | 撑满宽度，从顶部开始，超出的部分裁掉 |
| Docs | 第 1 页整页 | 同上，卡片里看到的是页面的上半部分，和 Google Drive 一样 |
| Smart Docs | 无页面文档是一整页，高度随内容。超过渲染上限（8192px）时改成带分页的副本，取第 1 页 | 同上 |
| Slides | 第 1 张幻灯片 | 完整显示，上下留白 |
| Board | 当前页的全部内容，四周留 80 的边距 | 完整显示，四周延续白板自己的底色 |
| Base | 当前表的当前视图。渲染结果带着左侧的表列表和工具栏，封面只保留表格区域 | 撑满宽度，从顶部开始 |
| PDF、上传的文件 | 不支持。截图包没有 PDF 这个类型。图片和视频在上传时已经有缩略图 | 示意图或类型图标 |

还没打开过的模板文件没有快照，保留示意图，打开并关闭一次后换成真实封面。空白的白板没有可画的内容，同样保留示意图。

## 存储

| 位置 | 内容 |
| --- | --- |
| IndexedDB `covers`（数据库版本 2 新增） | 键是文件 ID。值是 WebP 图片、宽高、画它时的内容版本、边缘的颜色（给完整显示的封面做底色） |
| `files` 里的 `savedAt` | 内容最近一次保存的时间，[saveContent](../src/platform/storage.ts) 写入。封面的版本就是这个值，没有时用创建时间 |

封面按 640px 宽保存，是卡片宽度的两倍多，高分屏上不糊。一张 2–8 KB。复制文件时连封面一起复制，彻底删除时一起删掉。封面和目录分开存，是因为每个页面都会整表读取目录。

## 服务端接口

| 接口 | 说明 |
| --- | --- |
| `GET /workspace-api/server` | 返回里多了 `covers: { ready, reason? }`。`reason` 为 `page` 表示渲染页面还没构建，`browser` 表示找不到浏览器 |
| `POST /workspace-api/cover/:kind` | `kind` 是 `sheet`、`doc`、`slide`、`board`、`base`。请求体是快照 JSON，上限 64 MB。返回 `image/png`。只需要其中一块时带响应头 `X-Cover-Crop: left,top,width,height`。内容本身画不出来（空白的白板、超出尺寸）返回 422，浏览器端在内容变化之前不再请求。渲染器自己出了问题（超时、浏览器丢失）返回 503，浏览器端 5 秒后再试一次。未知类型返回 404 |

实现在 [server/modules/covers](../server/modules/covers)：一个共用的渲染运行时、一条串行队列、单张 15 秒超时、单张不超过 1200 万像素。画不出某个文件不影响下一张；浏览器丢失或超时后，下一张会重新启动浏览器。封面不走 Exchange Service，不占导出额度。

## 运行条件

```sh
pnpm install          # 新增了三个 @univer-cli 包
pnpm build:render     # 构建渲染页面到 dist-render/，一次即可，升级 SDK 后重新构建
pnpm serve            # 启动时会说明封面是否可用
```

- 本机要有 Chrome、Chromium 或 Edge。查找顺序是环境变量 `UNIVER_RENDER_BROWSER`、SDK 的缓存、系统的常见安装位置。
- `pnpm serve` 读 `.env.local` 里的 `VITE_UNIVER_LICENSE` 交给渲染页面，封面上没有水印。没有授权时封面带 Univer 的水印。
- `WORKSPACE_RENDER_PAGE` 可以把渲染页面指到别的目录，默认是仓库里的 `dist-render/`。
- 条件不满足时，**设置 › 文件封面**里会写明缺的是哪一项。

## 耗时和资源

2026-11-19 在 Linux、8 GB 内存的机器上测得：

| 项目 | 数值 |
| --- | --- |
| 第一张封面（含启动浏览器） | 约 3 秒 |
| 之后每张 | Sheets、Docs、Base 约 0.9–1.0 秒，Board 约 2 秒 |
| 离开编辑器到 Drive 卡片换成新封面 | 约 3–5 秒，期间显示旧封面或示意图 |
| 服务返回的 PNG | 25–45 KB |
| 浏览器里保存的 WebP | 2–8 KB |
| 渲染页面 `dist-render/` | 34 MB，不进版本库 |
| 无头浏览器的内存 | 运行期间约 1 GB，空闲 90 秒后释放 |

## 限制和还没有的

- **运行时用 `--no-sandbox` 启动浏览器。** 渲染的是用户自己的文件，服务也只监听 `127.0.0.1`，目前可以接受。快照里引用的外部图片会由这个浏览器去取。放到多用户的服务器上之前，要把渲染放进隔离的容器并限制它的出站网络。
- **封面存在浏览器里。** 换一台设备要重新画。服务端接管文件之后，应该由服务在保存快照时自己排队生成，存在文件旁边，浏览器只取图，和 Google Drive 的做法一致。
- **Base 的裁剪位置是按 1.5.2 的渲染页面量出来的**（左侧表列表 251px，工具栏 82px）。SDK 改了这部分布局时要重新量。
- **Smart Docs 改成分页副本时会出现页边角标**，和编辑器里的无页面外观有一点差别，只发生在很长的文档上。
- **PDF 没有封面。** 可以在浏览器端用已经加载的 PDF 渲染器画第一页，还没做。
- **没有手动刷新入口。** 服务忙或重启浏览器时失败的封面会自动再试一次，仍然失败的在下次加载页面时重试。
