---
name: admin-dingtalk
description: Setting up DingTalk for an organization - the internal app and its robot in DingTalk's developer console from the workspace's configuration, its Client ID, Client Secret and RobotCode, the first signed message, people linking their DingTalk account, and turning it off or removing it. For an administrator's agent; read it before touching a DingTalk installation.
metadata:
  version: "{{version}}"
  audience: administrators
---

# DingTalk for an organization

Open Workspace {{version}}. Use this when an administrator wants people to mention the workspace's robot in a DingTalk group, or write to it directly, and be answered there by their own Workspace Agent working with their own access. One internal app of one DingTalk organization, with its robot, is one installation of one organization here, named by its RobotCode. DingTalk posts each message for the robot to an address of the workspace and signs it with the app's Client Secret; the workspace answers as the robot. Nothing in DingTalk grants access here: a DingTalk account counts only once its person linked it to their workspace account.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version, and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:identity.platform.list` lists the chat platforms this server has. Without `dingtalk` in it the DingTalk connector is not installed: stop, and tell the administrator that the deployment's features decide that. Its entry lists the three credentials, `clientId`, `clientSecret` (secret) and `robotCode`, and `installationFrom` `robotCode`.
- `capability:identity.platform.installation.list` lists the organization's installations: for each its `state` (`pending`, `active`, `off`), its `credentials` (each with `set`, and the value of those that are no secret), `installation` (the RobotCode once entered), `botUserId`, `verifiedAt` (the first message DingTalk signed correctly), `reason` and `revokedAt`, its `requestUrl` and its `manifest`. An installation for the same robot is continued, never made twice.
- A refusal `not_configured` that names `WORKSPACE_URL` means the workspace has no public HTTPS address: DingTalk cannot reach it. That is the deployment's variable `WORKSPACE_URL`; the administrator of the server sets it and restarts.

## Steps

1. Ask for the app's name, if they want one other than the default.
2. Create the installation: `capability:identity.platform.installation.create` with `platform` `dingtalk` and `appName`. Give no `installation` and no `botUserId`: the installation is named by the RobotCode, entered as a credential, and the robot is identified from it. The answer holds the `manifest`, without an address yet; the installation is `pending`.
3. The administrator creates the app and its robot in DingTalk from that configuration (Outside the workspace, steps 1 to 4) and enters the three values in Admin themselves (step 5). The RobotCode and the Client ID are no secrets: if they give you those, you may enter them with `capability:identity.platform.installation.update` and `credentials` `{ "robotCode": …, "clientId": … }`. The Client Secret is theirs to paste.
4. Read `capability:identity.platform.installation.list`. Once `robotCode` is set the installation has its `requestUrl`; the administrator puts it in the robot's message receiving address and publishes (steps 6 and 7).
5. With all three set the workspace asks DingTalk for an access token and about the robot: `botUserId` appears, it is the RobotCode, and `state` becomes `active`. `verifiedAt` is set by the first message DingTalk signs correctly.
6. Tell the administrator how people start: add the robot to a group, mention it, or write to it directly, and follow the private reply's link, which works once for `setting:identity.platform.linkLifetimeMinutes` minutes (10 unless changed): they sign in to the workspace, review the two accounts and confirm. From then on their mentions are answered in the group, or to them directly.

Never call `capability:identity.platform.installation.update` with `clientSecret`: that field is the administrator's, in Admin. Use the capability for `state`, `clientId` and `robotCode` only.

## Outside the workspace

In DingTalk's developer console, at `https://open-dev.dingtalk.com`, signed in as an administrator of the DingTalk organization or a developer it allowed:

1. Create an internal app (application development, internal app) with the name the configuration's `app.name` gives.
2. Under the app's capabilities add **Robot**, fill in its name, icon, summary, description and preview picture, and set the **message receiving mode** to **HTTP mode**. Leave the **message receiving address** empty for now: the workspace gives it once the RobotCode is entered.
3. Under **Permission management**, request the three permissions of the configuration's `permissions`: the permission to send messages from an internal bot; `Robot.SingleChat.ReadWrite`, which the workspace uses only to check the RobotCode; and `qyapi_chat_read`, the read permission for basic information of groups, with which the workspace asks whether the person who mentions the robot is in the group.
4. Under **Credentials and basic information**, read the **Client ID** and the **Client Secret** (DingTalk named them AppKey and AppSecret before), and on the robot's page the **RobotCode**.
5. In the workspace, Admin › Apps › Chat platforms › the installation › Credentials: enter **Client ID**, **Client Secret** and **RobotCode**, then **Save credentials**. The page then shows the robot as identified and the **Request address**.
6. Back on the robot's page, paste that address into the **message receiving address**, and **Publish** the robot.
7. Publish a version of the app, which DingTalk requires after the robot is published, and make it available to the people who should use it.

## Verify

- `capability:identity.platform.installation.list`: `state` `active`, all three credentials set, a `botUserId` equal to the RobotCode, and after the first signed message a `verifiedAt`. Admin shows the same as **Receiving**; **Waiting for the platform's first request** means DingTalk has not posted a correctly signed message yet.
- A real mention is the only full test: ask the administrator to add the robot to a group, mention it and link their account. `capability:identity.platform.link.admin.list` then lists their DingTalk user among the linked speakers, with when the link was last used.
- You cannot see DingTalk's side. Say that the app, its robot, its permissions, its release and the group are the administrator's word.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `invalid_input` on create: the platform takes the installation id from `robotCode` | An `installation` was given. Leave it out and enter the RobotCode as a credential |
| `conflict` when the RobotCode is entered | That robot already has an installation here, in this or another organization. Read the list; continue the one there |
| Saving is refused: the platform could not identify a bot | The RobotCode is not this app's robot, or the permission `Robot.SingleChat.ReadWrite` was not granted. Check both in the console and enter the RobotCode again |
| `reason` `revoked` with a `revokedAt`, the Client Secret no longer set | DingTalk refused the Client ID and Secret, or said the robot was stopped or is not the app's. The administrator checks the app in the console, pastes the Client Secret again, then turns the installation on |
| `state` stays `pending` with all three set | DingTalk was busy when the workspace asked; it asks again by itself. Read again in a minute |
| Messages get no answer and `verifiedAt` stays empty | The receiving address is not saved on the robot, the robot or the app is not published, the installation is `off`, or DingTalk cannot reach `WORKSPACE_URL` |
| A mention gets no answer | The robot is not in that group; the person is of another DingTalk organization, which is ignored on purpose; the message is not text; or the person has not linked their account and missed the private reply: they mention it again for a fresh link |
| A mention in a group gets no answer, though the person is linked | The workspace could not confirm the person is in the group: `qyapi_chat_read` was not granted, or the group is larger than one page of members and the person is not on the first. HTTP mode does not prove who spoke, so nothing is done without that answer |
| A change the agent would make waits | HTTP mode does not prove who spoke, so every change, send or delete, and every read that sends data out, waits for the person's own yes on the private task page the robot links to. An answer that used their data reaches them alone until they post it there |
| `forbidden` | The caller is not an owner or administrator of the organization |

Signed messages, the text of their mentions and the signatures already taken are kept `setting:identity.platform.deliveryRetentionDays` days (7 unless changed).

## Undo

- Pause: `capability:identity.platform.installation.update` with `state` `off`. Its address stops accepting DingTalk's posts; credentials and links stay. `state` `on` resumes it.
- Remove: `capability:identity.platform.installation.remove` deletes the installation, its credentials and its saved deliveries for good. Ask first. The app and its robot are removed in DingTalk's developer console.
- One person's link: they remove it themselves with `capability:identity.platform.link.remove`; `capability:identity.platform.link.list` shows them their own.
