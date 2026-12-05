---
name: admin-wecom
description: Setting up WeCom (Enterprise WeChat) for an organization - creating a self-built app in WeCom's admin console from the workspace's configuration, configuring the encrypted callback URL with Token and EncodingAESKey, entering CorpID, AgentId and Secret, verifying GET echostr, and people linking their WeCom account. For an administrator's agent; read it before touching a WeCom installation.
metadata:
  version: "{{version}}"
  audience: administrators
---

# WeCom for an organization

Open Workspace {{version}}. Use this when an administrator wants people in a WeCom (Enterprise WeChat) enterprise to message or mention the workspace's app and be answered by their own Workspace Agent working with their own access. One WeCom enterprise (`CorpID`) and self-built app (`AgentId`) is one installation here, identified by its `CorpID`. WeCom signs every callback with `Token` and encrypts every payload with `EncodingAESKey` bound to `CorpID`; the workspace replies through WeCom's API using a cached `access_token`. Nothing in WeCom grants workspace access: each person links their WeCom account to their Open Workspace account once.

## Rules

1. **Never ask for a secret, and never repeat one.** Never ask the administrator to type `secret`, `token`, or `encodingAesKey` into this conversation, and never pass them to a capability yourself. Send the administrator to Admin › Apps › Chat platforms to enter those three fields. `corpId` and `agentId` are not secrets.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** Name every step done inside WeCom's admin console that you only have the administrator's word for.
4. **This skill opens nothing.** Every capability is checked for the caller; if administration via MCP is disabled (`setting:workspace.mcpAdministration`), walk the administrator through Admin instead.

## Check first

- `capability:identity.platform.list` lists the registered chat platforms. Without `wecom`, the WeCom connector is not installed in this deployment. Its entry declares five credentials: `corpId`, `agentId`, `secret` (secret), `token` (secret), and `encodingAesKey` (secret), with `installationFrom: "corpId"`.
- `capability:identity.platform.installation.list` lists existing installations. Continue an existing installation for the same `corpId` rather than creating a duplicate.
- If `WORKSPACE_URL` is not set to a public HTTPS address, WeCom cannot reach the callback URL.

## Steps

1. Ask for the app name if the administrator wants one other than the default.
2. Call `capability:identity.platform.installation.create` with `platform: "wecom"` and `appName` (omit `installation` and `botUserId`). The installation starts as `pending`.
3. Ask the administrator to create or open the self-built app in WeCom's admin console (Outside the workspace, steps 1 to 3) and enter `corpId`, `token`, and `encodingAesKey` in Admin › Apps › Chat platforms › Credentials. (`corpId` and `agentId` may be entered via `capability:identity.platform.installation.update` if the administrator provides them; never pass `secret`, `token`, or `encodingAesKey` through a tool.)
4. Once `corpId` is set, read `capability:identity.platform.installation.list` to obtain `requestUrl`.
5. Have the administrator complete the callback URL verification and trusted IP setup in WeCom (Outside the workspace, steps 4 to 6) and enter `agentId` and `secret` in Admin › Apps › Chat platforms › Credentials.
6. Once `corpId`, `agentId`, and `secret` are saved, the workspace calls `cgi-bin/gettoken` and `cgi-bin/agent/get`, records `botUserId` equal to `agentId`, and sets `state` to `active`.

## Outside the workspace

In WeCom's admin console, at `https://work.weixin.qq.com/wework_admin/frame#apps`, signed in as an enterprise administrator:

1. Read the enterprise **CorpID** under **My Company**.
2. Create or open a self-built app with the name from `app.name`, set its **Visible Scope** to the people who will use it, and note its **AgentId** and **Secret**.
3. Open **Receive Messages → Set API Receive** and generate a **Token** and **EncodingAESKey**.
4. In Open Workspace Admin › Apps › Chat platforms › the installation › Credentials, save `corpId`, `token`, and `encodingAesKey`, then copy the generated **Request address**.
5. Paste the **Request address**, **Token**, and **EncodingAESKey** into WeCom's **Set API Receive** form and click **Save** so WeCom verifies the `GET` `echostr` callback.
6. Add the workspace server's egress IP to the app's **Enterprise Trusted IP** list, then save `agentId` and `secret` in Open Workspace Admin.

## Verify

- `capability:identity.platform.installation.list`: `state` is `active`, all five credentials show `set: true`, `botUserId` matches `agentId`, and `verifiedAt` is populated.
- Ask the administrator to send a test text message to the WeCom app, open the private link invitation, confirm the link, and send a second message.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| WeCom says URL verification failed (`401`) | `corpId`, `token`, or `encodingAesKey` does not match what is entered in WeCom's Receive Messages form, or the server clock is more than 5 minutes off |
| Saving `agentId`/`secret` fails identification | `agentId` does not match the app's `secret`, or the server's IP is not in the app's Enterprise Trusted IP list (`errcode: 60020`) |
| `reason: "revoked"`, `secret` cleared | WeCom rejected `corpId`/`secret` (`40001`/`40013`). Re-enter `secret` in Admin and turn the installation back on |
| Unlinked speaker gets no private link | The speaker is outside the WeCom app's Visible Scope (`invaliduser`). Add them to the app's Visible Scope in WeCom |

## Undo

- Pause: `capability:identity.platform.installation.update` with `state` `off`. The callback address stops accepting WeCom deliveries while credentials and user links stay intact. `state` `on` resumes it.
- Remove: `capability:identity.platform.installation.remove` deletes the installation, its credentials, and its saved deliveries permanently. Ask before removing, and disable or delete the callback and app in WeCom's admin console.
- One person's link: each person can remove their own link with `capability:identity.platform.link.remove`; `capability:identity.platform.link.list` lists their links.
