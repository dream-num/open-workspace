# Adding apps, server modules and capabilities

How to extend the code as it is today. The target structure, with per-organization installation and contracts packages, is in [architecture.md](../architecture.md); this guide follows the code and changes when the code does.

## Three kinds of extension

| To add | Do | Example |
| --- | --- | --- |
| An app that makes files | A manifest and an editor module under `modules/<name>/client/`, and one line in [apps/web/src/apps/index.ts](../../apps/web/src/apps/index.ts) | An image editor, a video editor |
| An app without files | A manifest and its own page, and the same one line | Meetings, chat, mail |
| Something the server does | A module with a manifest under `modules/<name>/server/`, one line in `installed` in [apps/api/src/server.ts](../../apps/api/src/server.ts), and its status and routes in [platform/core/src/api.ts](../../platform/core/src/api.ts) | Signaling, message storage, transcoding |

Run `pnpm check` afterwards. It type-checks page and server and checks the import directions: the client core imports no module, modules do not import each other, and no client code imports server code. What two modules need on the page goes into `platform/client-core/src`; what they need on the server goes into `platform/server-core/src`.

## An app that makes files

The manifest declares the app and its kinds of file. From it the platform puts the app into the launcher, into Drive's New menu and type filter, gives it a home page, and loads its editor when one of its files opens.

```tsx
// modules/video/client/manifest.tsx
import type { AppManifest } from "@open-workspace/client-core/apps";
import { FileAppHome } from "@open-workspace/client-core/home";
import { Clapperboard } from "@open-workspace/client-core/ui/icons";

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

The editor module implements the interface in [platform/client-core/src/editor/session.ts](../../platform/client-core/src/editor/session.ts). Everything else comes from the platform's editor shell: title bar, renaming, star, move, save state, menu bar, toolbar, saving on leaving, refreshing the cover.

```ts
// modules/video/client/editor.ts
import type { EditorModule } from "@open-workspace/client-core/editor/session";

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
  menus: (session) => [/* the menu bar, as data; see platform/client-core/src/ui/menu.ts */],
  toolbar: (session) => [/* toolbar entries; see platform/client-core/src/ui/Toolbar.tsx */],
};
```

A kind can also declare these. All are optional.

| Field | Effect |
| --- | --- |
| `View` | Used in place of `editor`: a whole page of its own, for kinds that are shown and not edited. Drive's viewer for uploads is one |
| `Miniature` | What a card shows when there is no cover. Without it the icon is shown |
| `cover` | Lets the server draw a cover from the saved content. `unit` is one of the types listed in [platform/core/src/api.ts](../../platform/core/src/api.ts) |
| `templates` | The templates on the home page |
| `converts`, `convertsOnUpload` | Which uploaded file extensions it can open; which are converted to it at upload |
| `creatable: false` | Leaves it out of the New menu |

An editor for uploaded files, such as an image editor, declares `converts: ["png", "jpg", …]`. Drive's "Open with" then offers it: choosing it adds a file of this kind next to the upload, and on first open the shell hands the upload's bytes to the editor's `exchange.importFile`. The upload itself is not changed. Editing an upload in place is not supported.

Icons are Material Symbols: add the name to the map in [scripts/icons.mjs](../../scripts/icons.mjs) and run the script. Interface texts are messages: give each an id in the app's namespace, its English in the app's `messages.ts` and its Chinese in `messages.zh-CN.ts`, and register both with `registerMessages` in the manifest, as [Drive's](../../modules/drive/client/manifest.tsx) does. A menu entry's English stays in the entry; its Chinese goes into the app's menu catalog under `<namespace>.menu.<entry id>`. Names and numbers that read the same in every language are marked `literal`. `pnpm check` refuses a text without an id, and [tests/languages.spec.ts](../../tests/languages.spec.ts) lists any Chinese that is missing.

## An app without files

Such an app has pages and no kinds. The address `#/<id>` and everything under it belongs to the app's page, which receives the whole address after `#` as `route`.

```tsx
// modules/meet/client/manifest.tsx
import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { Videocam } from "@open-workspace/client-core/ui/icons";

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

A module is an object with a manifest and a `start` function ([platform/server-core/src/module.ts](../../platform/server-core/src/module.ts)). The manifest says what the module is and what it needs: its id, its version, the version of the module contract it was built for (`PLATFORM_API`), and the services it requires, uses when they are there, and provides, each named by a token. `start` is handed a context (the settings, the Fastify application, the HTTP server for WebSocket upgrades, who is calling, a guard for routes, and a data folder of its own) and the services its manifest names. It has two kinds of caller, the page through routes and programs through capabilities, and serves both from the same code. Both are told who is calling, as a `Principal`.

```ts
// modules/meet/server/index.ts (a sketch; `ws` would have to be added as a dependency)
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { API } from "@open-workspace/core/api";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { DOCUMENTS } from "@open-workspace/server-core/documents";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

const rooms = new Map<string, { title: string; host: string }>();

// What programs and flows can do: described once, served by every channel it names.
const createRoom: Capability<{ title?: string }> = {
  definition: {
    id: "meet.room.create", version: 1, module: "meet", kind: "command", effect: "write", idempotent: false,
    description: "Creates a meeting room and answers with the link to join it.",
    input: { type: "object", properties: { title: { type: "string", description: "What the meeting is about." } } },
    output: { type: "object", properties: { link: { type: "string" } }, required: ["link"] },
    channels: ["http", "mcp", "automation"], requires: { scopes: ["write"] }, execution: "inline",
  },
  run: ({ title }, context) => {
    const id = randomUUID();
    rooms.set(id, { title: title ?? "", host: context.actor.id });
    return { link: `${API}/meet/rooms/${id}` };
  },
};

export const meet: ServerModule = {
  manifest: {
    id: "meet",                // the name in WORKSPACE_MODULES and in the status report
    version: "0.1.0",
    platform: PLATFORM_API,
    optional: [DOCUMENTS],     // attaches notes to a file when the files module is loaded
  },
  async start({ app, http, identify, allow, directory }, services) {
    const documents = services.find(DOCUMENTS);   // undefined without the files module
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
      capabilities: [createRoom],             // served over HTTP, to MCP clients and to flows
      close: () => sockets.close(),
    };
  },
};
```

Then add it to `installed` in [apps/api/src/server.ts](../../apps/api/src/server.ts), and write its status and routes into `ModuleStatus` and `routes` in [platform/core/src/api.ts](../../platform/core/src/api.ts). The page asks `serverStatus()` whether the module is there: without a server, or without the module, the app still shows and disables what depends on it, with the reason.

**What the server checks at start.** Before any module starts, the host reads every manifest and stops the server with all the reasons at once: two modules with one id, a module built for another `PLATFORM_API`, a required service that no loaded module provides and nothing binds, a service two modules provide, and modules that need each other in a circle. Then the modules start in the order their needs give and close in reverse. A module gets only what its manifest names: `services.get` for what it requires, `services.find` for what it uses when there, and `services.provide` for what it said it provides, which it has to provide while it starts. A deployment loads a subset with `WORKSPACE_MODULES`, so a module cannot count on another being there unless it requires it.

**A service of one's own.** A module that offers others a service defines the interface and a token for it together, `token<Notes>("meet.notes", "the notes of a meeting")`, lists the token under `provides`, and calls `services.provide` in `start`. Another module lists the token under `requires` or `optional`. Until the contracts packages exist ([architecture, section 4](../architecture.md#4-repository-layout)), an interface that two modules share lives in `platform/server-core/src`, as `Documents` does.

**Data.** A module that stores something declares a repository interface in its own folder, and its contract as tests beside it, as [Drive's](../../modules/drive/server/testing.ts) does. The SQL that answers it goes into `platform/database/src`: the numbered steps of its tables in `schema/<module>.ts`, with the SQLite and the PostgreSQL statement side by side, and the answers in `sqlite/<module>.ts` and `postgres/<module>.ts`, each of which runs the contract. [open.ts](../../platform/database/src/open.ts) hands the server entry the chosen database's answer, and [apps/api/src/server.ts](../../apps/api/src/server.ts) binds it to the repository's token, which the manifest requires. The module holds no SQL. Every method of a repository answers with a promise. What has to be stored together goes inside `repository.atomically(async (store) => { … })` and uses `store`, the repository inside the transaction; the one outside refuses to work there. `repositoryOf` in each database's `database.ts` builds a repository from its statements, and [testing/transactions.ts](../../platform/database/src/testing/transactions.ts) shows what both keep. `pnpm test:unit` starts a PostgreSQL of its own for the PostgreSQL side.

**Settings.** A module declares its settings in its manifest, `configuration: [{ key: "meet.maxParticipants", type: "integer", default: 100, scopes: ["organization"], narrows: true, effect: "live", … }]`, each key starting with the module's id ([platform/core/src/configuration.ts](../../platform/core/src/configuration.ts) says what a definition holds). The deployment sets it with `WORKSPACE_MEET_MAX_PARTICIPANTS` or the deployment file, an organization in Admin where `scopes` lets it, and a limit (`narrows`) can only be made stricter below the deployment. Admin lists it with nothing to add there. The module requires `CONFIGURATION` and reads the value in effect for the caller's places, `configuration.value("meet.maxParticipants", placesOf(context.workspace, context.actor.id))`, when it needs it, so that a change in Admin holds at once; a secret is read with `configuration.secret`. It never reads `process.env`. [Drive's largest upload](../../modules/drive/server/index.ts) is an example.

**Using the files.** Modules do not import each other. A module that works on files requires the `DOCUMENTS` token of [platform/server-core/src/documents.ts](../../platform/server-core/src/documents.ts), which the files module provides: find a file, read its snapshot with its revision, save, create. The office module is built that way, and the server does not start with `office` and without `files`.

**Syntax.** Node runs the server's TypeScript as it is, so only syntax that can be erased is allowed: no `enum`, no parameter properties, no namespaces, no decorators; type imports use `import type`; relative imports end in `.ts`. `tsconfig.server.json` checks this.

## Capabilities

A capability is what a program or a flow can ask a module to do (platform/core/src/capability.ts, platform/server-core/src/capabilities.ts). Its definition says it once: an id `<module>.<noun>.<verb>`, a version, a description written for a model and for a person, the JSON Schema of its input and of its output, the channels it is served over (`http`, `mcp`, `automation`), the scopes it needs, its effect, and whether running it twice does the same as once. Its implementation takes the input and an `ExecutionContext`, never a current user kept somewhere. An `availability` function says when it cannot run now and why, so that nothing is offered that would fail for want of setup.

The server checks every definition when the module starts and stops with the reasons when one breaks a rule. Every call, whatever the channel, goes through one pipeline: the channel, the scopes, availability, the input against its schema, authorization of the resources it points at, the implementation. A refusal is a `WorkspaceError` with a code from platform/core/src/errors.ts. Over HTTP the capability is `POST /workspace-api/capabilities/<id>`; to MCP clients it is the tool `<module>_<noun>_<verb>`. Nothing needs to be added to either adapter.

A capability goes by the same rules as the routes of its module. Drive's capabilities call the catalog rules in [platform/core/src/files.ts](../../platform/core/src/files.ts), exactly as its routes do. [mcp.md](mcp.md) lists the capabilities that exist.

## What the platform does not offer an app yet

An app that needs one of these has to wait for it or bring it, and should say so in its work package.

| Ability | State |
| --- | --- |
| A live channel | Only Univer's own collaboration channel. A module can accept WebSocket upgrades through `http`; there is no shared subscription or presence. Server events are requirement EVT-01, work package W7 |
| Notifications and unread counts | None. The launcher and the tab title show no counts |
| Media processing | The server does no transcoding or compositing. A browser can preview; exporting a finished video needs a worker |
| Browser storage of an app's own | One database with three stores (files, content, covers) in [storage/local.ts](../../platform/client-core/src/storage/local.ts). Stores per app are opened when an app needs them |
| A language pack per app | Each app has its catalogs, loaded with the language. Packs an administrator publishes and overrides per organization come with G3.2 |
| Sharing, members, roles | Not there; see [accounts.md](accounts.md#what-is-not-there) |
