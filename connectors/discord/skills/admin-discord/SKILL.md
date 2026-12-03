---
name: admin-discord
description: Setting up Discord for an organization - the application and its bot in Discord's Developer Portal, the Application ID entered once as the installation's id, the bot token, adding the bot to the company's server, the connection the workspace's workers keep open to Discord's Gateway and its state, people linking their account, and turning it off or removing it. For an administrator's agent; read it before touching a Discord installation.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Discord for an organization

Open Workspace {{version}}. Use this when an administrator wants people to mention the workspace's bot in the company's Discord server, or write to it directly, and be answered there as their own Workspace Agent working with their own access. One application of Discord's Developer Portal is one installation of one organization, and its Application ID is the installation's id. Discord does not deliver to an address of the workspace: it delivers over its Gateway, a connection the workspace's workers open and keep open, one worker holding it at a time, so the workspace needs no public address for Discord. Nothing in Discord grants access here: a Discord account counts only once its person linked it to their workspace account.

## Use a company channel in a personal Flow

In Admin’s Chat platforms page, open **Add conversation from an app** and paste the Discord link to a text or announcement channel in one of this installation’s server IDs. The app checks the actual channel through Discord. A program uses `capability:identity.platform.target.create` with the Discord installation, an app connection and the same link. In Flows, **I mention the app in a connected conversation** lists that channel for a linked member who can currently view it. Discord supplies the effective channel permission. A delayed check retries and a withdrawn permission stops delivery. This starter uses the existing Gateway intents.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:identity.platform.list` lists the chat platforms this server has. Without `discord` in it the Discord connector is not installed: stop, and tell the administrator that the deployment's features decide that. Discord's entry names its three credentials, `applicationId` (no secret), `botToken` (a secret) and `guildIds` (no secret), `installationFrom` `applicationId`, and `keptConnection` true: it receives over a connection the workers keep.
- `capability:identity.platform.installation.list` lists the organization's installations: for each its `platform`, `state` (`pending`, `active`, `off`), `credentials` (each with whether it is `set`; the Application ID with its `value`), `botUserId`, `verifiedAt` (the first time the connection opened), `reason` and `revokedAt`, its `manifest`, and `connection`: `connected` with `since`, `reconnecting` with its `reason` and `since`, or `off`. A Discord installation has no `requestUrl`. An installation for the same application is continued, never made twice.
- The connection needs at least one process running the worker (`WORKSPACE_WORKER` `embedded`, the default, or `--roles worker`). `connection.reason` `unheld` means no worker holds it: none runs, or the one that held it stopped and another takes it over within half a minute.

## Steps

1. Ask for the app's name, if they want one other than the default. Do not ask for an installation id: on Discord it is the Application ID.
2. Create the installation: `capability:identity.platform.installation.create` with `platform` `discord` and `appName`, and no `installation` and no `botUserId` (both are refused here). The answer holds the `manifest`, what to set in the Developer Portal: the `portal`, the bot kept private (`publicBot` false), the Gateway intents for its current ordinary-message consent, the `install` scopes and permissions with the address that adds the bot to a server, and the portal's name for each credential. The installation is `pending`.
3. The administrator creates the application and its bot in the portal (Outside the workspace, steps 1 to 3) and reads its **Application ID**, and the id of each of the company's servers the bot should answer in (Outside, step 5). Neither is a secret: they may tell them to you, or type them into Admin › Connections › Chat platforms › the installation › Credentials › **Application ID** and **Server IDs** themselves. If they tell them to you, enter them with `capability:identity.platform.installation.update`, its `id` and `credentials` `{ "applicationId": "<the Application ID>", "guildIds": "<server id>, <server id>" }`, and nothing else in `credentials`. The installation answers in no other server, and hears a direct message only from a member of one of these or someone who linked their account.
4. The administrator resets and copies the bot's **Token** in the portal and pastes it into Admin › the installation › Credentials › **Bot token**, then chooses **Save credentials**. The workspace asks Discord who the bot is: `botUserId` appears and `state` becomes `active`.
5. The administrator adds the bot to the company's server with the install address (Outside, step 4).
6. Read `capability:identity.platform.installation.list` until `connection.state` is `connected`; `verifiedAt` is then set. Admin shows the same under the installation's status.
7. Tell the administrator how people start: mention the bot in a channel it can see, or write to it directly; each person follows the link of the bot's direct message to them, which works once for `setting:identity.platform.linkLifetimeMinutes` minutes (10 unless changed): they sign in to the workspace, review the two accounts and confirm. From then on their mentions are answered as a reply to the message that asked, in its channel or thread.

Never pass `botToken` to `capability:identity.platform.installation.update`: it is the administrator's, in Admin. Use it yourself only for the Application ID and for `state`.

**A weekly report in a channel**, where the organization wants one: `capability:identity.platform.schedule.add` with the installation's id, the `conversation` (the channel's id), `kind` `weekly_report`, the organization's service account that writes it, the `sourceId` of the Drive folder or shared drive whose weekly changes it reports, and a `schedule` with its `start` and `recurrence` `FREQ=WEEKLY`. `capability:identity.platform.schedule.list` lists an installation's schedules; `capability:identity.platform.schedule.remove` stops one.

## Outside the workspace

In Discord's Developer Portal, `https://discord.com/developers/applications` (the manifest's `portal`), signed in as someone who may manage the company's applications. The pages are named as Discord's documentation names them.

1. **New Application**, with the name the manifest gives. On **General Information**, read the **Application ID** and give it as step 3 above says. No public key is needed: the workspace takes nothing over Discord's interactions endpoint.
2. On **Bot**: turn **Public Bot** off, so that only the application's owner adds it to a server. Leave the three **Privileged Gateway Intents** (Presence, Server Members, Message Content) off: mentions of the bot and direct messages carry their text without them.
3. Still on **Bot**: **Reset Token**, copy it, and paste it into Admin as step 4 says. Discord shows it once; a token reset later must be pasted again.
4. Open the manifest's `install.url` with `{applicationId}` replaced by the Application ID (or build it on **OAuth2** with the scope `bot` and the permissions View Channels, Send Messages, Send Messages in Threads and Read Message History), choose the company's server, and authorize. The bot answers only in channels where it has these permissions.
5. In Discord's **User Settings › Advanced**, turn on **Developer Mode**; then right-click the company's server and **Copy Server ID**. Give it as step 3 says.

## Verify

- `capability:identity.platform.installation.list`: `state` `active`, the three credentials `set`, no `public_bot` in `connection.notes` (if it is there, Public Bot is on: anyone with the bot's address can add it to a server; it still answers only in its Server IDs, but turn it off), a `botUserId`, `connection.state` `connected`, and a `verifiedAt`.
- A real mention is the only full test: ask the administrator to mention the bot in a channel and link their account. `capability:identity.platform.link.admin.list` then lists their Discord user among the linked speakers, with when the link was last used.
- You cannot see Discord's side. Say that the application, its bot settings, the server and the channel permissions are the administrator's word. No real Discord server has answered this connector yet (`connectors/discord/DESIGN.md` lists what is open): say so if something behaves otherwise than written here.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `invalid_input` on create: the platform takes the installation id from the credential applicationId | An `installation` was given. Leave it out; the Application ID is entered with the credentials |
| `conflict` when the Application ID is entered | Another installation, in this or another organization, already has it. Read the list; continue the one there |
| Saving the bot token is refused: the platform could not identify a bot | The token is not a bot token, or was reset since it was copied. Reset and paste it again |
| `state` `off`, `reason` `revoked`, a `revokedAt`, and the bot token no longer set | Discord refused the token, for a request or for the Gateway: it was reset or the application deleted. Paste a new token, then turn the installation on |
| `connection` `reconnecting`, `reason` `unheld` | No worker holds the connection. A worker process must run; one that stopped is replaced within half a minute |
| `reason` `intents` | Discord refused what the connection asks to receive. Read the bot's settings on **Bot**; default mentions and direct messages require no privileged intent. If ordinary private messages are enabled, activate or obtain provider approval for Message Content, or clear that option in Admin. The worker retries automatically |
| `reason` `another_application` | The bot token belongs to another application than the Application ID. Paste the token of this application's bot |
| `reason` `unreachable`, `dropped`, `rate_limited` or `session_limit` | Discord could not be reached, closed the connection, or asked to wait; the workers open it again by themselves, resuming where it stopped. Read again in a minute |
| A mention gets no answer in a server | The server is not among the installation's **Server IDs**: its mentions are kept as `outside_installation`. Add its id |
| A direct message gets no answer and no link | Its author is in none of the installation's servers and has not linked an account, or Discord could not say: they mention the bot in a channel of the company's server first |
| A mention gets no answer | The bot cannot see that channel or may not send there; the message mentions someone else and not the bot; or the person has not linked their account and missed the bot's direct message, which reaches only people who share a server with it and accept direct messages: they mention it again for a fresh link |
| `forbidden` | The caller is not an owner or administrator of the organization |

Files in an answer are not sent yet (`files` is false in `capability:identity.platform.list`). Received messages and the text of their mentions are kept `setting:identity.platform.deliveryRetentionDays` days (7 unless changed).

## Undo

- Pause: `capability:identity.platform.installation.update` with `state` `off`. The workers close its connection; credentials and links stay. `state` `on` opens it again.
- Remove: `capability:identity.platform.installation.remove` deletes the installation, its credentials, its saved deliveries and its connection's state for good. Ask first. The application itself is deleted in the Developer Portal by the administrator, and the bot is removed from the server there or in the server's settings.
- One person's link: they remove it themselves with `capability:identity.platform.link.remove`; `capability:identity.platform.link.list` shows them their own.
- A weekly report: `capability:identity.platform.schedule.remove` stops its future occurrences; reports already posted stay. Ask first.
