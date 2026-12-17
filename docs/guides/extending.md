# Adding apps, server modules and capabilities

How to extend the code as it is today. The target structure, with per-organization installation and contracts packages, is in [architecture.md](../architecture.md); this guide follows the code and changes when the code does.

A company that only wants the workspace to carry its name, logo, color, font, corner shape and links to its own systems needs no code: its administrators set them in Admin › Account › Brand, as configuration of the organization ([interfaces/DESIGN.md](../../interfaces/DESIGN.md#brand)). For a company-owned repository, the [extension SDK and Northstar example](../../apps/sdk/README.md) show how to add a brand, navigation and a permission-checked file action. For a customer portal that opens a picker or editor, see [embedding](embedding.md).

## Three kinds of extension

| To add | Do | Example |
| --- | --- | --- |
| An app that makes files | A manifest and an editor module under `modules/<name>/client/`, registered by its package.json | An image editor, a video editor |
| An app without files | A manifest and its own page, registered the same way | Meetings, chat, mail |
| Something the server does | A module with a manifest under `modules/<name>/server/`, registered by its package.json, and its status and routes in [platform/core/src/api.ts](../../platform/core/src/api.ts) | Signaling, message storage, transcoding |

`pnpm new:module <name>` makes the place of a new module, and [Registering a module](#registering-a-module) says what that is. Run `pnpm check` afterwards. It type-checks page and server and checks the import directions: the client core imports no module, modules do not import each other, and no client code imports server code. What two modules need on the page goes into `platform/client-core/src`; what they need on the server goes into `platform/server-core/src`.

## Registering a module

Admin › Apps › Overview takes a service's name and translations from its feature in `modules/<id>/module.json`. When a feature offers several services with different names, give its `openWorkspace.server` entry a `display` object in the same format (`name` and `translations[language].name`). The HTTP and MCP module catalogs include the names along with each service id.


The module generator imports each contribution from the public file declared in the package’s own exports. Adding a contribution writes only the local generated registries. The entry app needs a manifest dependency only when its handwritten code imports a package. A new package can still add its own pnpm lockfile importer.

A module says in its own package.json that it is there, and nothing else is edited by hand:

```jsonc
// modules/meet/server/package.json
"openWorkspace": { "server": [{ "export": "meet", "order": 145 }] }
// modules/meet/client/package.json
"openWorkspace": { "client": [{ "export": "meet", "order": 6 }] }
```

`export` names what the package exports: a `ServerModule` under `server`, an `AppManifest` under `client`, an `AdminPage` under `admin` ([below](#a-page-in-the-admin-console)); `from` names a subpath when it is not the package's main entry, and `many: true` an array of them, as Office's apps are. `order` places it: on the server the order the modules are listed in (the host still starts them in the order their needs give), in the page the order of the launcher. `pnpm modules` reads every package and writes `apps/api/src/modules.ts`, `apps/web/src/apps/modules.ts` and `apps/web/src/apps/admin.ts`, and adds the packages to the two apps' dependencies. The three lists are not committed: `pnpm install`, `pnpm check`, `pnpm dev`, `pnpm build` and `pnpm serve` write them again, from the modules and from the features this copy installs. Run `pnpm install` after adding a package, so that it is linked.

**A module is a feature.** `modules/<id>/module.json` says what people choose at install: its name and what it does, in English with translations, its `order`, whether it is `core`, and which features it `requires`. After the first `pnpm install`, the terminal lists the features: the core ones are always installed, the others are chosen and can be left out, and a module that needs another brings it along. The choice is kept in `workspace.features.json`, which git ignores; a later install asks again only about features added since, which start chosen. `pnpm features` changes it, `pnpm features --list` shows it, and `WORKSPACE_FEATURES=office,mail` (or `all`) sets it where there is no terminal, as in CI and in `docker build --build-arg WORKSPACE_FEATURES=…`. What is left out is not in the server's list, the launcher or the build ([scripts/features.mjs](../../scripts/features.mjs)).

`pnpm new:module` makes all of this for a new module, and the plan around it when there is none:

```sh
pnpm new:module tasks --server --client "Tasks" --icon ListChecks --order 70 \
  --description "Lists of things to do, with owners and dates." --zh-name "<the name in Chinese>"
```

It writes `README.md`, `DESIGN.md`, `PLAN.md` and `module.json` when they are missing (a module's plan is kept as it is), `server/` with its package, manifest and `start`, and `client/` with its package, manifest, message catalogs and their test, then registers both and sets the README's "Today" line. Files that exist are left alone, so it can add a second side later. `--planned` makes a place without the module: the server lists it as `planned` and never starts it, and naming it in `WORKSPACE_MODULES` stops the server; the launcher shows the app greyed, and its page says what is coming ([PlannedApp](../../platform/client-core/src/home/PlannedApp.tsx)). Media was the last planned module: its server side now serves the image file to programs. Mail and Contacts both serve their product capabilities and open their own pages. The first work package of a module removes `state: "planned"` from both manifests and writes what was a placeholder.

## On a phone

The page has two form factors, desktop and mobile ([formFactor.ts](../../platform/client-core/src/formFactor.ts), [design/clients.md](../design/clients.md)). Whatever draws can register a part for phones beside the desktop one; what registers none is shown in its desktop form, so nothing is missing on a phone:

| Where | For phones |
| --- | --- |
| An app's manifest | `mobile: { Page }`, a page of its own |
| A kind of file | `mobile: { editor }` or `mobile: { View }` |
| An editor module | `phone: true` when it draws its own controls on a phone; the editor shell then keeps one row above it. `mount` is told the `formFactor` either way |
| A component | `useFormFactor()` answers `desktop` or `mobile`, and stylesheets read `:root[data-form-factor="mobile"]` |

An editor on Univer registers its desktop plugins as usual and, on a phone, has them swapped for their mobile parts, as [the Office editors](../../modules/office/client/phone.ts) do: `presetsForPhone` and `pluginsForPhone` for an editor made from presets, `registerForPhone` for one that registers plugins one by one, each with the product's list of mobile plugins (`phone.<product>.ts`), loaded only on a phone. An interface plugin with no mobile part is left out there.

## A page in the Admin console

The console is laid out as Google's: Home, then Directory, Devices, Apps, Security, Reporting, Billing and Account. A module's settings appear under Apps by being declared ([Settings](#a-server-module)); a page of its own is registered like an app:

```tsx
// modules/organization/client/admin.tsx
import { lazy } from "react";
import type { AdminPage } from "@universpace/ows-client-core/admin";

export const organizationPages: AdminPage[] = [{
  id: "organization.users",   // the address is #/admin/p/organization.users
  section: "directory", name: "Users", order: 10, messages: "organization",
  // Who else finds it: holders of an admin role with one of these privileges (ids are adminPrivilegeIds from core).
  privileges: { organization: [ids.peopleManage] },
  Page: lazy(() => import("./Users")),   // receives { route }, what follows the id in the address
}, {
  id: "organization.organizations", section: "account", name: "Organizations", order: 60, messages: "organization",
  deployment: true,   // offered to the deployment's administrators alone
  Page: lazy(() => import("./Organizations")),
}];
// and in its package.json: "openWorkspace": { "admin": [{ "export": "organizationPages", "many": true, "order": 10 }] }
```

The name is translated under `<messages>.admin.<id>.name`. Admin is offered to the deployment's administrators and to the owners and administrators of the organization one works in; a page marked `deployment` only to the former. A member who was given an admin role is offered the pages whose `privileges` the role holds: one of `organization` over the whole organization, or one of `department` over the departments they administer; `"any"` is for a page anyone with a role may read. A page that declares none is offered to no role, so declare the privileges its capabilities ask for, taken from `adminPrivilegeIds` ([admin-privileges.ts](../../platform/core/src/admin-privileges.ts)). What a page shows beyond those it leaves out for a role that cannot read it, which `useAdminGrants()` tells it. The declaration decides what is offered; the server still decides every call. A page calls capabilities with `callCapability` from `@universpace/ows-client-core/capabilities`, which answers with the output or throws a `CapabilityRefusal` with its code; the message check knows a capability's id from a message's by the call it is passed to. The console keeps the pages Google's has and nothing has built yet, greyed, each naming the work package that brings it ([console.tsx](../../modules/admin/client/console.tsx)); a page with the same id takes its place. The page calls the module's capabilities, which the server restricts to administrators.

A module that has something of its own to show with its settings contributes the page `<module>.settings`: the console then lists the module once, under the page's name, and draws the module's declared settings under what the page shows, as [Sites does for the company home](../../modules/sites/client/admin.tsx).

## An app that makes files

The manifest declares the app and its kinds of file. From it the platform puts the app into the launcher, into Drive's New menu and type filter, gives it a home page, and loads its editor when one of its files opens.

```tsx
// modules/video/client/manifest.tsx
import type { AppManifest } from "@universpace/ows-client-core/apps";
import { FileAppHome } from "@universpace/ows-client-core/home";
import { Clapperboard } from "@universpace/ows-client-core/ui/icons";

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
import type { EditorModule } from "@universpace/ows-client-core/editor/session";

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

An editor for uploaded files, such as an image editor, declares `converts: ["png", "jpg", …]`. Drive's "Open with" then offers it: choosing it adds a file of this kind next to the upload, and on first open the shell hands the upload's bytes to the editor's `exchange.importFile`. The upload itself is not changed. Editing an upload in place is not supported. A kind whose editor may refuse an upload declares `fromUpload`: it is asked before the file is made, so it refuses with a message and leaves no file that opens in nothing, or makes the file itself where only the server can convert the upload, as Images does for a TIFF. A kind whose files are pictures declares `picture`, which answers a file's result in pixels; whatever places pictures from Drive asks `isPicture` and `readPicture` in `@open-workspace/client-core/pictures`, which take uploads and such files alike. Bytes the new file keeps, such as the picture itself, go into a part of that file (`putFilePart` from `@open-workspace/client-core/storage`, where `partsHere()` says the server keeps parts) and its content names the part, never base64 inside the content ([decision 0093](../decisions/0093-one-drive-file-parts-and-one-picker.md)); the image editor does this ([modules/media](../../modules/media/DESIGN.md#the-image-file)).

Icons are Material Symbols: add the name to the map in [scripts/icons.mjs](../../scripts/icons.mjs) and run the script. Interface texts are messages: give each an id in the app's namespace, its English in the app's `messages.ts` and its Chinese in `messages.zh-CN.ts`, and register both with `registerMessages` in the manifest, as [Drive's](../../modules/drive/client/manifest.tsx) does. A menu entry's English stays in the entry; its Chinese goes into the app's menu catalog under `<namespace>.menu.<entry id>`. Names and numbers that read the same in every language are marked `literal`. `pnpm check` refuses a text without an id, and [tests/languages.spec.ts](../../tests/languages.spec.ts) lists any Chinese that is missing.

## An app without files

Such an app has pages and no kinds. The address `#/<id>` and everything under it belongs to the app's page, which receives the whole address after `#` as `route`.

```tsx
// modules/meet/client/manifest.tsx
import { lazy } from "react";
import type { AppManifest } from "@universpace/ows-client-core/apps";
import { Video } from "@universpace/ows-client-core/ui/icons";

export const meet: AppManifest = {
  id: "meet",
  name: "Meet",
  color: "#00897b",
  icon: Video,
  Page: lazy(() => import("./Meet")),           // receives { app, route, files }
  title: (route) => route.split("/")[2],        // what the tab shows before the app's name
};
```

The page starts with the platform's product bar (`ProductBar` from `@universpace/ows-client-core/home/bar`): the app's mark and name, an optional search box, the language, the launcher and the account picture, as every app has them. It can use the platform's icons (`ProductIcon`), popover menus and dialogs as well.

### A side panel, and what the person has open

An app may open a panel beside every page, as Copilot's does and as Gemini's does in Google Workspace: its manifest names it, and the client core draws its button before the apps launcher in every header and in the editor's, and the open panel on the right of the page, which narrows beside it.

```tsx
// modules/copilot/client/manifest.tsx
panel: { label: "Ask Copilot", icon: Assistant, Panel: lazy(() => import("./Panel")) },   // Panel receives { app, close }
```

What a person has open is described in the context protocol (`platform/core/src/surface.ts`), for a reader such as Copilot, and no app depends on its reader. The frame describes every page (which app, page or file); an editor says what is selected in it through its session, as the sheets editor does:

```ts
// modules/office/client/sheet.ts
surface: () => ({
  providerId: providerId("office", "sheet"),                     // from @universpace/ows-client-core/surface
  selection: { sheet: "Sheet1", range: "B2:D9" },
  contentRefs: [capability("office.sheet.read", { id: file.id, range: "B2:D9" }, "The selected cells")],
}),
```

A reader reads the description with `describeSurface()` and is told when it changes with `watchSurface()`. Content is pointed at, never copied: the reader asks for it through the capability, with its own permission.

## A server module

A module is an object with a manifest and a `start` function ([platform/server-core/src/module.ts](../../platform/server-core/src/module.ts)). The manifest says what the module is and what it needs: its id, its version, the version of the module contract it was built for (`PLATFORM_API`), and the services it requires, uses when they are there, and provides, each named by a token. `start` is handed a context (the settings, the Fastify application, the HTTP server for WebSocket upgrades, who is calling, a guard for routes, and a data folder of its own) and the services its manifest names. It has two kinds of caller, the page through routes and programs through capabilities, and serves both from the same code. Both are told who is calling, as a `Principal`.

```ts
// modules/meet/server/index.ts (a sketch; `ws` would have to be added as a dependency)
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { API } from "@open-workspace/core/api";
import type { Capability } from "@universpace/ows-core/capabilities";
import { DOCUMENTS } from "@universpace/ows-core/documents";
import { PLATFORM_API, type ServerModule } from "@universpace/ows-core/module";

const rooms = new Map<string, { title: string; host: string }>();

// What programs and flows can do: described once, served by every channel it names.
const createRoom: Capability<{ title?: string }> = {
  definition: {
    id: "meet.room.create", version: 1, module: "meet", kind: "command", effect: "write", idempotent: false, openWorld: false,
    acts: [{ act: "create", resource: "meet.meeting" }],
    description: "Creates a meeting room, titled as given, and answers with the link people open to join it.",
    input: { type: "object", properties: { title: { type: "string", description: "What the meeting is about." } } },
    output: { type: "object", properties: { link: { type: "string" } }, required: ["link"] },
    channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["write"] }, execution: "inline",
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
      capabilities: [createRoom],             // served over HTTP, to MCP clients, on the command line and to flows
      close: () => sockets.close(),
    };
  },
};
```

Then register it in its package.json ([Registering a module](#registering-a-module)), and write its status and routes into `ModuleStatus` and `routes` in [platform/core/src/api.ts](../../platform/core/src/api.ts). The page asks `serverStatus()` whether the module is there: without a server, or without the module, the app still shows and disables what depends on it, with the reason.

**What the server checks at start.** Before any module starts, the server reads every manifest and stops with all the reasons at once: a setting or an event whose name does not start with the module's id, an event of the wrong form or declared twice ([manifest.ts](../../platform/server-core/src/manifest.ts)), two modules with one id, a module built for another `PLATFORM_API`, a required service that no loaded module provides and nothing binds, a service two modules provide, and modules that need each other in a circle. Then the modules start in the order their needs give and close in reverse. A module gets only what its manifest names: `services.get` for what it requires, `services.find` for what it uses when there, and `services.provide` for what it said it provides, which it has to provide while it starts. A deployment loads a subset with `WORKSPACE_MODULES`, so a module cannot count on another being there unless it requires it.

**A service of one's own.** A module that offers others a service defines the interface and a token for it together, `token<Notes>("meet.notes", "the notes of a meeting")`, lists the token under `provides`, and calls `services.provide` in `start`. Another module lists the token under `requires` or `optional`. Until the contracts packages exist ([architecture, section 4](../architecture.md#4-repository-layout)), an interface that two modules share lives in `platform/server-core/src`, as `Documents` does.

**An organization's services.** Each organization's administrators turn the loaded modules on and off for their people (W9, [decision 0024](../decisions/0024-services-per-organization.md)). A module needs to do nothing for it: its capabilities are refused where it is off, `allow` refuses its routes with 403 `not_enabled`, its tasks stop and its subscribers are not handed that organization's events. A module that serves through a transport of its own, such as a WebSocket, asks `context.isOn(workspace)` before it lets a caller in, as [the collaboration endpoint](../../modules/office/server/exchange.ts) does. A module that every other stands on says `essential: true` in its manifest and cannot be turned off. On the page, an app is the service of the module of its id, or of `service` in its manifest when that differs, as the Office editors are `office`'s. A capability that changes an organization's administration says `administrative: true`, and reaches MCP only where the organization opened administration to apps.

**Data.** A module that stores something declares a repository interface in its own folder, and its contract as tests beside it, as [Drive's](../../modules/drive/server/testing.ts) does. The SQL that answers it goes into `platform/database/src`: the numbered steps of its tables in `schema/<module>.ts`, with the SQLite and the PostgreSQL statement side by side, and the answers in `sqlite/<module>.ts` and `postgres/<module>.ts`, each of which runs the contract. [open.ts](../../platform/database/src/open.ts) hands the server entry the chosen database's answer, and [apps/api/src/server.ts](../../apps/api/src/server.ts) binds it to the repository's token, which the manifest requires. The module holds no SQL. Every method of a repository answers with a promise. What has to be stored together goes inside `repository.atomically(async (store) => { … })` and uses `store`, the repository inside the transaction; the one outside refuses to work there. `repositoryOf` in each database's `database.ts` builds a repository from its statements, and [testing/transactions.ts](../../platform/database/src/testing/transactions.ts) shows what both keep. `pnpm test:unit` starts a PostgreSQL of its own for the PostgreSQL side.

**Settings.** A module declares its settings in its manifest, `configuration: [{ key: "meet.maxParticipants", type: "integer", default: 100, scopes: ["organization"], narrows: true, effect: "live", … }]`, each key starting with the module's id ([platform/core/src/configuration.ts](../../platform/core/src/configuration.ts) says what a definition holds). The deployment sets it with `WORKSPACE_MEET_MAX_PARTICIPANTS` or the deployment file, an organization in Admin where `scopes` lets it, and a limit (`narrows`) can only be made stricter below the deployment. Admin lists it with nothing to add there. The module requires `CONFIGURATION` and reads the value in effect for the caller's places, `configuration.value("meet.maxParticipants", placesOf(context.workspace, context.actor.id))`, when it needs it, so that a change in Admin holds at once; a secret is read with `configuration.secret`. It never reads `process.env`. [Drive's largest upload](../../modules/drive/server/index.ts) is an example.

**Events.** A module declares the kinds of event it publishes in its manifest, beside its settings: `events: [{ type: "meet.meeting.ended", version: 1, description: "A meeting ended.", resource: "meet.meeting", data: { type: "object", properties: { meeting: { type: "string" } } } }]` ([platform/core/src/event.ts](../../platform/core/src/event.ts)). An event refers to what changed and does not carry it. The server checks the declarations at start and `workspace.module.list` lists them, so flows can be made from them. To publish, the module names `EVENTS` under `optional` (or `requires`) and calls `events.publish(context, "meet.meeting.ended", { meeting }, { subject: meeting })` inside the `atomically` of the change: the outbox joins that transaction, so the event is kept exactly when the change is ([decision 0021](../decisions/0021-tasks-events-and-audit.md)). The envelope is built from the context: the organization, the actor, the request and the chain of work it belongs to. To listen, a module calls `events.subscribe({ name: "meet.recorder", types: ["meet.*"], handle })` while it starts; each event reaches it as a delivery task, at least once, so it deduplicates by the event's `id`. [The files](../../modules/drive/server/index.ts) publish; [automation](../../modules/automation/server/engine.ts) listens.

**Telling people.** A module does not write to anyone: it says what happened and for whom, and the notifications module keeps it, shows it in each person's list in their language and time zone, and sends it to their phones ([decision 0052](../decisions/0052-notifications-rendered-per-reader.md)). A module with mentions publishes `<module>.mention.created` with the data of `MentionCreated` and is listened to, with nothing more to do. The person is told after the delay the organization sets, and its author may undo it until then (decision 0094): the module declares `<module>.mention.removed` too (`mentionRemovedEvent`) and publishes it with the same mention when the name is edited out or its place is deleted, so what is still held tells nobody; and its page renders `MentionNotice` of `@open-workspace/client-core/people/MentionNotice` with its app's name and calls `mentionMade()` after it sent or saved something with a mention. The delay, the undo and the cancellation are the notifications module's; a module writes no timer. The mention's event reaches every reader of the place at once, as before: a mention may still be taken back for the length of the delay, and "the person was told" is `notifications.notification.created`, or `notifications.mention.told` for the module itself. Give every mention an anchor of its own, since one is held per person and place. A module with marks of its own for a mention, as Chat's mention count, asks `MENTION_DELAY` how long mentions are held, holds its marks back and raises them when `notifications.mention.told` names its place. Chat also asks for a mention's own alert apart, with `chat.alert.requested`: that event reaches every reader of the conversation, so it names only whom and where and nothing of what the person chose to be told of, and Chat answers `MENTION_ALERTS` instead, which the notifications module asks on the server when the delay ends. A person's choices, and what is derived from them, go in no event others may read. What one request publishes about one person at one place is one mention, though it may be two events (Chat's alert and its `chat.mention.created`): a telling, an Undo, or a drop when the delay ended outlives the other event because both carry that request's id. A module that publishes two events for one mention publishes them from the same request, and names a person at a place once in a request. It publishes `<module>.mention.created` for a name newly put in, not again for one still there: a name put in again by a later request, once the earlier mention there ended (told, undone or removed), is a new mention, held with its notice and told again, whatever the person did with the earlier notification. Nothing an author sees depends on what the person did with their notifications, and a module shows no one what another person did with theirs. For anything else it names `NOTIFICATIONS` of [platform/server-core/src/notifications.ts](../../platform/server-core/src/notifications.ts) under `optional`, registers its texts while it starts, `notifications.catalog("meet", { "en-US": { "meet.invitation.title": "{organizer} invited you to {title}" }, "zh-CN": { … } })`, and calls `notifications.notify(context, { recipients, app: "meet", category: "invitation", key, title: { id: "meet.invitation.title", params: { organizer: { person: id }, title } }, body: { id, params: { start: { instant, timeZone } } }, link, actor })` inside the `atomically` of its change. `key` is the business id of what happened: asking again under it tells nobody twice. A person is a parameter by id and an instant one with the zone it was planned in, so each reader gets the name as it is now and their own wall clock. A call rings with `call: { id, state: "ringing", expiresAt }` and stops with `state: "stopped"` under the same key; `withdraw(context, key)` takes back what is unread.

**Tasks.** Work that takes more than a moment runs as a task, never in the request ([decision 0016](../decisions/0016-heavy-work-optional-and-queued.md)). The module requires `TASKS`, defines its queue with its limits (`tasks.defineQueue({ name: "meet.recording", concurrency: 2, timeoutMs: …, maxWaiting: …, maxWaitingPerOrganization: …, organizationShare: 1 })`) and the kinds of task it runs (`tasks.define({ kind: "meet.recording.make", queue: "meet.recording", run })`) while it starts, and enqueues one as the caller with `tasks.enqueue(kind, input, context, { priority: "interactive", idempotencyKey })`, which answers with the task to follow; a capability that does that declares `execution: "task"` and answers with `handleOf(task)`. `run` gets the input, the context of the one who asked as they are now, and a signal that aborts on timeout or cancel. It throws `RetryLater` when its service asks to wait or is out of reach; any other error is tried again with backoff, and a `WorkspaceError` that no attempt can change fails the task at once. The person follows it with `workspace.task.get`; Admin › Reporting › Tasks shows the organization's. A task someone asked for publishes `workspace.task.completed`, `failed` or `cancelled` when it ends, and a caller of a capability that runs as a task can give a `callback` address to be told ([below](#outside-programs-subscriptions-and-callbacks)); the module does nothing for either.

**Models.** A module that asks a model for something never holds a key, names a provider or imports an SDK ([decision 0018](../decisions/0018-models.md)). It declares each place it uses one in its manifest, `models: [{ id: "meet.summary", kind: "chat", needs: ["structured-output"], sends: ["recordings"], label: "Meeting summaries", description: "Summarizes a meeting's transcript." }]` ([platform/server-core/src/models.ts](../../platform/server-core/src/models.ts)): the id starts with the module's, the kind is one of `chat`, `fast`, `vision`, `embedding`, `speech` and `transcription`. Each use says what it `sends` (`messages`, `documents`, `recordings`, `typed`, `files`; [data-policy.ts](../../platform/server-core/src/data-policy.ts)), which an organization's policy may keep on its own servers. It groups its uses into AI features beside them, `aiFeatures: [{ id: "meet.notes", name: "Meeting notes", description: "Writes notes of a meeting from its transcript.", uses: ["meet.summary"], runs: "itself" }]`: each use in exactly one feature, which sends what its uses send and says whether it runs when `asked` or by `itself`, and, with `proposed: true`, that the quick set-up ticks it, which is never allowed for one that runs by itself ([decision 0054](../decisions/0054-ai-features-are-turned-on.md)). Admin › Apps › AI models › Features lists it with nothing to add there; it is off until an administrator turns it on and confirms a model for each use, its kind's default only proposed. The module names `MODELS` under `requires` and calls `models.generate({ use: "meet.summary", messages, output }, context)` or `models.embed(…)` with the caller's context; the models module waits its turn on the connection's queue, falls back, and records the usage. A capability built on a use answers `availability: (context) => models.available("meet.summary", context)`, so that it is not offered where an organization did not turn its feature on, turned the use off, or no model serves it. A module never turns a feature on itself. [The models module's fixture](../../modules/models/server/fixture.ts) is an example.

An Admin page that supplies its own editor for registered settings can declare their keys in its `managedSettings` array. The console draws the remaining module settings below the page.

**A step of the first set-up.** A module that has something an administrator decides when the workspace is new declares it in its manifest, beside its settings: `setup: [{ id: "meet.rooms", order: 50, title: "Meeting rooms", description: "The rooms people book. It can wait.", capabilities: ["meet.room.create"], after: ["models.connection"], meanwhile: "Nobody can book a room." }]` ([platform/core/src/setup.ts](../../platform/core/src/setup.ts)). The set-up pages and the list at the top of Admin show the steps of the loaded modules and no others; `useKinds: ["transcription"]` shows one only where a loaded module declares a use of that kind of model, and `required` refuses "Later". The step is done by the capabilities it names, which a program calls in their order. Its state is the organization's, kept by Admin: the module says it is done with `SETUP` (`setup.done(context, id)`, looked up when used) where its capability finished it, or registers how its own data tells with `SETUP_PROBES.derive(id, (workspace) => …)` while it starts ([platform/server-core/src/setup.ts](../../platform/server-core/src/setup.ts)). On the page, the module's Admin page draws the step: `setup: [{ step: "meet.rooms", Step: lazy(() => import("./SetupRooms")) }]` on its `AdminPage`, a component handed `{ step, done, later, alive }`; a step no page draws shows what it decides and its capabilities. Its title and description are translated under `<module>.setup.<name>.title` and `.description`, as [the models' steps](../../modules/models/client/admin.tsx) are.

**Fixtures for the tests.** A module whose manifest says `testing: true` exists only when the server runs for the tests (`WORKSPACE_TESTING`), for a test that needs a module declaring what no module declares yet. Each module's context also carries `modules`, the manifests the server loaded, for a module that serves what the others declare.

**Requests.** Every request has an id: the one a proxy in front sent in `x-request-id`, or one the server makes. The answer carries it back, and a capability finds it as `context.requestId`, so that whatever a module records about a call can be found from the request.

**Using the files.** Modules do not import each other. A module that works on files requires the `DOCUMENTS` token of [platform/server-core/src/documents.ts](../../platform/server-core/src/documents.ts), which the files module provides: find a file, read its snapshot with its revision, save, create. The office module is built that way, and the server does not start with `office` and without `files`.

**Syntax.** Node runs the server's TypeScript as it is, so only syntax that can be erased is allowed: no `enum`, no parameter properties, no namespaces, no decorators; type imports use `import type`; relative imports end in `.ts`. `tsconfig.server.json` checks this.

### Waking someone's personal secretary

A product can declare `attention` on an event with a resource. For example, `todos.item.assigned` names `people: ["to"]` and `read: { capability: "todos.item.get", argument: "item", people: ["assignedTo"] }`. The event subject identifies the source. The named fields hold member IDs, person objects or lists of either. Admission and delivery each reopen the subject through the product's query as the recipient's own secretary. Optional `read.people` fields identify the current recipients in that result. A shared list can remain readable after reassignment while the original employee's reminder is dropped. The queue stores the event and resource references.

### What a module knows for the knowledge graph

A module that knows facts for certain, who wrote a message, who owns a to-do, which meeting made which minutes, declares them in its manifest, in `knowledge` ([platform/core/src/ontology.ts](../../platform/core/src/ontology.ts), KNO-011). It does not write to the graph: the knowledge module reads the declaration and the module's events.

```ts
knowledge: {
  // Only what the core's ontology does not have. Names start with the module's id.
  types: [{ id: "meet.Agenda", description: "What a meeting set out to cover.", kindOf: "Document" }],
  facts: [{
    event: "meet.minutes.published",                       // one of the module's own events
    source: { resource: "meet.minutes", id: "minutes" },   // the resource the facts are taken from, by a field of the event's data
    when: { field: "state", in: ["final"] },               // optional
    relations: [
      { type: "authorOf", from: { actor: true }, to: { type: "Document", resource: "meet.minutes", id: "minutes" } },
      { type: "followsFrom", from: { type: "Document", resource: "meet.minutes", id: "minutes" }, to: { type: "Meeting", resource: "meet.meeting", id: "meeting" } },
      { type: "assignedTo", from: { type: "ActionItem", resource: "meet.action", id: "action" }, to: { type: "Person", principal: "owner" } },
    ],
  }],
},
```

- An end is whoever caused the event (`actor`), a member, group or agent by the id in a field (`principal`), or a resource by the id in a field. An event carries ids, never names: an entity's name is read from the passage of the resource it is, under the reader's own access.
- The source has to be a resource type some module offers to the content index (`PASSAGE_SOURCES`), the module's own or another's, since that module answers who may read it. A fact is shown only to who may read its source and leaves the graph with it. A fact whose source nobody offers is not kept, and the server says so in its log when it starts.
- A fact stays while its source is indexed. Declare what does not change, or what ends with its source.
- The server does not start with a declaration that names an unknown type or relation, another module's, an event the module does not declare, a field the event's data does not have, or an end the relation does not take; `pnpm check` fails the same way.

## Capabilities

A capability is what a program or a flow can ask a module to do (platform/core/src/capability.ts, platform/server-core/src/capabilities.ts). Its definition says it once: an id `<module>.<noun>.<verb>`, a version, a description written for a model and for a person, the JSON Schema of its input and of its output, the channels it is served over (`http`, `mcp`, `cli`, `automation`) and why it leaves out any other, the scopes it needs, its effect, whether running it twice does the same as once, and whether it reaches beyond the workspace. Its implementation takes the input and an `ExecutionContext`, never a current user kept somewhere. An `availability` function says when it cannot run now and why, so that nothing is offered that would fail for want of setup.

**What a capability must declare.** `pnpm check` puts the server together with every module and refuses, with the reasons, a capability that does not have all of these (`scripts/capabilities.mjs`, AGF-011):

- `input`: an object schema that names its fields in `properties`, `properties: {}` when it takes nothing, each field with a type or, for a value that may be anything, a description;
- `output`: a schema that says what it answers with: an object's fields, a list's items;
- `description`: at least 80 characters, for a model and a person: what it does, what it answers with, what it needs, and which capability gives the ids it takes;
- `effect`: `none` for a query, which reads; `write`, `external` (changes something outside the workspace) or `destructive` (removes for good) for a command;
- `idempotent`: always true for a query;
- `openWorld`: whether it reaches beyond the workspace, the Internet or another system, as verifying a domain in DNS does; true for an `external` effect;
- `leftOut`: for each of `http`, `mcp`, `cli` and `automation` missing from `channels`, the reason in a sentence of at least 30 characters, written for the person reading the catalog and the agent looking for another way. Administration gives `administrationLeftOut` from platform/core/src/capability.ts. A capability on the command line is on HTTP too, since the command line calls it there.

MCP clients see `effect`, `idempotent` and `openWorld` as the tool's `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint`, and `GET /workspace-api/capabilities` lists `leftOut` beside the channels. An event declared in a manifest is refused without a schema of its data that names its fields, each with a type or a description.

The server checks every definition when the module starts and stops with the reasons when one breaks a rule. Every call, whatever the channel, goes through one pipeline: the channel, the scopes, availability, the input against its schema, authorization of the resources it points at, the answer kept under an idempotency key if the caller gave one, the implementation, and the audit record of a command or a refusal. A refusal is a `WorkspaceError` with a code from platform/core/src/errors.ts. Over HTTP the capability is `POST /workspace-api/capabilities/<id>`; to MCP clients it is the tool `<module>_<noun>_<verb>`. Nothing needs to be added to either adapter.

A capability goes by the same rules as the routes of its module. Drive's capabilities call the catalog rules in [platform/core/src/files.ts](../../platform/core/src/files.ts), exactly as its routes do. [mcp.md](mcp.md) lists the capabilities that exist.

Every command and query declares `acts`, a nonempty list. Choose an `act` and `resource` for each entry from the [grant vocabulary](../../platform/core/src/grant.ts). Add `reaches` when the act reaches people or outside systems, and `undo` when a capability can reverse the change. The HTTP catalog publishes this list as `acts`, and MCP publishes it in the tool's `_meta["open-workspace/acts"]`.

Set `target` to the string input property holding the resource id, or omit it for a collection act that needs a grant on the resource kind. When creating inside a container, name the parent property, as `drive.folder.create` does with `target: "folder"`. For targets that a single property cannot identify, the capability's `resources` hook takes precedence.

An entry without `when` applies to every call. Set `when` to a field in `input.properties` for an act that applies only when the caller supplies that field. Every value except `false` selects the act, including `null`, `[]`, `""` and `0`. For example, `drive.file.update` declares both `{ act: "edit", resource: "drive.file", target: "id" }` and `{ act: "move", resource: "drive.file", target: "id", when: "folder" }`. Renaming a file selects only `edit`. Passing `folder: null` moves it to the top level and selects both acts.

## Skills for agents

A part that has something to set up writes the skills for it, so that an agent, an administrator's Copilot or an outside one, can set it up and keep it running (AGF-018, X9). A skill is a folder beside the part's code, `skills/<name>/SKILL.md` in the Agent Skills format: `modules/mail/skills/admin-mail-providers/SKILL.md`, `connectors/slack/skills/admin-slack/SKILL.md`. The part adds the folder to the server's registry as it starts, through the optional token `SERVER_SKILLS` (platform/server-core/src/server-skills.ts):

```ts
manifest: { id: "mail", /* … */ optional: [SERVER_SKILLS] },
start(context, services) {
  services.find(SERVER_SKILLS)?.add("mail", new URL("../skills/", import.meta.url));
  // …
}
```

No list is edited anywhere else: MCP's skills extension and resources, `workspace.skills.list` and `.get`, the command line and Copilot all read the registry. The installed package copies every part's `skills` folder (apps/server/build.mjs).

The frontmatter says what it is called (its folder's name, lower case with hyphens), what it is for and when to read it (`description`, at most 1,024 characters), the version it is written for and who it is for:

```yaml
---
name: admin-mail-providers
description: Setting up people's mail for an organization - …
metadata:
  version: "{{version}}"
  audience: administrators
---
```

`audience` is `everyone`, or `administrators`: a skill only a caller who may administer is listed and given; for anyone else it does not exist. The body names capabilities as `` `capability:<id>` `` and settings as `` `setting:<key>` ``; each way in shows a capability as its own (a tool over MCP, a command on the command line).

A skill for administrators is a runbook, with these sections in this order: **Rules**, **Check first** (the capabilities that read the state), **Steps** (in order, by capability and setting), **Outside the workspace** (the console, the DNS host or the identity provider, and exactly what to copy from where), **Verify**, **When it fails** (what each refusal or state means and what to do), **Undo**. Its rules state three things, and its steps keep them: never ask for a secret, a password, a token or a key in the conversation, and never repeat one: send the administrator to the Admin field that takes it, by page and field, and continue once the state says it is set; ask before anything that changes sign-in, deletes, restores or moves data; say what could not be verified. Write it from the part's code and documents, never from memory.

`pnpm check` holds every skill to this (scripts/skills.mjs, its tests in scripts/skills.test.mjs): a complete frontmatter; every capability it names in the catalog and every setting declared; every `WORKSPACE_` variable a setting's or one an optional service under `services/` documents; a capability or setting named without its mark; a runbook's sections, none of them empty, its steps naming at least one capability or setting, and its three rules under its Rules; and that every setting and every administrative capability is named by some runbook for administrators, unless it is exempted in `EXEMPTIONS` in scripts/skills.mjs with its reason. A skill for everyone and a variable named in prose cover nothing. A module that adds a setting or an administrative capability therefore names it in a runbook, its own or that of the part it serves, in the same change.

## Outside programs: subscriptions and callbacks

A program outside the workspace follows what happens in it by subscribing an address ([decision 0038](../decisions/0038-outside-subscriptions.md)). A module does nothing for it: every event it declares can be subscribed to, and every capability it runs as a task can be called with a callback.

**Subscribing.** An app signed in for a person (K1), or an organization's administrator, calls `workspace.subscription.create` with an https address, the kinds of event (`files.file.created`, `files.*` or `*`) and, to narrow it, a resource: `{ "type": "drive.file", "id": <folder> }` takes what is about the folder and what names it, such as the files made in it. The answer carries the secret, `whsec_…`, this once; `workspace.subscription.rotate` gives a new one and signs with both for a day.

```sh
pnpm cli call workspace.subscription.create '{"address":"https://hooks.example.com/workspace","types":["files.file.created"],"resource":{"type":"drive.file","id":"<folder>"}}'
```

**Receiving.** Each event comes as `POST <address>` with the event in the CloudEvents envelope as its body (`Content-Type: application/cloudevents+json`) and three headers by the Standard Webhooks specification: `webhook-id` (the event's id, the same on every attempt: deduplicate by it), `webhook-timestamp` (seconds) and `webhook-signature` (`v1,` and the base64 HMAC-SHA256 of `<id>.<timestamp>.<body>` with the secret's bytes after `whsec_`; after a rotation two, separated by a space). Check the signature over the body exactly as it came and refuse a timestamp more than five minutes away; the Standard Webhooks libraries do both, and [tests/support/receiver.ts](../../tests/support/receiver.ts) shows it in a few lines. Answer 2xx within 15 seconds. An event refers to what changed; read it through the API within the app's grant.

**What is sent.** Before each attempt the server asks for the subscription's owner as they are now and whether they may read what the event is about: a grant taken back, a person who left, or a folder no longer theirs, and nothing more is sent about it. An address that does not answer 2xx is tried again after 5 seconds, 5 minutes, half an hour, 2, 5, 10 and 10 hours, or when its `Retry-After` says; after the last, or at a 410 Gone, the subscription pauses, and `workspace.subscription.paused` tells whoever subscribed to it. `workspace.delivery.list` is its log, `workspace.subscription.test` sends a test event (`workspace.subscription.tested`), and `workspace.subscription.update` with `state: "active"` resumes it.

**Reading what was missed.** `workspace.event.list` with `subscription` and `after`, the id of the last event the program has, answers what came since, oldest first, each once, with `cursor` to read on from while `more` is true; for 7 days, or what the organization's administrators set up to 15 (`workspace.events.retentionDays`).

**Stored events.** Admin → Server → Work activity retention sets `workspace.events.storageDays` for the organization. The deployment default is 90 days and can be set with `WORKSPACE_EVENTS_STORAGE_DAYS`. Accepted values are 30, 90, 180 and 365. The hourly worker removes dispatched events past that period. Workbench uses the same window for personal history. Shortening the window can permanently remove older events. Increasing it cannot restore them. This setting leaves subscription replay, audit and the original records unchanged.

**Callbacks.** A capability that runs as a task takes `callback`, an https address: the answer is the task with `callback.subscription` and `callback.secret`, and when the task ends one signed delivery of `workspace.task.completed`, `failed` or `cancelled` goes there.

**Where deliveries go.** Only to https addresses on the public internet, checked again as each attempt connects: a subscriber must not be able to make the server reach what only it can reach. `WORKSPACE_WEBHOOKS_PRIVATE_ADDRESSES=true` lets a deployment deliver to its private networks; with `WORKSPACE_TESTING`, plain HTTP to this machine is allowed, for the tests' receiver.

## What the platform does not offer an app yet

An app that needs one of these has to wait for it or bring it, and should say so in its work package.

| Ability | State |
| --- | --- |
| A live channel | The events a module declares reach the page as they are committed (K2): a component calls `useLiveEvents(types, handler, onReset)` from `@universpace/ows-client-core/live` and is sent those the person may read, and reads again in `onReset`. A module that needs a channel of its own accepts WebSocket upgrades through `http` with `acceptWebSocket` from `@universpace/ows-core/websocket`. There is no presence and no typing indicator |
| Notifications and unread counts | A module tells people through the notifications module (K3): [Telling people](#a-server-module), below "Events". The bell in every header counts what is unread; a control of an app's own goes there by `header` in its manifest. The tab title shows no count |
| Media processing | The server does no transcoding or compositing. A browser can preview; exporting a finished video needs a worker |
| Browser storage of an app's own | One database with three stores (files, content, covers) in [storage/local.ts](../../platform/client-core/src/storage/local.ts). Stores per app are opened when an app needs them |
| A language pack per app | Each app has its catalogs, loaded with the language. Packs an administrator publishes and overrides per organization come with G3.2 |
| Sharing, members, roles | Not there; see [accounts.md](accounts.md#what-is-not-there) |
