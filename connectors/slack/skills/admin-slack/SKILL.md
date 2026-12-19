---
name: admin-slack
description: Setting up Slack for an organization - the Slack app from the workspace's manifest, Socket Mode or signed HTTPS, verification, people linking their Slack account, and turning it off or removing it. For an administrator's agent; read it before touching a chat platform installation.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Slack for an organization

Open Workspace {{version}}. Use this when an administrator wants people to mention the workspace's bot in Slack and be answered in the thread, as their own Workspace Agent working with their own access. One Slack workspace (a team) is one installation of one organization. Slack delivers mentions and direct messages over Socket Mode or signed HTTPS. The workspace replies with the installation’s bot token. Nothing in Slack grants access here: a Slack account counts only once its person linked it to their workspace account.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:identity.platform.list` lists the chat platforms this server has. Without `slack` in it the Slack connector is not installed: stop, and tell the administrator that the deployment's features decide that.
- `capability:identity.platform.installation.list` lists the organization's installations: for each its `state` (`pending`, `active`, `off`), its `credentials` (`appToken` or `signingSecret` and `botToken`, each with whether it is `set`, never its value), `botUserId`, `verifiedAt` (the first verified request or connection), `reason` and `revokedAt`, its optional `requestUrl` and its `manifest`. An installation for the same Slack team is continued, never made twice.
- For HTTP callbacks, a refusal `not_configured` that names `WORKSPACE_URL` means the workspace has no public HTTPS address: Slack cannot reach it. That is the deployment's variable `WORKSPACE_URL`; the administrator of the server sets it and restarts.

## Steps

### Long connection

New installations in Admin → Connections → Chat platforms default to a long connection. Choose it for internal deployments. A worker needs outbound HTTPS and WSS, and members need access to the configured workspace URL. Keep an existing installation's connection method unless the administrator asks to switch it. Switching drops the old method's exclusive credentials and requires changing the provider settings too.

1. Read the workspace's team ID from `app.slack.com/client/T…`. Use `capability:identity.platform.installation.create` with `platform` set to `slack`, `installation` set to the team ID and `socketMode` set to true.
2. Ask the administrator to create or update the Slack app with the generated manifest and enable Socket Mode. Keep the Messages tab enabled and reinstall the app for the new `im:history` scope.
3. In Basic Information create an app-level token with `connections:write`. The administrator enters that token (`xapp-`) and the Bot User OAuth Token (`xoxb-`) only in Admin. No signing secret or callback is required.

Check `capability:identity.platform.installation.list` for an active installation with `connection.state` equal to `connected`. A connected socket alone does not prove that event subscriptions or replies work. Ask members to send a direct message or mention the bot in a test group, sign in through the private one-time link, select a reply duration and ask again. They can unlink in My agents. A group answer that used workspace data or whose sources are unknown goes to the speaker privately. Only the speaker may choose to publish it from the task page. Approving a write does not publish the answer.

### HTTPS callback

1. Ask for the Slack workspace's team ID (it starts with `T`; it is not a secret) and, if they want one, the app's name. Slack shows the ID in the address of the workspace opened in a browser, `app.slack.com/client/T…`.
2. Create the installation: `capability:identity.platform.installation.create` with `platform` `slack`, `installation` the team ID and `appName`. Give no `botUserId`: Slack names the bot from its token, and a manual one is refused. The answer holds the `manifest` and the `requestUrl`; the installation is `pending`.
3. The administrator creates the Slack app from that manifest and brings back nothing: they paste the signing secret into Admin themselves (see Outside the workspace, steps 1 to 3).
4. Read `capability:identity.platform.installation.list` until the credential `signingSecret` is `set`. Then the administrator has Slack verify the request address and installs the app (Outside, steps 4 and 5), and pastes the bot token into Admin (step 6).
5. Read the list again. With both secrets set the workspace asks Slack who the bot is: `botUserId` appears and `state` becomes `active`. `verifiedAt` is set by the first request Slack signs correctly.
6. Tell the administrator how people start: invite the app to a channel (`/invite @<app name>`), mention it, and follow the private reply's link, which works once for `setting:identity.platform.linkLifetimeMinutes` minutes (10 unless changed): they sign in to the workspace, review the two accounts and confirm. From then on their mentions are answered in the thread. When the person's agent asks before a write, the thread says it waits and links to the person's private task page, where they allow or decline; it waits `setting:identity.platform.taskInputHours` hours (24 unless changed, at most 168) before it is stopped.

Never call `capability:identity.platform.installation.update` with `credentials`: `signingSecret` and `botToken` are the administrator's, typed into Admin. Use it only for `state`.

**A weekly report in a channel**, where the organization wants one: `capability:identity.platform.schedule.add` with the installation's id, the `conversation`, `kind` `weekly_report`, the organization's service account that writes it (never a person: scheduled work runs as the organization), the `sourceId` of the Drive folder or shared drive whose weekly changes it reports, which that service account must be able to read, and a `schedule` with its `start` and `recurrence` `FREQ=WEEKLY` (the organization's zone unless `timeZone` names one). `capability:identity.platform.schedule.list` lists an installation's schedules; `capability:identity.platform.schedule.remove` stops one.

## Outside the workspace

The following applies to HTTPS callbacks.

In Slack, at `https://api.slack.com/apps`, signed in as someone who may add apps to the Slack workspace:

1. **Create New App › From a manifest**, choose the Slack workspace, and paste the manifest. Copy it from Admin › Connections › Chat platforms › the installation › **App manifest** (Copy). It asks for the bot scopes `app_mentions:read` and `chat:write`, and `channels:read` and `groups:read` so that an administrator can add a channel as a target by its link or name, and `files:write` for sending a permitted Drive file copy to a target. It also asks for `im:history` and `reactions:read` and subscribes to `app_mention`, `message.im` and `reaction_added` at the request address. Slack may warn that the address is not verified yet: that is expected until step 4.
2. In the Slack app, **Basic Information › App Credentials › Signing Secret**: Show, copy.
3. In the workspace, Admin › Connections › Chat platforms › the installation › Credentials: paste it into **Signing secret**, then **Save credentials**.
4. Back in the Slack app, **Event Subscriptions**: the Request URL must be the installation's **Request address**; choose **Retry** until Slack shows it verified.
5. **Install App › Install to Workspace**, and allow it.
6. **OAuth & Permissions › Bot User OAuth Token** (it starts with `xoxb-`): copy, paste into **Bot token** in the same Admin section, **Save credentials**. The page then shows the bot user ID Slack answered.

## Verify

For a long connection use the connected state and member test above. For HTTPS check the following.

- `capability:identity.platform.installation.list`: `state` `active`, both secrets set, a `botUserId`, and after the first signed request a `verifiedAt`. Admin shows the same as **Receiving**; **Waiting for the platform's first request** means Slack has not sent a correctly signed request yet.
- A real mention is the only full test: ask the administrator to invite the app to a channel, mention it and link their account. `capability:identity.platform.link.admin.list` then lists their Slack user among the linked speakers, with when the link was last used.
- You cannot see Slack's side. Say that the app's creation, its installation and the channel are the administrator's word.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `conflict` on create | That Slack team already has an installation here, in this or another organization. Read the list; continue the one there |
| `invalid_input`: the platform identifies the bot from its token | A `botUserId` was given. Leave it out |
| Slack says the Request URL did not answer the challenge | The signing secret is not saved yet or is another app's, the installation is `off`, or Slack cannot reach `WORKSPACE_URL`. Check that `signingSecret` is `set` and the `state`, then Retry in Slack |
| Saving the token is refused: the platform could not identify a bot | It is not this app's bot token (a user token starts with `xoxp-`). Copy the Bot User OAuth Token again |
| `state` stays `pending` with both secrets set | Slack was busy when the workspace asked who the bot is; it asks again by itself. Read again in a minute |
| `reason` `revoked` with a `revokedAt` | Slack said the token is revoked or the app was removed. The administrator installs the app again, pastes the new bot token, then turns the installation on |
| A mention gets no answer | The app is not in that channel; the channel is shared with another organization through Slack Connect, which is ignored on purpose; or the person has not linked their account and missed the private reply: they mention it again for a fresh link |
| `missing_permission`: "The app lacks a permission. Update its scopes on the platform and reinstall it." | The Slack app was installed before its manifest asked for a scope it now needs, such as `channels:read` and `groups:read` for adding a channel as a target. The administrator pastes the current **App manifest** into the app's settings on api.slack.com, reinstalls it to the workspace, and pastes the new Bot User OAuth Token if Slack issued one; then try again |
| Adding a channel is refused: it is shared with another company | The channel is a Slack Connect channel (`is_ext_shared`), which is never a target. Choose a channel of the company's own workspace |
| Adding a channel is refused: another workspace | Slack answered that the channel belongs to another team than the installation's. Install the app in that workspace, or choose a channel of this one |
| `forbidden` | The caller is not an owner or administrator of the organization |

Signed deliveries and the text of their mentions are kept `setting:identity.platform.deliveryRetentionDays` days (7 unless changed).

## Undo

- Pause: `capability:identity.platform.installation.update` with `state` `off`. Its address stops accepting Slack's requests; credentials and links stay. `state` `on` resumes it.
- Remove: `capability:identity.platform.installation.remove` deletes the installation, its credentials and its saved deliveries for good. Ask first. The Slack app itself is removed in Slack, under **Basic Information › Delete App**.
- One person's link: they remove it themselves with `capability:identity.platform.link.remove`; `capability:identity.platform.link.list` shows them their own.
- A weekly report: `capability:identity.platform.schedule.remove` stops its future occurrences; reports already posted stay. Ask first.
