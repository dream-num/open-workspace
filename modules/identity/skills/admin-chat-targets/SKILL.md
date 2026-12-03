---
name: admin-chat-targets
description: The chat platform conversations people may send messages to - webhooks of Slack, Microsoft Teams, Google Chat, Discord, Feishu and Lark that post to one conversation, conversations an installed app reaches found from a link or by name, what each can do, who may send to each, testing one and removing it. For an administrator's agent; read it before adding, testing or removing a chat target.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Chat targets: where messages may go outside the workspace

Open Workspace {{version}}. Use this when an administrator wants people to forward messages, or conversations and flows to send them, to a channel or group on a chat platform the company uses. A target is one such conversation. It is reached in one of two ways:

- **A webhook** for that one conversation, made on the platform (Slack's incoming webhook, a Teams "Workflows" webhook, a Google Chat space's webhook, a Discord channel's webhook, a Feishu or Lark group's custom bot). It can only send. Its address is a secret: whoever holds it posts there.
- **A conversation an installed app reaches**: Slack or Feishu and Lark today, once the app is installed as the skills `admin-slack` and `admin-feishu-lark` say. It can do what the platform's connector declares: post, reply in threads, edit its posts, receive mentions.

People who send see the platform, the workspace and the conversation's name, "Univer Slack · #sales", never an address or an id.

## Rules

1. **Never ask for a secret, and never repeat one.** A webhook's address and a Feishu or Lark signing secret are secrets. Do not ask the administrator to type them into this conversation and never pass one to a capability yourself: the administrator adds a webhook in Admin › Connections › Chat platforms › Add webhook. Nothing ever shows an address again, to anyone; the target says only that it is set.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes. Here that is removing a target, which stops everyone sending to it, and "Send test message", which posts in a real conversation on the platform.
3. **Say what you could not verify.** You cannot see the platform: a test that was sent is the platform's word that it took the message, not that a person read it.
4. **Read, then change.** List the targets first, and change one by its id.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, off by default): say so, and walk the administrator through the same steps in Admin › Connections › Chat platforms instead.

## Check first

- `capability:identity.platform.target.webhook.list` lists the platforms whose webhooks this server posts to, with the secrets each keeps beside the address (Feishu's and Lark's `signingSecret`, optional) and what a webhook can do: post only.
- `capability:identity.platform.target.list` lists the organization's targets: each one's `display` (platform, workspace, conversation), `connection` (`webhook` or `app`), `can`, `audience` and its last test, `tested`, with why it failed in words. `capability:identity.platform.target.get` answers one.
- For a conversation through an app: `capability:identity.platform.installation.list` must show the installation `active`.

## Steps

**A webhook.** The administrator makes it on the platform (Outside the workspace) and adds it in Admin › Connections › Chat platforms › **Add webhook**: the platform, the address, the signing secret where the bot checks signatures, the conversation's name ("Sales" shows as "Feishu · Sales") and, if they want, the company's workspace name. The workspace takes only the platform's own HTTPS address and refuses any other. You may do the rest once it is listed.

**A conversation an app reaches.**

1. Ask for the conversation's link, copied on the platform: a Slack channel's "Copy link" (`https://<workspace>.slack.com/archives/C…`) or the browser's address of it (`https://app.slack.com/client/T…/C…`); a Feishu or Lark group's link that opens it (`https://applink.feishu.cn/client/chat/open?openChatId=oc_…`). A Feishu join link (`…add_by_link?link_token=…`) does not name the group: find it by name instead.
2. Or find it by name: `capability:identity.platform.target.conversation.search` with the installation's id and the start of the name lists the conversations the app may list, with their ids.
3. Add it: `capability:identity.platform.target.create` with `platform`, `connection` `app`, `installation`, and either `link` or `conversationId`. The app reads the conversation first: one of another workspace than the installation's, a Slack Connect channel (shared with another company) and a person's or a direct message's id are refused. Its name is the platform's; give `conversation` to show another, and `workspace` for the company's workspace name ("Univer"). Names shown must differ within the organization.

**Who may send** (both kinds): `audience` on `capability:identity.platform.target.create` or `capability:identity.platform.target.update`: `everyone` (the default), `groups` with the groups' ids, or `rules` (nobody picks it for a forward or a flow; only a conversation's automatic forwarding sends there, made by a manager of the space, and with `groups` only by members of those groups). A rule sends as the rule, checked at each send against the person who made it. Guests never send outside. `capability:identity.platform.target.update` also changes the names shown.

**Test it**: `capability:identity.platform.target.test` posts a short message people there can recognize, and answers `sent`, or `why` and a `reason` in words.

## Outside the workspace

The administrator makes the webhook on the platform, signed in as someone who may:

- **Slack**: an app's **Incoming Webhooks**, Add New Webhook to Workspace, choose the channel; the address starts `https://hooks.slack.com/services/`.
- **Microsoft Teams**: in the channel, **Workflows**, the template "Post to a channel when a webhook request is received"; copy the address the workflow shows. Teams' older connector webhooks were retired in May 2026. Posts show as "Workflows".
- **Google Chat**: the space's **Apps & integrations › Webhooks › Add webhook**; the address starts `https://chat.googleapis.com/v1/spaces/`.
- **Discord**: the channel's **Edit Channel › Integrations › Webhooks › New Webhook › Copy Webhook URL**.
- **Feishu or Lark**: the group's **Settings › Bots › Add Bot › Custom Bot**; copy the webhook address, and under security tick **Signature verification** and copy its secret.

For a configured private Teams target, manage Bot sending separately with `capability:identity.platform.target.paired.write`. Begin the challenge, mention the installed bot in a new top-level post in that channel and include the displayed command. Checking verifies the live original and sends one neutral test. An ambiguous test offers a receipt check. Disable the route to withdraw sending. Each OWS space manager separately authorizes outgoing text when creating their pairing.

Where a target shows **Private space event source**, use the read-only **Check read access** (`capability:identity.platform.target.source.check`). The administrator approves the permissions shown on that target. Only a separately paired space receives events.

## Verify

- `capability:identity.platform.target.list` shows the target with its `secrets` set (for a webhook) and what it `can` do; a webhook can only `post`.
- `capability:identity.platform.target.test` answers `sent: true`, and the administrator sees the test message in the conversation.
- A member's recipient picker in Chat (`capability:chat.recipient.search`) lists the target by its name for those the audience allows, and never for a guest.

## When it fails

| What the test answers | What it means, and what to do |
| --- | --- |
| `removed` | The webhook or the conversation was deleted on the platform. Make a new webhook and replace the address in Admin, or remove the target. |
| `not_in_conversation` | The app is not in that channel or group. Invite it there on the platform, then test again. |
| `may_not_post` | The platform does not let it post: a Slack workspace's posting restriction, a Feishu bot's keyword or IP rule, a Discord permission. Change that on the platform. |
| `credentials_refused` | The platform refused the signature or the app's credentials: replace the signing secret, or the installation's credentials. |
| `rate_limited` | The platform limited the rate. Wait a few seconds; sending waits within each platform's rate by itself. |
| `missing_permission` | The app lacks a permission: it was installed before its manifest asked for a scope it now needs. Update its scopes on the platform and reinstall it (the platform's runbook, `admin-slack` or `admin-feishu-lark`, says how), then test again. |
| `connection_off` | The app's installation is off or not ready: see `capability:identity.platform.installation.list`. |
| `unreachable` | The platform did not answer. Try again later. |
| `not_allowed` (a queued send) | Whoever sent it may no longer send there: the audience was narrowed, they became a guest, or a rule's maker left its audience. Nothing was posted. |
| A refusal `invalid_input` on create | The address is not the platform's own webhook address, or the link is not one to a conversation the app reaches, or is of another workspace than the installation's. |
| A refusal `conflict` | Another target is shown by the same name, or reaches the same conversation or webhook address. Give a name that tells them apart, or use the target there. |

## Undo

- `capability:identity.platform.target.remove` removes a target: nobody can send to it any more, and a webhook's address and secrets are forgotten. Adding it again needs the address again.
- Narrow who may send with `capability:identity.platform.target.update` and `audience` `rules` instead of removing it, to keep it for a conversation's automatic forwarding.
