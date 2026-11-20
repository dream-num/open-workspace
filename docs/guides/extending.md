# Adding apps, server modules and tools

How to extend the code as it is today. The target structure, with packages, manifests that are checked at start and per-organization installation, is in [architecture.md](../architecture.md); this guide follows the code and changes when the code does.

## Three kinds of extension

| To add | Do | Example |
| --- | --- | --- |
| An app that makes files | A manifest and an editor module under `src/apps/<name>/`, and one line in [src/apps/index.ts](../../src/apps/index.ts) | An image editor, a video editor |
| An app without files | A manifest and its own page, and the same one line | Meetings, chat, mail |
| Something the server does | A module under `server/modules/<name>`, one line in the list in [server/main.ts](../../server/main.ts), and its status and routes in [shared/api.ts](../../shared/api.ts) | Signaling, message storage, transcoding |

Run `pnpm check` afterwards. It type-checks page and server and checks the import directions: the platform imports no app, apps do not import each other, modules do not import each other. What two apps need goes into `src/platform`; what two modules need goes into `server/core`.

## An app that makes files

The manifest declares the app and its kinds of file. From it the platform puts the app into the launcher, into Drive's New menu and type filter, gives it a home page, and loads its editor when one of its files opens.

```tsx
// src/apps/video/manifest.tsx
import type { AppManifest } from "../../platform/apps";
import { FileAppHome } from "../../platform/home";
import { Clapperboard } from "../../platform/ui/icons";

export const video: AppManifest = {
  id: "video",                 // the address is #/video
  name: "Video",
  color: "#c5221f",
  icon: Clapperboard,
  Page: FileAppHome,           // the platform's home page: templates, recent files, search
  kinds: [{
    id: "video",               // written into every file; it cannot change later
    label: "Video", plural: "Videos", title: "Untitled video",
    color: "#c5221f", icon: Clapperboard,
    frame: "slide",            // the shape of the picture on a card: page, sheet or slide
    // The editor loads when a file opens. Do not import it in the manifest.
    editor: async () => (await import("./editor")).editor,
  }],
};
```

The editor module implements the interface in [src/platform/editor/session.ts](../../src/platform/editor/session.ts). Everything else comes from the platform's editor shell: title bar, renaming, star, move, save state, menu bar, toolbar, saving on leaving, refreshing the cover.

```ts
// src/apps/video/editor.ts
import type { EditorModule } from "../../platform/editor/session";

export const editor: EditorModule = {
  async mount(container, file, data, { locale }) {
    // Build the editing interface inside `container`. `data` is what save() returned last time,
    // and undefined for a new file.
    return {
      save: () => project,                 // the content to keep; its shape is the editor's own
      preview: () => "",                    // a few lines of text for file lists
      watch: ({ edited, acted, grew }) => stop,   // call edited() when content changes; the shell saves
      zoom: (ratio) => {},
      dispose: () => {},
    };
  },
  menus: (session) => [/* the menu bar, as data; see src/platform/ui/menu.ts */],
  toolbar: (session) => [/* toolbar entries; see src/platform/ui/Toolbar.tsx */],
};
```

A kind can also declare these. All are optional.

| Field | Effect |
| --- | --- |
| `View` | Used in place of `editor`: a whole page of its own, for kinds that are shown and not edited. Drive's viewer for uploads is one |
| `Miniature` | What a card shows when there is no cover. Without it the icon is shown |
| `cover` | Lets the server draw a cover from the saved content. `unit` is one of the types listed in [shared/api.ts](../../shared/api.ts) |
| `templates` | The templates on the home page |
| `converts`, `convertsOnUpload` | Which uploaded file extensions it can open; which are converted to it at upload |
| `creatable: false` | Leaves it out of the New menu |

An editor for uploaded files, such as an image editor, declares `converts: ["png", "jpg", …]`. Drive's "Open with" then offers it: choosing it adds a file of this kind next to the upload, and on first open the shell hands the upload's bytes to the editor's `exchange.importFile`. The upload itself is not changed. Editing an upload in place is not supported.

Icons are Material Symbols: add the name to the map in [scripts/icons.mjs](../../scripts/icons.mjs) and run the script. Interface texts are English keys; add the Chinese to [zh-CN.ts](../../src/platform/i18n/zh-CN.ts).

## An app without files

Such an app has pages and no kinds. The address `#/<id>` and everything under it belongs to the app's page, which receives the whole address after `#` as `route`.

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
  Page: lazy(() => import("./Meet")),           // receives { app, route, files }
  title: (route) => route.split("/")[2],        // what the tab shows before the app's name
};
```

The page can use the platform's launcher (`AppsLauncher`), account menu (`AccountMenu`), icons (`ProductIcon`), popover menus and dialogs, so its header matches the others: the launcher, then the account picture.

## A server module

A module is handed a context when the server starts: the settings, the Fastify application, the HTTP server (for WebSocket upgrades), who is calling, a guard for routes, and a data folder of its own. It has two kinds of caller, the page through routes and programs through tools, and serves both from the same code. Both are told who is calling, as a `Principal`.

```ts
// server/modules/meet.ts (a sketch; `ws` would have to be added as a dependency)
import { WebSocketServer } from "ws";
import { API } from "../../shared/api.ts";
import type { ServerModule } from "../core/module.ts";

export const meet: ServerModule = {
  name: "meet",
  async start({ app, http, identify, allow, directory }) {
    const rooms = new Map();
    const sockets = new WebSocketServer({ noServer: true });
    http.on("upgrade", async (request, socket, head) => {
      if (!request.url?.startsWith(`${API}/meet/`)) return;
      const who = await identify(request);      // undefined when the caller has to sign in first
      sockets.handleUpgrade(request, socket, head, (peer) => { /* signaling */ });
    });
    // allow("write") answers 401 to nobody and 403 to someone without the scope;
    // past it, request.principal is the caller. The schema validates the input and
    // is where the interface description (GET /workspace-api/openapi.json) comes from.
    app.post(`${API}/meet/rooms`, {
      preHandler: allow("write"),
      schema: { summary: "Create a meeting room", tags: ["meet"], body: { type: "object", properties: { title: { type: "string" } } } },
    }, async (request) => { /* make the room */ });
    return {
      status: () => ({ rooms: rooms.size }),    // the page reads it as modules.meet from serverStatus()
      tools: [{                                 // what MCP clients see and call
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

Then add it to `modules` in [server/main.ts](../../server/main.ts), and write its status and routes into `ModuleStatus` and `routes` in [shared/api.ts](../../shared/api.ts). The page asks `serverStatus()` whether the module is there: without a server, or without the module, the app still shows and disables what depends on it, with the reason.

**Data.** A module that stores something declares a repository interface in its own folder. The SQL that answers it goes into `server/db/sqlite/`, with numbered migrations, and `server/main.ts` hands the answer to the module. The module holds no SQL. Every method of a repository answers with a promise, so that PostgreSQL can answer the same interface. What has to be stored together goes inside `repository.atomically(async (store) => { … })` and uses `store`, the repository inside the transaction; the one outside refuses to work there. `repositoryOf` in [server/db/sqlite/database.ts](../../server/db/sqlite/database.ts) builds a repository from its statements, and the tests next to it show what it keeps.

**Using the files.** Modules do not import each other. A module that works on files asks `server/main.ts` for the `Documents` port in [server/core/documents.ts](../../server/core/documents.ts): find a file, read its snapshot with its revision, save, create. The office module is built that way: `office(documentsOf(fileStore))`.

**Syntax.** Node runs the server's TypeScript as it is, so only syntax that can be erased is allowed: no `enum`, no parameter properties, no namespaces, no decorators; type imports use `import type`; relative imports end in `.ts`. `tsconfig.server.json` checks this.

## Tools

A tool is what a program can ask a module to do. Its fields are what MCP lists: a name in snake_case that no other module uses, a description written for a model, the JSON Schema of its input, the scope the caller needs, and the implementation. A caller without the scope does not see the tool. A tool that cannot do what was asked throws an error whose message says why; the caller receives it as the tool's result.

A tool goes by the same rules as the routes of its module. The files module's tools call the catalog rules in [shared/files.ts](../../shared/files.ts), exactly as its routes do. [mcp.md](mcp.md) lists the tools that exist.

## What the platform does not offer an app yet

An app that needs one of these has to wait for it or bring it, and should say so in its work package.

| Ability | State |
| --- | --- |
| A live channel | Only Univer's own collaboration channel. A module can accept WebSocket upgrades through `http`; there is no shared subscription or presence. Server events are requirement EVT-01, work package W7 |
| Notifications and unread counts | None. The launcher and the tab title show no counts |
| Media processing | The server does no transcoding or compositing. A browser can preview; exporting a finished video needs a worker |
| Browser storage of an app's own | One database with three stores (files, content, covers) in [storage/local.ts](../../src/platform/storage/local.ts). Stores per app are opened when an app needs them |
| A language pack per app | The Chinese dictionary is one file that loads with the language. It is split by app once there are more of them |
| Sharing, members, roles | Not there; see [accounts.md](accounts.md#what-is-not-there) |
