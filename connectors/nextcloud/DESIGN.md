# Nextcloud: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`@open-workspace/connector-nextcloud`, a server module with the id `nextcloud`, registered by its `package.json`:

| File | Holds |
| --- | --- |
| `index.ts` | The module: the organization's setting, the account capabilities and events, and the registration of the provider with Drive |
| `drive.ts` | The `DriveProvider`: who the caller is at Nextcloud, `list`, `stat`, `open`, and the verification of a sign-in |
| `accounts.ts` | A member's binding to their Nextcloud account, sealed |
| `permissions.ts` | Nextcloud's permission letters, share bits and share attributes as `SourceActions`. The only place that knows them (NC-04) |
| `dav.ts`, `xml.ts` | The PROPFIND asked and its answer read; a path as names |
| `transport.ts` | The requests, under the address rules and limits |

`host.ts`, an `EditorHost` for "open with" inside Nextcloud, is P1.

## Contracts

The provider contract is [Drive's](../../modules/drive/contracts/index.ts): `DriveProvider` with `supports`, `identity`, `list`, `stat` and `open`, each handed the verified `ExecutionContext` and no user. The connector passes the tests every provider runs (`modules/drive/contracts/testing.ts`, CON-04) and states what it supports (CON-01): `read` only.

What it offers of its own:

| Capability | Channels | Does |
| --- | --- | --- |
| `nextcloud.account.get` | HTTP, MCP, command line, flows | Whether the organization has an address and the caller's account is connected |
| `nextcloud.account.connect` | HTTP, command line | Verifies a login name and app password with the organization's Nextcloud and keeps them sealed for the caller |
| `nextcloud.account.disconnect` | HTTP, command line | Forgets them |

Connecting is left out of MCP and flows: an app password is a person's own sign-in. Events: `nextcloud.account.connected` and `nextcloud.account.disconnected`, which name the member and nothing of Nextcloud. Setting: `nextcloud.address`, the organization's, set in Admin.

## Data

- The organization's address is a setting (`nextcloud.address`), kept by the configuration service.
- A member's binding is one sealed secret in the workspace's secret store (`secrets`, AES-256-GCM): the address it was verified at, the account Nextcloud named, the login name and the app password. Its reference is a digest of the organization and the member, in the shape of the store's own references, so this step adds no table. Disconnecting empties it.

The `connections` table sketched earlier (workspace, kind, address, credential reference) is not built: one address per organization and one binding per member needed none. It returns with the first need to list who is connected, or to hold several Nextclouds in one organization (see Open).

## What it asks of Nextcloud

Written from Nextcloud's published API documentation. None of it was checked against a real server in this step.

| Request | For | Fields relied on |
| --- | --- | --- |
| `GET /ocs/v2.php/cloud/user?format=json`, with `OCS-APIRequest: true` | Whose sign-in an app password is | `ocs.data.id`, `ocs.data.displayname` (or `display-name`) |
| `PROPFIND /remote.php/dav/files/<account>/<path>`, `Depth: 0` or `1` | A node, or a folder's children | `d:resourcetype`, `d:getetag`, `d:getcontenttype`, `d:getcontentlength`, `d:getlastmodified`, `oc:fileid`, `oc:permissions`, `oc:size`, `oc:owner-id`, `oc:owner-display-name`, `nc:share-attributes`, `ocs:share-permissions`; only properties in a `propstat` answered 200 |
| `GET /remote.php/dav/files/<account>/<path>` | A file's bytes | Status 200, `Content-Length`, `Content-Type` |
| `GET /ocs/v2.php/apps/files_sharing/api/v1/shares?format=json&shared_with_me=true&path=/<path>` | The shares through which a node reaches the person | `ocs.data[]`: `file_source`, `uid_owner`, `displayname_owner`, `permissions`, `attributes`. 404 is read as "no share listed under this path" |

Every request signs in with HTTP Basic, the member's login name and app password.

## How it works

**Who is asking.** `session(as)` in `drive.ts` is the only way to a request. It takes the call's verified context and reads the binding kept for `as.actor.id` in `as.workspace`. The account in every address is the one Nextcloud itself named when the sign-in was verified (`ocs.data.id`), not what was typed. There is no parameter, header or field anywhere, in the connector or in Drive's `drive.source.*`, that names a Nextcloud user: every capability's input is closed, so `userId` is refused as an unknown field before anything runs, and where a route ignores unknown fields they have nothing to change. The workspace acting for nobody (`system`) has nobody's account. A member's name being the same as a Nextcloud account means nothing (CON-03).

**Where a sign-in goes.** A binding records the address it was verified at and is used only while the organization's setting is that address. An administrator who changes the address gets no one's app password: every member connects again. A redirect is never followed, so a server cannot send a sign-in elsewhere.

**Where requests go.** `transport.ts` applies the rules of every request to an address someone chose (`guardedLookup`, `refusedAddress`, `addressForm`, `checkAddress` in `platform/server-core/src/subscriptions/webhooks.ts`; decision 0038, item 7): https only, plain HTTP to this machine only while the server runs for the tests; no loopback, link-local, multicast or reserved address; a private network only where the deployment sets `WORKSPACE_WEBHOOKS_PRIVATE_ADDRESSES`; the host resolved again for each request and the connection made to the address that was checked. A Nextcloud on the company's own network therefore needs that deployment setting.

**How much is read.** A description (a PROPFIND or OCS answer) is read up to 4 MB and refused whole beyond that, since half a list of permissions is not a list. A file's bytes are read up to the largest file the organization takes (`files.maxUploadMegabytes`, Drive's setting): refused before the transfer when Nextcloud announces more, and ended with the reason when more arrives than was announced. Every request ends within 30 seconds of silence. The XML reader refuses a document type, so an answer cannot define entities.

**Permissions** (`permissions.ts`, NC-04). `oc:permissions` gives letters, each one ability; a shared node (`S`) is also held to `ocs:share-permissions` and `nc:share-attributes`, and to every share the OCS API lists for it. The sources only narrow each other. A letter, bit or attribute that is missing or unreadable grants nothing: a shared node without readable limits is not readable at all. Reading here means fetching the bytes into the workspace, so a share whose download is taken away is not readable here, as Nextcloud itself shows such a file only in its own viewer. Sharing at Nextcloud (`R`, bit 16) is reported and never lets the workspace give anyone access.

**The source decides, each time.** `open` asks Nextcloud for the node's properties and shares, then for its bytes, at each opening. A mounted file is found by its path and must still have the file id it was mounted with: another file at that path is refused, not followed. When the share API cannot be asked, or an answer cannot be read, the file does not open; nothing is cached.

**What it does not do.** No request other than GET and PROPFIND is ever made. Drive switches off what the connector does not support (CON-01).

## Interface

The entry inside Nextcloud follows Nextcloud's own file actions; inside the workspace a mounted source looks like a Drive. In this step there is no interface of the connector's own: a mounted file is an entry among the person's files in Drive, whose menus follow its capabilities and whose editor says "View only", and the organization's address is a setting Admin draws from its definition. Connecting an account and mounting a file are capabilities; a page for them comes with P1.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- **It has not met a real Nextcloud.** The stand-in is written from the documentation, as is the connector, so the two agree by construction. The first run against a server has to check at least: that `oc:permissions` carries `G` for a readable node on the versions to support (a node without it is not readable here); that `nc:share-attributes` and `ocs:share-permissions` are answered for a shared node and for a node inside a shared folder (without them a shared file does not open here); the name of the attribute's field (`value` or `enabled`, both read); what the share API answers for a path that has no share of its own (404 is read as none); and that a download-disabled share answers its GET with 403.
- The Nextcloud versions to support; the route for the entry inside Nextcloud. That entry is a Nextcloud app, and Nextcloud's apps are AGPL like Nextcloud: the proposal is an app in a repository of its own under AGPLv3 that reaches the workspace only over HTTP, so that nothing of the workspace depends on it ([decision 0019](../../docs/decisions/0019-licenses.md#open))
- A file moved or renamed in Nextcloud stops opening and is mounted again. Following it by its file id needs WebDAV SEARCH, which this step does not use.
- Between the properties and the bytes of one opening, the file at the path could be replaced. The window is one request long; closing it needs a conditional GET on the ETag, which belongs with P1's conditional write.
- How a person signs in. An app password typed once is the simplest binding that is explicit (CON-03). Nextcloud's Login Flow v2 or OAuth 2 would spare the typing and let Nextcloud name the app; which one is a choice for P1.
- Wrong sign-ins a member tries through `nextcloud.account.connect` reach Nextcloud from the workspace server's address, so Nextcloud's own brute-force protection counts them against everyone who connects from here. Pacing the attempts of one member belongs in this connector and is not built.
- A `connections` table: needed to list who is connected in Admin, to revoke a leaver's binding at once rather than leave it sealed and unused, and for more than one Nextcloud in an organization.
- Whether a private Nextcloud should have a setting of its own instead of sharing `WORKSPACE_WEBHOOKS_PRIVATE_ADDRESSES` with webhooks and flows.
- The setting's Chinese label belongs in Admin's catalog (`modules/admin/client/messages.zh-CN.ts`), which this package does not change.
