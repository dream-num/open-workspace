# Microsoft Teams

Teams delivers each message for a bot as a Bot Framework activity, with a token the Bot Framework signs. The activity names the conversation and the service address a reply goes to. The bot is a Teams app with a bot registered in Azure Bot Service as a single-tenant app of the company's own Microsoft Entra tenant.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work package | BR4 in the [roadmap](../../docs/roadmap.md), which takes AP12's place |
| Requirements | BRG-050, BRG-051 (`docs/requirements-chat-bridges.md`), AGP-089 to AGP-091, with AGP-060 for the speaker |
| Read first | [Decision 0070](../../docs/decisions/0070-outside-agents-and-tools-in-places.md), decision 0071 (`docs/decisions/0071-chat-bridges.md`), [Feishu's connector](../feishu/README.md), which this one follows |
| Depends on | `platform/core` for the interface and `platform/server-core` for the registry and the contract tests |
| Today | The connector registers the platform `teams` with the server. Identity reads the Bot Framework's published keys through it, verifies each activity's token, keeps a mention once, names the bot from the App ID, exchanges the App ID and client secret with the app's tenant for the Bot Framework's bearer and sends the connector's requests. Everything is exercised against tokens signed with a key made for the tests and stand-ins for Microsoft's metadata, keys, token endpoint and Bot Connector service; no real tenant has been used. |

## Owns

- The Bot Framework's two published documents, and the check of the token on an activity against them, with every requirement Microsoft lists
- Reading a message activity: the app as the installation, the speaker by their Entra object id in the conversation's tenant, a mention of the bot in a channel or group chat, a message in a personal chat, and the id an activity is taken once by
- The conversation as its own address on the activity's service address, which must be Microsoft's
- The requests for the bearer, a private message, an answer, a state and their updates, and the reading of Microsoft's answers
- The three credentials an installation keeps, what an administrator sets up in Azure, and the Teams app's manifest

## Offers to others

`teamsConnector(botUserId?)` implements the [chat platform interface](../../platform/core/src/chat-platform.ts), with its optional members `signingKeys`, `bot`, `authorize` and `authorized`, and declares its credentials. Without a bot id it writes the configuration.

| Supports | In this step |
| --- | --- |
| Bot identification | `identify` is true and needs no lookup: the bot is `28:` and the Microsoft App ID (`bot`). Entering the credentials still exchanges them once, which proves the secret. |
| Replies visible to one speaker | `privateReplies` is true. It is the bot's message in the speaker's personal chat with it, in Microsoft's two steps (Create Conversation, then Send to Conversation), which Teams allows only where the app is installed for that person; otherwise the thread gets a neutral notice to add the app. |
| Threads, editing an answer, showing task states | Yes. An answer or a state replies to the message that asked, in its thread in a channel, and a later state updates that message. |
| Direct messages | `directMessages` is true. In a personal chat every message is for the bot, without a mention. |
| Links in an answer | `links` is true. Each HTTPS link is a run of its own in the card, labelled as written. |
| Files | Teams takes files from a bot that declares them, through a consent card. The connector does not build them, so `files` is false. |

The token on an activity does not cover its body, so it does not prove who wrote the message (`speakerSigned` is false). By the owner's answers of 2026-11-28 (requirements-agent-permissions, section 11, items 27 and 28), a mention in Teams may be read and answered, but every change the person's agent would make for it, and every read that sends their data out, waits for that person's own yes in the workspace; an answer that used their data goes to them alone, the thread saying only that it was answered privately, until they post it; and a speaker Teams does not place in the conversation makes nothing.

The [Workflows webhook](../chat-webhooks/README.md) posts to its configured conversation through BR2. Private-channel pairing uses an installed Teams bot.

## Setting it up

An administrator creates the installation with an app name alone. The workspace answers with the [configuration](manifest.ts): the Azure Bot to create (type single tenant, the Microsoft Teams channel), the portal's name for each credential, and, once the App ID is entered, the messaging endpoint and the Teams app's `manifest.json`. Azure issues three values, and the installation keeps each under its own id:

| Credential | In the Azure portal | Secret | Used for |
| --- | --- | --- | --- |
| `appId` | Microsoft App ID | no | The token's audience, the bot's id, and the exchange for a bearer |
| `appSecret` | A client secret of the bot's app | yes | The exchange for a bearer |
| `tenantId` | App Tenant ID | no | Where the bearer is asked for, and the one tenant whose activities are taken |

The App ID is entered once, as the credential `appId`: it is also the installation's id (`installationFrom`), so the messaging endpoint appears as soon as it is entered. The installation is active once all three are there and the tenant has issued a bearer for them.

An administrator's agent sets it up by the runbook [`admin-teams`](skills/admin-teams/SKILL.md), which the connector adds to the server's skills as it starts (X9): the App ID and the tenant may pass through the conversation, the client secret only through Admin.

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| BR4.1 | The interface's two additions (published keys, a bot named by a credential), the connector, its contract tests with tokens signed by a test key | done |
| BR4.2 | Registration, identity's reading of the keys and naming of the bot, the Admin labels, the API test against stand-ins for Microsoft | done on SQLite and PostgreSQL |
| BR4.3 | The review: changes confirmed by their person where the speaker is unsigned, the speaker's membership, the private reply in two steps with a notice where the app is missing, retries, the bearer's origins, the delivery id by conversation, the activity's time, the app's version and Chinese texts | done on SQLite and PostgreSQL |
| BR4.4 | A Workflows webhook as a send-only target | available through the [webhook connector](../chat-webhooks/README.md) |
| BR4.5 | A run against a real tenant, and the answers to what is [open](DESIGN.md#open) | the owner's |

## Ordinary posts in a private channel

An administrator enables private channel messages in **Admin → Connections → Chat platforms**, installs the generated Teams package in the intended team, adds the app to the named private channel, and registers its Teams channel link. **Check read access** verifies channel metadata, company membership and message read access. A manager of the receiving OWS space selects that channel under **Automatic forwarding** and chooses **Start receiving**. Members of that space can use the Chat message starter in a personal Flow. The manager can pause the rule and the administrator can revoke the installation's access.

Graph supplies the current roots, replies, edits and explicit deletion timestamps. After each poll, OWS verifies the company roster and reads the specific message again before displaying it with its author. A Graph permission denial or an ambiguous missing message keeps the local copy. Intermediate edits between polls may be absent. The Graph credential is read-only. To also send, open the target and choose **Set up Bot sending**. Post the displayed command as a new root mention of this installed bot in the private channel. **Send test and enable** checks the signed Bot service address, the original message and current company roster, then sends one visible test. **Check receipt** recovers its result. If the app registration, credentials or read consent change, repeat the pairing.

In the OWS space, a manager selects the destination, checks **Bring new text** and **Also send new text and replies**, then enables forwarding. Existing rules retain their receiving direction. Files and attachment links stay out of this text-only rule. Native text and replies carry a receipt marker. Edits and removals address only messages verified as this bot's in the same channel and thread. A rule stops and tells its manager when Microsoft cannot confirm a delivery. Resuming forwards new messages. The team owner must test a root, a reply and an edit in the actual deployment. [Administrator and manager browser scenario](../../tests/verification/chat/teams-private-writes.mts)

## Rules here

- Verify the token on the exact activity before reading it. A delivery is taken only when every one of Microsoft's requirements holds, and none of them can be turned off.
- Nothing is sent to an address an activity names unless its host is one of Microsoft's service hosts (`origins`), and the tenant's token endpoint (`exchangeOrigin`) is built only from a tenant id that is a GUID.
- The speaker's statement is not signed with the message: changes wait for the person's own yes, and the speaker must be a member of the conversation. Nothing here relaxes that.
- The conversation's tenant and the speaker's Entra object id select a link made at workspace sign-in. Nothing else Teams says about a person is read.
- The client secret appears in one request, the exchange for a bearer, and no request is built with the bearer.
- Microsoft's API is written from its published pages, each named in the design. What a page does not say is under Open, not guessed in the code.
