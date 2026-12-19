---
name: admin-feishu-lark
description: Setting up Feishu or Lark for an organization - the custom app in the developer console, the App ID entered once as the installation's credential, the long connection or signed HTTPS callback, credentials, events and scopes, releasing a version, people linking their account, and turning it off or removing it. For an administrator's agent; read it before touching a Feishu or Lark installation.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Feishu and Lark for an organization

Open Workspace {{version}}. Use this when an administrator wants people to mention the workspace's bot in Feishu or Lark, or write to it directly, and be answered in the conversation as their own Workspace Agent working with their own access. Lark is the same product run as a second service: an installation is made for one of the two platforms, `feishu` (`open.feishu.cn`) or `lark` (`open.larksuite.com`), and everything below is the same for both but the console's address. One app of the developer console is one installation of one organization, and its App ID is the installation's id. Feishu delivers events over a long connection or a signed, encrypted HTTPS callback. The workspace replies as the app’s bot. Nothing in Feishu grants access here: a Feishu account counts only once its person linked it to their workspace account.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:identity.platform.list` lists the chat platforms this server has. Without `feishu` and `lark` in it the Feishu connector is not installed: stop, and tell the administrator that the deployment's features decide that. Each entry names the credentials an installation needs, in the console's order, and `installationFrom` `appId`: the App ID is entered once, as a credential, and becomes the installation's id.
- `capability:identity.platform.installation.list` lists the organization's installations: for each its `platform`, `state` (`pending`, `active`, `off`), `credentials` (each by id with whether it is a secret and whether it is `set`; the App ID, which is no secret, with its `value`), `botUserId`, `verifiedAt` (the first verified request or connection), `reason` and `revokedAt`, its `requestUrl` for HTTPS once the App ID is entered, and its `manifest`. An installation for the same app is continued, never made twice.
- For HTTP callbacks, a refusal `not_configured` that names `WORKSPACE_URL` means the workspace has no public HTTPS address: Feishu cannot reach it. That is the deployment's variable `WORKSPACE_URL`; the administrator of the server sets it and restarts.
- Ask which of the two the company uses: Feishu (mainland China) or Lark (elsewhere). An app made in one console does not work in the other.

## Steps

### Long connection

New installations in Admin → Connections → Chat platforms default to a long connection. Choose it for internal deployments. A worker needs outbound HTTPS and WSS, and members need access to the configured workspace URL. Keep an existing installation's connection method unless the administrator asks to switch it. Switching drops the old method's exclusive credentials and requires changing the provider settings too.

1. Use `capability:identity.platform.installation.create` with the selected platform and `socketMode` set to true. The administrator creates a custom enterprise app, enables its bot, then enters App ID and App Secret in Admin.
2. Wait for a connected worker before choosing long connection in Events and Callbacks. No callback, Verification Token or Encrypt Key is required.
3. Subscribe to `im.message.receive_v1` as the app, apply the generated tenant permissions, release a version and make the bot available to the test users. Ordinary group messages require separate permissions and pairing.

Check `capability:identity.platform.installation.list` for an active installation with `connection.state` equal to `connected`. A connected socket alone does not prove that event subscriptions or replies work. Ask members to send a direct message or mention the bot in a test group, sign in through the private one-time link, select a reply duration and ask again. They can unlink in My agents. A group answer that used workspace data or whose sources are unknown goes to the speaker privately. Only the speaker may choose to publish it from the task page. Approving a write does not publish the answer.

### HTTPS callback

1. Ask for the app's name, if they want one other than the default. Do not ask for an installation id: on these platforms it comes from the App ID.
2. Create the installation: `capability:identity.platform.installation.create` with `platform` `feishu` or `lark` and `appName`, and no `installation` and no `botUserId` (both are refused here). The answer holds the `manifest`, the configuration to enter in the console: `console`, the app (`custom`, with the capability `bot`), the events (`encrypt_key` `required`, `im.message.receive_v1` subscribed as the app), the `scopes`, that a version must be released, and the console's name for each credential. It has no `requestUrl` yet; the installation is `pending`.
3. The administrator creates the custom app in the console and enables its bot (Outside the workspace, steps 1 and 2), and reads its **App ID**. The App ID is not a secret: they may tell it to you, or type it into Admin › Connections › Chat platforms › the installation › Credentials › **App ID** themselves. If they tell it to you, enter it with `capability:identity.platform.installation.update`, its `id` and `credentials` `{ "appId": "<the App ID>" }`, and nothing else in `credentials`.
4. Read `capability:identity.platform.installation.list`: the installation now has a `requestUrl`, `https://<the workspace's address>/workspace-api/chat-platforms/<feishu or lark>/<App ID>/events`. Give it to the administrator exactly as answered; Admin shows the same as **Request address**.
5. The administrator types the three secrets into the same Admin section, **App Secret**, **Verification Token** and **Encrypt Key**, and chooses **Save credentials** (Outside, steps 3 and 4). Read the list until each of the four credentials says `set`. Order matters: Feishu checks the request address the moment it is saved in the console, and only the right Verification Token and Encrypt Key answer that check, so both are saved here first.
6. The administrator saves the request address in the console, subscribes the event, adds the generated scopes and releases a version (Outside, steps 5 to 8).
7. Read the list again. With the App ID and the App Secret set the workspace asks Feishu for a token and who the bot is: `botUserId` appears (the bot's `open_id`) and `state` becomes `active`. `verifiedAt` is set by the first event Feishu signs correctly.
8. Tell the administrator how people start: add the bot to a group and mention it, or write to it directly; each person follows the link of the bot's private message to them, which works once for `setting:identity.platform.linkLifetimeMinutes` minutes (10 unless changed): they sign in to the workspace, review the two accounts and confirm. From then on their mentions are answered as a reply to the message that asked, in its topic where it was in one.

Never pass `appSecret`, `verificationToken` or `encryptKey` to `capability:identity.platform.installation.update`: those three are the administrator's, in Admin. Use it yourself only for the App ID and for `state`.

**A weekly report in a channel**, where the organization wants one: `capability:identity.platform.schedule.add` with the installation's id, the `conversation`, `kind` `weekly_report`, the organization's service account that writes it (never a person: scheduled work runs as the organization), the `sourceId` of the Drive folder or shared drive whose weekly changes it reports, which that service account must be able to read, and a `schedule` with its `start` and `recurrence` `FREQ=WEEKLY` (the organization's zone unless `timeZone` names one). `capability:identity.platform.schedule.list` lists an installation's schedules; `capability:identity.platform.schedule.remove` stops one.

## Outside the workspace

The following applies to HTTPS callbacks.

In the developer console, `https://open.feishu.cn/app` for Feishu or `https://open.larksuite.com/app` for Lark (the manifest's `console`), signed in as someone of the company's tenant who may create apps. The console's pages are named here as Feishu's documentation names them; their exact titles may differ by language and version of the console.

1. Create a **custom app** (an app of the company's own, not one for the app directory), with the name the manifest gives.
2. Add the **bot** capability to the app.
3. On the app's credentials page, read the **App ID** (it starts with `cli_`) and the **App Secret**. Give the App ID as step 3 above says; paste the App Secret into Admin › Connections › Chat platforms › the installation › Credentials › **App Secret**.
4. Under **Events and callbacks**, in the encryption settings: set an **Encrypt Key** (the workspace refuses unsigned events, and Feishu signs only where one is set) and read the **Verification Token**. Paste both into the fields of the same names in Admin, then **Save credentials**.
5. Still under **Events and callbacks**: choose to send events to the developer's server, and save the installation's **Request address** as the request URL. Feishu checks it at once.
6. Add the event `im.message.receive_v1` (receive messages), subscribed as the app (tenant), not as a user.
7. Under the app's permissions, add exactly the manifest's `scopes.tenant`: `im:message.group_at_msg:readonly` (messages in groups that mention the bot), `im:message.p2p_msg:readonly` (messages written to the bot), `im:message:send_as_bot` (sending, replying and updating its cards) and `im:chat:readonly` (the names of the groups the bot is in, so that a group can be added as a target by its link or name). Nothing else is needed: the token and the bot's identity need no scope.
8. Set the app's availability to the people who will use it (the private message with the link reaches only people within it), then create a version and release it. A tenant's administrator may have to approve the release in the tenant's admin console before the app is available.

## Verify

For a long connection use the connected state and member test above. For HTTPS check the following.

- `capability:identity.platform.installation.list`: `state` `active`, all four credentials `set`, a `botUserId`, and after the first signed event a `verifiedAt`. Admin shows the same as **Receiving**; **Waiting for the platform's first request** means Feishu has not sent a correctly signed event yet.
- A real mention is the only full test: ask the administrator to add the bot to a group, mention it and link their account. `capability:identity.platform.link.admin.list` then lists their Feishu user among the linked speakers, with when the link was last used.
- You cannot see Feishu's side. Say that the app, its scopes, its release, its availability and the group are the administrator's word. No real tenant has answered this connector yet (the connector's design, `connectors/feishu/DESIGN.md`, lists what is open): say so if something behaves otherwise than written here.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `invalid_input` on create: the platform takes the installation id from the credential appId | An `installation` was given. Leave it out; the App ID is entered with the credentials |
| `conflict` when the App ID is entered | Another installation, in this or another organization, already has that App ID. Read the list; continue the one there |
| Feishu says the request URL did not answer its check | The Verification Token or the Encrypt Key is not saved yet, or is another app's; the installation is `off`; or Feishu cannot reach `WORKSPACE_URL`. Check the two credentials and `state`, then save the address in the console again |
| Saving is refused: the platform could not identify a bot | The App ID and App Secret are not the same app's, or the bot capability is not added. Copy both again from the app's credentials page |
| `state` `off`, `reason` `revoked`, a `revokedAt`, and the App Secret no longer set | Feishu refused the App ID and App Secret, or said the app is disabled or not installed in the tenant. The administrator checks the app in the console, pastes the App Secret again, then turns the installation on |
| `state` stays `pending` with all four set | Feishu was busy when the workspace asked who the bot is; it asks again by itself. Read again in a minute |
| A mention gets no answer | The bot is not in that group; the message mentions someone else and not the bot; the speaker belongs to another tenant than the app's, which is outside the installation on purpose; the version with the event and scopes is not released; or the person has not linked their account and missed the private message, which reaches only people within the app's availability: they mention it again for a fresh link |
| `missing_permission`: "The app lacks a permission. Update its scopes on the platform and reinstall it." | Feishu answered 99991672: the app has not been granted a scope the request needs, such as `im:chat:readonly` for adding a group as a target. The administrator adds the manifest's scopes under the app's permissions, releases a new version (the scopes take effect only then) and, where the tenant's administrator must approve it, waits for that; then try again |
| `forbidden` | The caller is not an owner or administrator of the organization |

Files in an answer are not sent on these platforms yet (`files` is false in `capability:identity.platform.list`). Signed deliveries and the text of their mentions are kept `setting:identity.platform.deliveryRetentionDays` days (7 unless changed).

## Undo

- Pause: `capability:identity.platform.installation.update` with `state` `off`. Its address stops accepting Feishu's events; credentials and links stay. `state` `on` resumes it.
- Remove: `capability:identity.platform.installation.remove` deletes the installation, its credentials and its saved deliveries for good. Ask first. The app itself is disabled or deleted in the developer console by the administrator.
- One person's link: they remove it themselves with `capability:identity.platform.link.remove`; `capability:identity.platform.link.list` shows them their own.
- A weekly report: `capability:identity.platform.schedule.remove` stops its future occurrences; reports already posted stay. Ask first.
