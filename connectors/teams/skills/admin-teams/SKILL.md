---
name: admin-teams
description: Setting up Microsoft Teams for an organization - the Azure Bot of the single-tenant type and its Microsoft Teams channel, the Microsoft App ID entered once as the installation's credential, the messaging endpoint shown after it, the client secret and the App Tenant ID, the Teams app package to upload, people linking their account, and turning it off or removing it. For an administrator's agent; read it before touching a Teams installation.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Microsoft Teams for an organization

Open Workspace {{version}}. Use this when an administrator wants people to mention the workspace's bot in a Teams channel or group chat, or write to it in a personal chat, and be answered in the conversation as their own Workspace Agent working with their own access. One Azure Bot, registered as a single-tenant app in the company's own Microsoft Entra tenant, is one installation of one organization, and its Microsoft App ID is the installation's id. Teams sends each message to the workspace with a token the Bot Framework signs; the workspace checks the token against the keys Microsoft publishes and answers as the bot. Nothing in Teams grants access here: a Teams account counts only once its person linked it to their workspace account.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:identity.platform.list` lists the chat platforms this server has. Without `teams` in it the Teams connector is not installed: stop, and tell the administrator that the deployment's features decide that. The entry names the credentials an installation needs, `appId`, `appSecret` and `tenantId`, and `installationFrom` `appId`: the Microsoft App ID is entered once, as a credential, and becomes the installation's id.
- `capability:identity.platform.installation.list` lists the organization's installations: for each its `platform`, `state` (`pending`, `active`, `off`), `credentials` (each by id with whether it is a secret and whether it is `set`; the App ID and the tenant, which are no secrets, with their `value`), `botUserId`, `verifiedAt` (the first message Teams delivered with a valid token), `reason` and `revokedAt`, its `requestUrl` once the App ID is entered, and its `manifest`. An installation for the same bot is continued, never made twice.
- A refusal `not_configured` that names `WORKSPACE_URL` means the workspace has no public HTTPS address: Teams cannot reach it. That is the deployment's variable `WORKSPACE_URL`; the administrator of the server sets it and restarts.
- Teams sends each message with a bearer token in its `Authorization` header, and that token is what proves the message came from Microsoft. Ask the administrator of the server to make sure the reverse proxy or load balancer in front of the workspace does not log the `Authorization` header of requests to `/workspace-api/chat-platforms/`: a logged token could be replayed with another message for as long as it lasts (about an hour). You cannot check this: say that it is their word.
- The company's tenant must be in Microsoft's public cloud or GCC. GCC High, DoD and Teams operated by 21Vianet use other sign-in and service addresses and are not served: say so and stop.

## Steps

1. Ask for the app's name, if they want one other than the default. Do not ask for an installation id: on Teams it comes from the Microsoft App ID.
2. Create the installation: `capability:identity.platform.installation.create` with `platform` `teams` and `appName`, and no `installation` and no `botUserId` (both are refused here). The answer holds the `manifest`: `azureBot` (the Azure portal, the resource Azure Bot, the type `SingleTenant`, the channel Microsoft Teams) and the portal's name for each credential. It has no `messagingEndpoint` and no `teamsApp` yet; the installation is `pending`.
3. The administrator creates the Azure Bot as a single-tenant app (Outside the workspace, steps 1 and 2) and reads its **Microsoft App ID** and **App Tenant ID** on its Configuration page. Neither is a secret: they may tell them to you, or type them into Admin › Connections › Chat platforms › the installation › Credentials themselves. If they tell them to you, enter them with `capability:identity.platform.installation.update`, its `id` and `credentials` `{ "appId": "<the Microsoft App ID>", "tenantId": "<the App Tenant ID>" }`, and nothing else in `credentials`.
4. Read `capability:identity.platform.installation.list`: the installation now has a `requestUrl`, `https://<the workspace's address>/workspace-api/chat-platforms/teams/<App ID>/events`, and its manifest has `azureBot.messagingEndpoint` with the same address and `teamsApp`. Give the address to the administrator exactly as answered; Admin shows the same as **Request address**.
5. The administrator makes a client secret for the bot's app and types it into Admin, **Client secret**, then chooses **Save credentials** (Outside, step 3). With the App ID, the tenant and the secret set, the workspace asks the tenant for the bot's token: `botUserId` appears (`28:` and the App ID) and `state` becomes `active`. A secret the tenant refuses is not kept.
6. The administrator sets the messaging endpoint and enables the Microsoft Teams channel (Outside, steps 4 and 5), then packages and uploads the Teams app (Outside, steps 6 and 7) from the manifest's `teamsApp`.
7. Tell the administrator how people start: add the app to a team or a group chat and mention the bot, or open it for themselves and write to it. Each person follows the link of the bot's message to them in their personal chat with the bot, which works once for `setting:identity.platform.linkLifetimeMinutes` minutes (10 unless changed): they sign in to the workspace, review the two accounts and confirm. Teams lets the bot write to someone alone only when the app is installed for that person; for someone who does not have it, the bot says so in the thread, without the link, and they add the app and mention it again. To spare people that step, the administrator installs the app for them in advance with a Teams app setup policy (Outside, step 8). From then on their mentions are answered as a reply to the message that asked, in its thread in a channel.
8. Tell the administrator what people will see: because Teams does not prove who wrote a message the way it proves where it came from, anything a person's agent would change, send or delete for a mention in Teams, or send to an outside service, waits for that person's own yes on the task page in the workspace, which shows what it would be done with, whatever their agent's rules allow. An answer made from the person's own data goes to them alone, in their personal chat with the bot and on the task page; the thread says only that it was answered privately, until the person chooses **Post to the conversation** there. A mention from someone Teams does not place in the conversation makes nothing.

Never pass `appSecret` to `capability:identity.platform.installation.update`: it is the administrator's, in Admin. Use the capability yourself only for the App ID, the tenant and `state`.

**A weekly report in a channel**, where the organization wants one: `capability:identity.platform.schedule.add` with the installation's id, the `conversation` (the channel's conversation id, `19:…@thread.tacv2`, or the conversation a mention there was kept under), `kind` `weekly_report`, the organization's service account that writes it (never a person: scheduled work runs as the organization), the `sourceId` of the Drive folder or shared drive whose weekly changes it reports, which that service account must be able to read, and a `schedule` with its `start` and `recurrence` `FREQ=WEEKLY` (the organization's zone unless `timeZone` names one). `capability:identity.platform.schedule.list` lists an installation's schedules; `capability:identity.platform.schedule.remove` stops one.

## Outside the workspace

In the Azure portal, `https://portal.azure.com` (the manifest's `azureBot.portal`), signed in as someone of the company's tenant who may create resources and app registrations, and in Teams. The pages are named as Microsoft's documentation names them; their exact titles may differ.

1. Create a resource **Azure Bot**. Under **Microsoft App ID**, choose the type **Single Tenant** and to create a new app (multi-tenant bots can no longer be created, and the workspace asks its own tenant for the bot's token).
2. On the bot's **Configuration** page, read the **Microsoft App ID** and the **App Tenant ID**, and give them as step 3 above says.
3. Next to **Microsoft App ID**, choose **Manage** to open the app's **Certificates & secrets**, make a new client secret, and paste its value into Admin › Connections › Chat platforms › the installation › Credentials › **Client secret**, then **Save credentials**. Microsoft shows the value once; note when it expires, since the bot stops answering then.
4. On the same **Configuration** page, set **Messaging endpoint** to the installation's **Request address**, and save.
5. On the bot's **Channels** page, add **Microsoft Teams** and accept its terms.
6. Make the app package: a zip file holding, at its root, `manifest.json` with exactly the manifest's `teamsApp` › `manifest.json`, and two icons named as it says: `color.png`, 192 by 192 pixels in full color, and `outline.png`, 32 by 32, white on a transparent background. The developer addresses in it are the workspace's address; the administrator may put the company's own pages there. Developer Portal for Teams can validate the package before it is uploaded.
7. Upload the package for the company: as a Teams administrator, in the Teams admin center among the organization's apps, or, where custom apps may be uploaded, in Teams under **Apps** › **Manage your apps** › **Upload an app**. Make it available to the people who will use it with the organization's app permission policies. When the app changes (its name, the endpoint), the workspace raises the manifest's `version`: upload the new package as an update.
8. Install it for people in advance: in the Teams admin center, a Teams app setup policy with the app among its installed apps, assigned to the people or groups who will use the bot. Teams then lets the bot write to each of them alone, which the link to sign in needs.

## Verify

- `capability:identity.platform.installation.list`: `state` `active`, all three credentials `set`, a `botUserId` of `28:` and the App ID, and after the first message a `verifiedAt`. Admin shows the same as **Receiving**; **Waiting for the platform's first request** means Teams has not delivered a message with a valid token yet.
- A real mention is the only full test: ask the administrator to add the app to a team, mention the bot in a channel and link their account. `capability:identity.platform.link.admin.list` then lists their Teams user (their Microsoft Entra object id) among the linked speakers, with when the link was last used.
- You cannot see Microsoft's side. Say that the Azure Bot, its endpoint, its Teams channel, the uploaded app and its policies are the administrator's word. No real tenant has answered this connector yet (the connector's design, `connectors/teams/DESIGN.md`, lists what is open): say so if something behaves otherwise than written here.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `invalid_input` on create: the platform takes the installation id from the credential appId | An `installation` was given. Leave it out; the App ID is entered with the credentials |
| `conflict` when the App ID is entered | Another installation, in this or another organization, already has that App ID. Read the list; continue the one there |
| Saving is refused: the platform could not identify a bot | The tenant is not a GUID, or the tenant did not answer as expected. Copy the App Tenant ID again from the bot's Configuration page |
| `state` `off`, `reason` `revoked`, a `revokedAt`, and the client secret no longer set | The tenant refused the App ID and the client secret: a wrong or expired secret, or an app that is not in that tenant. The administrator makes a new secret, pastes it, then turns the installation on |
| `state` stays `pending` with all three set | The tenant was busy when the workspace asked for the token; it asks again by itself. Read again in a minute |
| No `verifiedAt` after a mention | The messaging endpoint is not the request address, the Teams channel is not enabled, the installation is `off`, or the message came from another tenant than the App Tenant ID, which is refused on purpose |
| A mention is kept as `not_a_member` | Teams said the person is not in that conversation. A message that names someone the platform does not place there makes nothing, on purpose |
| The thread says the bot could not write to the person privately | The app is not installed for that person. They add it, or the administrator installs it for them with a setup policy (Outside, step 8) |
| A mention gets no answer | The app is not added to that team or chat; the message mentions someone else and not the bot (in a channel or group chat only mentions reach the bot); or the person has not linked their account and missed the message in their personal chat, which reaches only someone who has the app installed: they open the app once and mention the bot again |
| `forbidden` | The caller is not an owner or administrator of the organization |

Files in an answer are not sent on Teams yet (`files` is false in `capability:identity.platform.list`). Messages and the text of their mentions are kept `setting:identity.platform.deliveryRetentionDays` days (7 unless changed).

## Receive ordinary posts from one private channel

1. In **Admin → Connections → Chat platforms**, open the Microsoft Teams installation and enable private channel messages. Repackage its generated manifest and icons. Have the team owner approve the three read permissions in the intended team and add the app to the private channel. The app must have the team-specific application grants `ChannelSettings.Read.Group`, `ChannelMember.Read.Group`, and `ChannelMessage.Read.Group`.
2. Choose **Add conversation from an app**, select this installation and paste the channel's **Get link to channel** URL. Open the resulting target and choose **Check read access** (`capability:identity.platform.target.source.check`). A guest, missing permission or unavailable provider keeps the check from passing. Resolving the link requires the host team group ID and tenant ID.
3. A manager opens the receiving OWS space's **Automatic forwarding** settings, selects the channel, checks the private message option and chooses **Start receiving**. This brings new posts and replies into that space. Each visible post identifies the Teams author. An employee with access can select the paired source in a Chat message starter in Flow.
4. Use the space rule's **Pause** or **Remove** to stop receiving there. Turning off private messages at the installation stops every such rule. Remove the application grant in Teams to revoke the provider access. For live qualification, check a current private post, reply, edit and recall in the selected tenant.

## Undo

- Pause: `capability:identity.platform.installation.update` with `state` `off`. Its address stops accepting Teams' messages; credentials and links stay. `state` `on` resumes it.
- Remove: `capability:identity.platform.installation.remove` deletes the installation, its credentials and its saved deliveries for good. Ask first. The Azure Bot, its app and the Teams app are removed by the administrator in the Azure portal and in Teams.
- One person's link: they remove it themselves with `capability:identity.platform.link.remove`; `capability:identity.platform.link.list` shows them their own.
- A weekly report: `capability:identity.platform.schedule.remove` stops its future occurrences; reports already posted stay. Ask first.
