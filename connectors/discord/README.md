# Discord

Discord delivers what is written to a bot only over its Gateway, a WebSocket the bot opens. The workspace's workers keep that connection open for each active installation, one worker process holding it at a time, and the workspace answers through Discord's REST API with the bot token. A deployment needs no public address to receive from Discord.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work package | BR6 in the [roadmap](../../docs/roadmap.md) |
| Requirements | BRG-050 and BRG-061 of the [requirements on chat platforms and forwarding](../../docs/requirements-chat-bridges.md), with AGP-060 for the speaker and AGP-089 to AGP-091 for the interface |
| Read first | [Decision 0071](../../docs/decisions/0071-chat-bridges.md), [decision 0070](../../docs/decisions/0070-outside-agents-and-tools-in-places.md), [Slack's connector](../slack/README.md) and [Feishu's](../feishu/README.md), which this one follows |
| Depends on | `platform/core` for the interface and `platform/server-core` for the registry, its `keep`, the kept connections and the contract tests |
| Today | The connector registers `discord` with the server, with its Gateway as the connection the workers keep (BRG-061). Only a mention of the bot and a direct message to it reach identity's receiver, sealed with the installation's credentials and taken once by the message's id; a mention in a server that is not one of the installation's is kept as outside it, and a direct message from someone of none of its servers is heard only from a linked speaker. Answers are replies to the message that asked; a private message opens the direct conversation first. Admin says whether the bot is public. Everything is exercised against a stand-in for the Gateway and for the REST API; no real Discord server has been used. |

## Owns

- The Gateway: Hello, heartbeats and their acknowledgements, Identify with three intents, READY, Resume at READY's address with the last sequence number taken, Reconnect, Invalid Session, and the close codes that end a session
- Sealing what the Gateway delivers with the installation's credentials, and reading `MESSAGE_CREATE` as a mention or a direct message
- The requests for the bot's identity, where the Gateway is, a reply, an edit, and a private message in two steps, and the reading of Discord's answers
- The three credentials an installation keeps, and what an administrator sets in the Developer Portal

## Offers to others

`discordConnector(botUserId?)` implements the [chat platform interface](../../platform/core/src/chat-platform.ts), with `authorizationScheme` `Bot` and `next` for the second step of a private message, and declares its credentials. `discordGateway` is its `keep` for the [registry](../../platform/server-core/src/chat-platforms.ts).

| Supports | In this step |
| --- | --- |
| Bot identification | `identify` is true: `GET /users/@me` with the bot token. |
| Replies visible to one speaker | `privateReplies` is true: the bot's direct message to the speaker, after `POST /users/@me/channels` opens the conversation. It reaches only someone who shares a server with the bot and accepts direct messages. |
| Threads | Yes: an answer is a reply to the message that asked (`message_reference`), in its channel or thread. |
| Editing an answer, task states | Yes: a state is a message, and the next state edits it. |
| Direct messages | `directMessages` is true: a message written to the bot is read without a mention and answered there. |
| Links in an answer | `links` is true: each on a line of its own after the text, its label written literally. |
| Named source for Flows | A linked person can select their own mentions in a company text or announcement channel. Identity checks the channel and the speaker’s current effective permission to view it. |
| Files | `files` is false. |
| A channel webhook as a target to send to | Not yet: it waits for BR2's targets. |

## Setting it up

An administrator creates the installation with an app name alone. The workspace answers with the [configuration](manifest.ts) to set in Discord's Developer Portal: the application and its bot, Public Bot off, no privileged intent, and the address that adds the bot to the company's server with View Channels, Send Messages, Send Messages in Threads and Read Message History.

| Credential | In the portal | Secret | Used for |
| --- | --- | --- | --- |
| `applicationId` | General Information › Application ID | no | The installation's id; READY must name it |
| `botToken` | Bot › Token | yes | Identify and Resume on the Gateway, and every request as `Authorization: Bot …` |
| `guildIds` | The company's server ids (Developer Mode › Copy Server ID), separated by commas | no | The only servers the installation answers in; a direct message is heard from a member of one of them |

There is no request address. Once both are entered and the bot identified, the installation is active and a worker opens the connection; Admin shows it as connected, or why it is reconnecting.

An administrator's agent sets it up by the runbook [`admin-discord`](skills/admin-discord/SKILL.md), which the connector adds to the server's skills as it starts (X9): the Application ID may pass through the conversation, the bot token only through Admin.

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| BR6.1 | The connector, its contract tests, the Gateway against a stand-in: a mention and a direct message once, resume, reconnect, zombie connections, refusals | done |
| BR6.2 | Registration with the Gateway as the kept connection; AGP-AT-09 and BAT-09 over HTTP and MCP on SQLite and PostgreSQL; BAT-11 on PostgreSQL | done |
| BR6.2b | After review: fenced holders that never reopen past their lease, the Gateway's filter and resume points, servers pinned by `guildIds`, the public bot shown, sessions ended when an installation is turned off | done |
| BR6.3 | A channel webhook as a send-only target | covered by BR2's target tests |
| BR6.4 | A run against a real Discord server, and the answers to what is [open](DESIGN.md#open) | the owner's |

## Rules here

- Connect to Discord's Gateway hosts alone (`discord.gg` and its subdomains, `wss:`), whatever an answer names.
- Never close with 1000 or 1001 when the session is to be resumed: that ends it.
- Advance the resume point only past a message the receiver took. Nothing is acknowledged that was not taken.
- A Discord user id selects a link made at workspace sign-in. Nothing else Discord says about a person is read.
- Discord's API is written from its published pages, each named in the design. What a page does not say is under Open, not guessed in the code.
### Paired private channels

In Admin → Connections → Chat platforms, open the installed Discord bot and enable ordinary private-channel messages. Apply the resulting Message Content intent in the Developer Portal. Keep the company server allowlist limited to the guilds the organization uses. The worker opens a fresh Gateway session when consent changes. Admin shows a rejected intent under connection status. Without consent, the application continues to receive its mentions and direct messages using unprivileged intents.

A space manager can pair an unencrypted OWS space with one named company text or announcement channel that explicitly denies View Channel to the server's everyone role. The bot checks each author's current channel permission before displaying their name. Nested replies continue in the mapped workspace thread. Individual and bulk deletes remove only mapped copies. Edits with full Gateway information apply immediately. The worker also checks the retained, previously accepted ID for edits that arrive with partial event data. Posts use Discord's nonce protection inside a bounded retry window and suppress notifications. If a paired text exceeds 2,000 UTF-16 code units, Discord receives a shortened excerpt with a link to the exact workspace root or reply. Opening the link still checks membership and message visibility. Manual forwarding retains its complete-text preview. A live guild and any required intent approval are verified by the installation owner.
