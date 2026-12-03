# Discord connector design

## Shape

The [package entry](index.ts) returns the connector, which builds requests and reads answers synchronously as [Slack's](../slack/DESIGN.md) and [Feishu's](../feishu/DESIGN.md) do. [`gateway.ts`](gateway.ts) is what Slack and Feishu do not have: the connection the workspace opens to receive (BRG-061). The [server entry](server.ts) registers the platform with that connection as its `keep`; identity holds one for each active installation through the server's kept connections ([server-core](../../platform/server-core/DESIGN.md#connections-the-workers-keep-br6)).

Discord differs from the platforms before it in four ways, each met in the interface by addition:

| Discord | The interface |
| --- | --- |
| Delivers only over the Gateway, a WebSocket the bot opens | `keep` on the registry entry, with the session the worker gives it: credentials, where to resume, a socket, the transport, `connected` and `deliver` |
| Takes the bot token as `Authorization: Bot …` | `authorizationScheme` `Bot` |
| Writes to one person only after opening the conversation with them | `next`: the private request opens it (`POST /users/@me/channels`) and carries the message in `pending`; the caller sends the second request `next` builds from the answer |
| Says a message was written directly by leaving out its server | `directMessage` on the mention |

## Sources

Each read on docs.discord.com, in its Markdown form where it has one.

| Page | Used for |
| --- | --- |
| [Gateway](https://docs.discord.com/developers/events/gateway) | Connecting with `v` and `encoding`, Hello and the heartbeat with its jitter, zombied connections, Identify and its limit, READY's `session_id` and `resume_gateway_url`, sequence numbers, closing with 1000 or 1001 ending the session, Resume and replay, Invalid Session, intents, privileged intents and message content, the 120 events a minute, Get Gateway Bot and `session_start_limit` |
| [Gateway events](https://docs.discord.com/developers/events/gateway-events) | The payload's `op`, `d`, `s`, `t`; Identify, Resume, Heartbeat, Hello, READY's `application`, Resumed, Reconnect, Invalid Session; Message Create's `guild_id`, `member` and `mentions` |
| [Opcodes and status codes](https://docs.discord.com/developers/topics/opcodes-and-status-codes) | The opcodes, the close codes and whether each may reconnect, the JSON error codes read below |
| [Message](https://docs.discord.com/developers/resources/message) | The message object, types DEFAULT (0) and REPLY (19), Create Message and its permissions, the 2000 characters, Edit Message, the message reference, allowed mentions and suppressing them all, `<@id>` |
| [User](https://docs.discord.com/developers/resources/user) | Get Current User, the user object, Create DM and its warning against writing to many people |
| [API reference](https://docs.discord.com/developers/reference) | `https://discord.com/api/v10`, `Authorization: Bot`, the User-Agent Discord requires, snowflakes, the error body |
| [Rate limits](https://docs.discord.com/developers/topics/rate-limits) | HTTP 429 and its body, `Retry-After`, the global limit |
| [Permissions](https://docs.discord.com/developers/topics/permissions) | View Channel, Send Messages, Send Messages in Threads, Read Message History, and permissions as strings |
| [OAuth2](https://docs.discord.com/developers/topics/oauth2) | The bot authorization address, the `bot` scope, Public Bot |

## Credentials

| Id | Secret | Read by |
| --- | --- | --- |
| `applicationId` | no | The seal and `verify`, READY's check, and the installation's id (`installationFrom`) |
| `botToken` | yes | Identify and Resume, the seal and `verify`, and as the bearer of every request (`sendsWith`) |
| `guildIds` | no | The connection: which servers are the installation's, and whose direct messages come from a member of one of them |

No public key is kept. It checks the signature of interactions Discord sends to an address, which this connector does not take: everything arrives over the Gateway.

## The Gateway

[`discordGateway.hold`](gateway.ts) runs one connection until it ends or the worker lets go of it.

0. **What Discord says of the app.** `GET /applications/@me` reads `bot_public`; a public bot is shown in Admin (`notes: ["public_bot"]`), since anyone with its address may then add it to a server.
1. **Where.** With nothing to resume from, `GET /gateway/bot` names the address and how many sessions may still start today; with none left it waits `reset_after`. With a resume point it connects to READY's `resume_gateway_url`; a stored one that is not Discord's starts a new session at once. Either way `?v=10&encoding=json` is added, and only `wss:` addresses of `discord.gg` and its subdomains are opened, which server-core's `OUTSIDE_SOCKET` enforces for the hosts the connector names.
2. **Hello.** The first heartbeat waits a random part of `heartbeat_interval`, then one goes every interval with the last sequence number received. A heartbeat Discord asks for (op 1) is sent at once. One not acknowledged (op 11) before the next is due makes the connection a zombie: closed and resumed.
3. **Identify or Resume.** A new session identifies with the token, the intents GUILDS (1 << 0), GUILD_MESSAGES (1 << 9) and DIRECT_MESSAGES (1 << 12), and `properties`. A resumed one sends the session id and the sequence number of the last message the receiver took.
4. **READY** must name the installation's application (`application.id`); another one ends the session with `another_application`. Its session id and resume address become the resume point.
5. **Dispatches** are handled one at a time, in order. Only a `MESSAGE_CREATE` for the bot reaches the receiver: one in a server that mentions the bot (by the id READY names) and one without a server, a direct message, not written by a bot. It is sealed (below) with where the connection placed it: `inside` one of `guildIds`, `outside` in another server, or, for a direct message, `inside` when Get Guild Member finds its author in one of those servers (remembered ten minutes) and `unknown` otherwise. It goes with the resume point of its own sequence number, which the receiver writes in the transaction that takes it. Everything else moves the point in memory, and a heartbeat's acknowledgement writes it (`progress`), as does the end of the connection, so that a resume does not replay all of it. A message the receiver could not take, or answered with anything but 200 or 404, closes the connection, which resumes from the last one taken and so gets it again.
6. **Ending.** This side closes with 4000, never 1000 or 1001, so the session stays resumable for whichever process holds the connection next. Only when the installation is no longer wanted (turned off, removed, other credentials) does it close with 1000, ending the session, and clear the resume point. Reconnect (op 7) resumes. Invalid Session (op 9) waits one to five seconds and resumes where `d` is true, identifies anew where it is false. A resume that could not even connect identifies anew, as the page says.

| Close code | Becomes |
| --- | --- |
| 4004 (authentication failed) | `refused`: identity revokes the installation as it does a refused send |
| 4013, 4014 (invalid or disallowed intents) | `intents`, a new session in five minutes |
| 4010, 4011, 4012 (shard, sharding, version) | `rejected`, a new session in five minutes |
| 4007, 4009 (invalid seq, session timed out) | `dropped`, a new session |
| 4008 (rate limited) | `rate_limited`, a minute |
| Anything else, or the connection lost | `dropped`, resumed |

The worker's kept connections wait the longer of that and their backoff before the next attempt; what they say of the connection is shown in Admin.

## Receiving a delivery

**The seal.** Nothing comes to an address, so nothing is signed by Discord. The connection is the proof: it was opened with this installation's token, over TLS, to Discord's host. So that the receiver keeps one rule for every platform, verify then read, the connection seals each message it hands on: `x-discord-gateway-application` (the Application ID), `x-discord-gateway-time` (milliseconds), `x-discord-gateway-scope` and `x-discord-gateway-seal`, the HMAC-SHA256 with the bot token of `v1:<time>:<application>:<scope>:` and the frame as it came. `verify` recomputes it in constant time, refuses another application, a header given twice, and a time more than five minutes from the receiver's clock.

The seal is a consistency check inside one process, between the connection and the receiver it calls directly: it proves nothing to anyone else, and authenticates nothing that Discord said. Nothing sealed crosses a network or is stored, and the HTTP route answers 404 for Discord, so no delivery comes in any other way.

**Reading** a `MESSAGE_CREATE`:

| Field | From |
| --- | --- |
| `installation` | The sealed application |
| `speaker.platform` | `discord` |
| `speaker.workspace` | `discord`: a Discord account is one across all of Discord and belongs to no team of its own, so a person's link holds in every server and in direct messages |
| `speaker.user` | `author.id` |
| `conversation` | `channel_id`, which is the thread's own id in a thread |
| `thread` and `deliveryId` | `id`: an answer replies to this message |
| `sentAt` | `timestamp` |
| `text` | `content`, each `<@id>` and `<@!id>` of `mentions` shown as `@` and the display name, or the username where none is set |
| `directMessage` | true where the message has no `guild_id` |

In a server the message is a mention only when `mentions` names the bot, and one in a server sealed `outside` reads as `outside_installation`. A message without a server is written to the bot directly and needs none; sealed `unknown`, its mention says `outside`, and identity hands it over only from a linked speaker, keeping it as `outside_installation` otherwise and inviting nobody. An author that is a bot, the bot itself, and a webhook's message read as `from_a_bot`; a type other than DEFAULT and REPLY, and any other dispatch, as `not_a_mention`. Edits (`MESSAGE_UPDATE`) are not handed on.

**Taken once.** The delivery id is the message's id, which a replay after a resume repeats.

## Requests to send

Every address is under `https://discord.com/api/v10`, with `User-Agent: DiscordBot (https://github.com/dream-num/open-workspace, 0.1.0)`.

| Request | Built as |
| --- | --- |
| The bot | `GET /users/@me`; `identified` returns its `id` |
| The Gateway | `GET /gateway/bot` |
| An answer or a state | `POST /channels/:conversation/messages` with `content`, `allowed_mentions` `{ parse: [], replied_user: false }`, and `message_reference` `{ message_id: thread, fail_if_not_exists: false }` where there is a thread |
| An edit | `PATCH /channels/:conversation/messages/:id` with the new content |
| A private message | `POST /users/@me/channels` with `recipient_id`, then `POST /channels/:id/messages` to the conversation it answers |

Nobody is pinged by what the bot writes. Each link of an answer is a line after the text: its label with every ASCII punctuation character escaped by a backslash, a colon, and the address in angle brackets, which Discord shows without a preview; an address that is not HTTPS refuses the answer, files answer `unsupported`. Content longer than 2000 characters is cut between characters and ended with an ellipsis, the links kept whole.

**Discord's answers.** 200 or 201 with an `id` is sent. HTTP 429 is `rate_limited`; 401 is `revoked`; JSON codes 10003 (unknown channel), 50001 (missing access), 50007 (cannot send messages to this user) and 50013 (lacks permissions) are `not_in_conversation`; anything else is `unknown`.

## Setting up the application

The portal takes no file, so [`manifest`](manifest.ts) is what an administrator sets there: the portal's address, the application's name, the bot with Public Bot off and the three privileged intents off, the Gateway intents, and the install address with the scope `bot` and the permissions `274877975552` (View Channel, Send Messages, Read Message History, Send Messages in Threads), with `{applicationId}` to replace. The Admin page labels the three credentials Application ID, Bot token and Server IDs, says there is no request address, and shows a public bot.

## Not done

- A channel webhook as a send-only target: it waits for BR2's targets, which are not built yet.
- Files in an answer.
- Ordinary text in a named private channel is available when the administrator enables BR9's privileged MESSAGE_CONTENT intent. The platform-specific admission, edit, delete and retry behavior is described in the [connector README](README.md#paired-private-channels).
- Sharding: one connection serves an installation, which Discord requires to shard past 2,500 servers (close code 4011 ends it as `rejected`).

## Named personal mentions in Flows

An administrator adds a channel by pasting its Discord link. The app reads the named channel and checks its returned server against the company server IDs stored on the installation. Only guild text and announcement channels qualify. Identity asks Discord for the linked speaker’s effective permissions before it offers the name or matches a signed Gateway occurrence. Queued delivery checks again before issuing the recipient request. A temporary native rate limit defers that occurrence. Loss of channel access stops it. This uses the existing bot credential and Gateway intents. [Discord channel resource](https://docs.discord.com/developers/resources/channel)

## Open

What the pages leave unsaid, with what is built until a real Discord server or the owner answers:

- **Resuming on another machine.** The pages say a session stays resumable for a few minutes after a connection drops without 1000 or 1001, and do not say whether the resume may come from another address. It is built so, and the stand-in allows it; if Discord refuses, Invalid Session makes a new session, and what came between is lost.
- **The resume point after a message taken.** The point written with a message is its own sequence number; a dispatch the receiver did not take moves it in memory only, so a process taking over may replay some dispatches it then passes over.
- **A guild mention from an unlinked speaker** gets the link by direct message, which fails where the person does not accept direct messages from the server's members; nothing is said in the channel.
- **Membership for direct messages.** Get Guild Member is documented without a privileged intent and without the answer for someone who is not a member; a 404 (10007, 10004) is read as not a member, anything else as not known, which is not a member for that message.
