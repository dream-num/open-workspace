---
name: admin-sites
description: Setting up Sites for an organization - the separate origin Sites are served from, a draft's limits, whether programs may publish, and the company home (designating the Site, its header, navigation, audience and publishers, and whether people land on it). For an administrator's agent; read it before changing a sites setting or the company home.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Sites and the company home

Open Workspace {{version}}. Use this when Sites keep drafts but nothing is previewed or published, when an administrator wants to limit drafts or let programs publish, or when the organization wants a company home: one Site everyone in an audience starts on, with a header, a logo and a navigation of the workspace's own around it. A Site's pages are served from an origin apart from the workspace's, in a restricted frame; without that origin Sites keep drafts only. Everything here is on Admin › Apps › Sites.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:admin.setting.list` with scope `deployment` for `setting:sites.origin`: only the deployment's administrators may read that scope, and an organization's administrator is refused with `forbidden` and does not see the origin with scope `organization` either; for them, whether a draft's preview opens (`capability:sites.preview.create`) is how to tell it is set. With scope `organization`, any of the organization's administrators reads `setting:sites.draftMegabytes`, `setting:sites.draftFiles`, `setting:sites.programsPublish`, `setting:sites.home.landing` and `setting:sites.home.logoKilobytes`, each with its value and version.
- `capability:sites.home.settings.get`: the company home as it is set, the Site and the shared drive that holds it, its name, logo, colors and navigation, its audience and publishers, whether people land on it, its latest release, and the version a change names.

## Steps

1. **The origin**, `setting:sites.origin`, the variable `WORKSPACE_SITES_ORIGIN`: an address apart from the workspace's own, such as `https://sites.example.com`, pointed at this same server, set on the server by its administrator and read at the next start. It must differ from the workspace's own address: the separate origin is what keeps a Site's pages, which an agent may have written, away from the workspace's own pages and sessions.
2. **Drafts and programs**: `setting:sites.draftMegabytes` (10 MB a draft; pictures, video and audio are kept in Drive), `setting:sites.draftFiles` (500 files), and `setting:sites.programsPublish` (off: an app acting for a person submits drafts and asks for previews, and people publish from the Sites page; on: it may publish and restore releases for a person who may).
3. **The company home.**
   - Designate it: `capability:sites.home.designate` with the Site's id (from `capability:drive.admin.file.search` or the Site's own list), optionally its `name` and the shared drive to keep it in. The organization becomes its owner and the Site moves into a shared drive; whoever made it keeps only what an administrator gives them. That moves data and takes a person's ownership: ask first, naming the Site and its maker. Designating another Site later keeps the name, logo, colors, navigation, audience, publishers and address.
   - Its header: `capability:sites.home.update` with what should change: `name`, `logo` (PNG, JPEG, WebP or GIF in base64, at most `setting:sites.home.logoKilobytes` kilobytes; `null` for none) and `theme` (`primary` and `surface` as `#rrggbb`), from the `expectedVersion` read. The Site's HTML does not change.
   - Its navigation: `capability:sites.home.navigation.set` with the whole list in order, each a label and where it leads (a page of the Site, a resource of the workspace such as a Drive file, or an outside address). It takes effect at once; an item that leads to a resource shows only to people who may open it.
   - Who sees it: `capability:sites.home.audience.set` with the whole list, `members` (every member, no guest), groups and people; a guest sees it only when named. Who publishes it: `capability:sites.home.publishers.set`, people and groups. Both replace the list: read it first and change from it.
   - Whether people start on it after signing in: `setting:sites.home.landing`.

## Outside the workspace

At the DNS host of the Sites domain, a record pointing the origin at the server, and a TLS certificate for it on the proxy in front of the server. The administrator of the server does both; you have only their word.

## Verify

- `capability:admin.setting.list`: the origin and the limits in effect.
- `capability:sites.preview.create` for a draft the administrator edits answers an address on the origin; ask them to open it, since only they can see it.
- `capability:sites.home.settings.get`: the company home with its header, navigation, audience and publishers as agreed. Say that you did not see the page as a member of the audience sees it.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| Nothing is previewed or published | `setting:sites.origin` is not set, or the server was not restarted after it was |
| The preview does not open | The origin's DNS record or certificate is missing, or the person does not edit the draft or publish the Site |
| A logo is refused | It is larger than `setting:sites.home.logoKilobytes`, or not one of the four image types |
| A program's publish is refused | `setting:sites.programsPublish` is off: people publish from the Sites page |
| `conflict` | Someone changed the company home since it was read: read again |
| `forbidden` | The caller is not an owner or administrator of the organization; or, for scope `deployment` and `setting:sites.origin`, not an administrator of the deployment, whose setting it is |

## Undo

- A setting changed with no `value` takes the default again; `capability:admin.setting.history` has the value before.
- The header, the navigation, the audience and the publishers are set again with the same capabilities, from what `capability:sites.home.settings.get` answered before the change: keep that answer.
- A Site designated stays the organization's. Designating another moves the company home; the earlier Site stays in its shared drive, and access for its maker is given back by sharing, in Drive.

## Public anonymous Sites, custom domains, unpublish and analytics

- `setting:sites.publicPublishing` controls whether Site owners and managers may mark a published Site as publicly viewable without signing in (off by default; private spreadsheet bindings are never exposed to anonymous visitors).
- `capability:sites.project.update` configures `publicAccess`, `customDomain`, `searchIndexing`, `analyticsId` and `announcementBanner`.
- `capability:sites.release.unpublish` takes a published Site offline without deleting its draft or release history.
- `capability:sites.analytics.get` returns privacy-safe daily and per-page view counts.
