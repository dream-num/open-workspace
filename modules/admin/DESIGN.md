# Admin: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`server/` (the capabilities), `client/` (the console). What both use, the definition of a setting and what the service answers about one, is in `platform/core/src/configuration.ts`; a `contracts/` package comes with the first model only Admin has.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface AdminContribution {
  module: string;
  groups: { id: string; title: string; keys: string[] }[];          // settings, as forms generated from their schemas
  actions?: { capability: string; title: string }[];                // "test this connection"
  pages?: { id: string; title: string; load: () => Promise<Component> }[];
}
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- Uses `config_values`, `secrets` and `audit` of the server core
- The brand's images are bytes in the area `brand` of the workspace's storage (`BLOB_STORAGE`), each under a key made of a hash of its organization's id and the SHA-256 of its bytes. All image slots share the same storage. The next image change removes unreferenced images older than a minute.

## How it works

- A setting is shown with its description, default, value, value in effect, source, lock and reason, and saved with the version it was read at.
- A secret is shown as set or not set, never as its value.
- None of these capabilities is offered to MCP unless an administrator opens it.

### Brand (U4)

- The brand is configuration and nothing else: settings under `workspace.brand.*` declared in `platform/server-core/src/config/brand.ts`, each validated when it is saved, whichever capability saves it. `server/brand.ts` adds no store.
- `admin.brand.get` answers the brand in effect to everyone in the organization, with the primary ramp worked out, so that a page applies it without any arithmetic of its own. `admin.brand.settings.get`, `.update` and `.image.set` are administration. `.update` changes several parts in one transaction from the versions they were read at; one part read at an old version, or one value refused, keeps all of them from being saved.
- **A color is refused, not adjusted.** One that text cannot be read in, or on, is refused with the contrast measured and the nearest shade of the same hue that passes; `admin.brand.color.check` measures one without keeping anything, which is what the page shows while a color is typed.
- The organization chooses a built-in sound pack for voice input and calls. Administrators can preview each pack before saving. The browser synthesizes the sounds locally. Each person can mute voice and meeting sounds separately on their device.
- PNG, JPEG, GIF and WebP uploads must fit the configured byte and pixel limits. A static SVG must fit the byte limit. A short-lived worker uses resvg to scale vector shapes to the pixel limits, preserving the aspect ratio. Only the rendered PNG is stored and served. Scripts, linked resources, embedded documents and animation are refused.
- The client resolves each location from its own overrides, then the shared logos (`sharedLogo` and `sharedLogoDark`), then the built-in appearance. A single shared image works for both themes. A regular override also works for both themes unless the location has a dark variant. The tab icon follows the current theme unless it has its own override. These fallbacks are computed at display time, so changing a shared logo leaves all override settings and versions intact.
- Before a person signs in, the server cannot select their organization. `GET /workspace-api/brand/sign-in` reads only the default organization's product name, shared logos, favicon and two sign-in overrides. The public image route verifies that the requested hash still belongs to that slot. Neither route accepts an organization selector. Existing header images, names, links and settings remain private. After sign-in the selected organization's settings take over.
- An image is served at `/workspace-api/brand/images/<sha-256>.<kind>` to people signed in to its organization, and to nobody else by that address or by its name: with the content type its bytes have, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, `Cross-Origin-Resource-Policy: same-origin`, and cached for good, since a new picture has a new address. A setting never holds an address, so a logo never comes from another origin.
- A listener on the configuration service (`workspace.brand`) refuses a reference to an image the organization does not have and publishes `admin.brand.changed` in the transaction of the change, so `admin.setting.change` on a brand setting behaves as `admin.brand.update` does.
- The page (`client/brand.tsx`) wears its draft: the frame's `applyBrand` is given what is typed, so the preview is the interface itself, and the brand the organization has is put back when the page is left. Admin's manifest is where the frame reads the brand from (`AppManifest.brand`).
- **The company home** (S4) keeps a name, logo, colors and navigation of its own in `modules/sites`, for one page. The organization's brand is for every page: the company home's bar shows the organization's logo where the home has none of its own (`ProductBar`), and its header colors stay the home's where it set them.

## The audit's shared ids (AP4)

A person's activity in My agents (`modules/identity`) and the organization's audit are the same records, so each record here shows the three ids the person's page shows (AGP-044): its task, its operation and, for an app's call, its grant. `admin.audit.list` and `admin.audit.export` filter by `task`, `operation`, `grant` and `agent`; the page has a field for each of the first three and sets it when an id in a row is pressed. "It was sent twice" is then read off: two tasks, one operation with two records (a retry), or one record.

## Why can or cannot (EN3)

`admin.access.explain` (`server/access.ts`, ENT-045) asks the authorization service, as the person would be asked, for open, change, download and share, and adds what other modules register with `ACCESS_REASONS`. The authorization module registers the protection above a file, with its setting, and the person's browsers approved for it, waiting, or none (`modules/authorization/server/protection.ts`). A reason of the kinds `protection` and `browser` that refuses holds back open, change and download, never share: protection only adds where content may be opened from to what sharing allows (AUTH-12, decision 0044). Backup and restore shows what a restore invalidated, browsers' approvals for protected files and credentials bound to their keys among it (decision 0045).

## The set-up and what is left of it (FR1)

SET-002 to SET-004 and SET-053 of [the first run](../../docs/requirements-first-run.md). Admin provides `SETUP` (platform/server-core, "Set-up steps") and keeps each organization's state of each step.

- **The steps** are those the loaded modules declare (`ModuleManifest.setup`), in their order, less those whose `useKinds` no loaded module declares a use of: no speech model without a module that listens (SET-002).
- **Kept** in `setup_steps` (migration 280): the organization, the step, its state (`done`, `later`, `dismissed`), who changed it and when. No row is `todo`. A derived fact a module registers says `done` over what is stored, except `dismissed`.
- **Capabilities**, administrative like the rest of Admin (served over HTTP and the command line, over MCP where the organization opened administration, not a step of flows), for the organization's owners and administrators and the deployment's:
  - `admin.setup.get`: every step with its module, title, description, order, the capabilities that do it, whether it is required, its state, who changed it and when, the steps it waits for (`waitingFor`), and for one left for later what is absent meanwhile (`meanwhile`); and `left`, the steps neither done nor dismissed.
  - `admin.setup.step.defer`: "Later". Refused for a required step.
  - `admin.setup.step.dismiss`: the step leaves the list; undone by `admin.setup.step.reopen`, which puts it back as it was before.
- **Event** `admin.setup.step.changed` with the step and its state, published with each change of a stored state, so that a flow, the page's live channel and FR3's living sheet follow the list.
- **Before anyone is signed in** the server answers `GET /workspace-api/setup` (`setupRoutes.state`), for the pages the terminal's link opens: whether the first administrator exists and, until then, the steps without their states. Once there is one it answers only that.
- **The list at the top of Admin** (`client/setup-list.tsx`, on Home). One line per step neither done nor dismissed, as Google Admin's set-up lists show what is left: the title, the state (To do, Later, Waiting for …), what is absent meanwhile, "Continue" to `#/setup?step=<id>` and "Dismiss". It is gone once every step is done or dismissed.

## Organization data export (BP18)

ADP-050 of [Business Plus parity](../../docs/requirements-business-plus.md#account-and-data-protection-policies). Admin orchestrates organization-wide Takeout exports without importing any other module (`server/data-export.ts`, `data_exports` of migration 346):

- **Port (`DATA_EXPORTERS`)**: defined in `platform/server-core/src/data-export.ts` and bound by the server before modules start. Each module (`drive`, `chat`, `organization`, `calendar`, `contacts`, `admin`) registers its own exporter during startup, writing entries under `<app>/...` through `DataExportWriter`.
- **No secrets**: exporters only serialize explicit non-secret allowlists, and `assertNoSensitiveFields` refuses known secret/credential field names (`passwordHash`, `totpSecret`, `secretHash`, `sessionToken`, `privateKey`, `linkHash`, `manageHash`, etc.) as defense in depth.
- **Worker execution (decision 0016)**: `admin.export.create` persists a `queued` row and enqueues `admin.data_export.run` on the `exports` queue. The worker gathers entries, builds `manifest.json` with per-file SHA-256 checksums, packs a portable ZIP archive using Node's built-in `node:zlib`, writes it to `BLOB_STORAGE` area `exports`, transitions the job to `ready` with `expiresAt` (`admin.dataExportRetentionDays`, default 30 days), audits completion (`admin.export.complete`) and publishes `admin.export.completed`.
- **Download and expiry**: `GET /workspace-api/admin/exports/:id/archive` checks administrator standing, workspace scoping, route admission (`allow("read", { capability: "admin.export.get", ... })`) and expiry, audits the download (`admin.export.download`), publishes `admin.export.downloaded`, and streams the ZIP with `Cache-Control: private, no-store` and `Content-Security-Policy: default-src 'none'; sandbox`. Expired exports transition to `expired`, delete their blob, and refuse download with `410`.

## Interface

The Admin page contribution point is `AdminPage` in `platform/client-core/src/admin.ts`. Modules register their pages there. The shell in `modules/admin/client/Admin.tsx` selects the registered page and passes its route suffix to both the page and its optional `fullPage` function. For a full-page task the function supplies the title message id and the return route within the contribution. The shell renders its back link and title above the task, including on a direct visit. Connections uses this for Change audience and preserves whether the administrator came from the catalog or connector details.

The sections are `adminSections` there: Google's console's, and Connections after Apps (the owner, 2026-11-28), where identity's Chat platforms (`identity.platforms`) and automation's Outside services and agents (`automation.connectors`) sit, since what the workspace connects to outside it has no section in Google's. A section holds what modules contribute to it and needs no page of its own.

The organization and delegated consoles share the product bar and navigation layout. At the mobile form factor, the header opens the shared modal phone drawer. The drawer and desktop column share the same section disclosures. The organization console groups long sections and searches page names after filtering contributions by access, suite and model availability. The [navigation measures](../../docs/ui/admin.md#navigation-and-search-2026-12-12) cover both widths.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- An export of more than 10,000 records: Google sends a large export to Sheets in the background. Here the export answers in the call; a task that writes the file to Drive would lift the limit (EN1)
- Which roles see which pages, once organizations have administrators of their own (W4, W5)
- Whether a deployment may give its organizations a logo. A reference is to an image kept for one organization, so `WORKSPACE_BRAND_LOGO` names nothing; a deployment sets the name, color, font, shape and links for all of its organizations, and each uploads its own marks
- The limits of a brand image take the published numbers there are: 320 by 132 pixels, the size Google Workspace shows a custom logo at, and 10 KB, what Microsoft 365 takes for an organization's logo, since Google publishes no size. A deployment raises them (`WORKSPACE_BRAND_IMAGE_KILOBYTES`, `_WIDTH`, `_HEIGHT`); whether the defaults should be larger for screens of high density is the owner's to say
- `pnpm storage:move` copies the areas `blobs` and `files` (`connectors/storage/move.ts`); the brand's images in the area `brand` are not moved with them yet, and are sent again after a move
- Pages and actions a module contributes beyond its settings, such as "test this connection" (ADM-02); the contribution point is made with the first module that needs one
