# Feishu and Lark

Feishu delivers message events over an authenticated long connection or a signed, encrypted HTTPS callback. The message it names is where a reply belongs. Lark is the same product run as a second service, and an installation chooses one of the two.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work package | AP9 in the [roadmap](../../docs/roadmap.md#agent-permissions) |
| Requirements | AGP-089 to AGP-091, with AGP-060 for the speaker |
| Read first | [Decision 0070](../../docs/decisions/0070-outside-agents-and-tools-in-places.md), [Slack's connector](../slack/README.md), which this one follows |
| Depends on | `platform/core` for the interface and `platform/server-core` for the registry and the contract tests |
| Today | The connector registers two platforms with the server, `feishu` and `lark`. Identity verifies and opens deliveries through it, keeps a mention once, exchanges the app's id and secret for a bearer, identifies the bot and sends the connector's requests. Everything is exercised against signed fixtures and a stand-in for Feishu's API; no real tenant has been used. BR2: a group is added as a target from the link that opens it (`openChatId`), or found by name among the groups the bot is in (`conversations.ts`), for which the manifest asks `im:chat:readonly`; a join link names no chat id and is not read. A group's custom bot webhook is in `connectors/chat-webhooks`. |

## Owns

- Feishu's signature on an event, the check of the request address, and the decryption of both
- Reading `im.message.receive_v1`: the app as the installation, the speaker's own tenant and `open_id`, a mention of the bot in a group, a message written to the bot directly, and the id a message is taken once by
- The requests for the bearer, the bot's identity, a private message, an answer, a state and their updates, and the reading of Feishu's answers
- The credentials for each connection method, and what an administrator enters in Feishu's developer console

## Offers to others

`feishuConnector(botUserId?, platform = "feishu")` implements the [chat platform interface](../../platform/core/src/chat-platform.ts), with its optional members `open`, `authorize` and `authorized`, and declares its credentials. Without a bot id it writes the configuration and answers the address check. `platform` is `feishu` for `open.feishu.cn` or `lark` for `open.larksuite.com`.

| Supports | In this step |
| --- | --- |
| Bot identification | `identify` is true. The bot's `open_id` comes from `bot/v3/info`. |
| Replies visible to one speaker | `privateReplies` is true. It is the bot's own message to the speaker, in their conversation with the bot. |
| Threads, editing an answer, showing task states | Yes. An answer or a state is a card sent as a reply to the message that asked, and a later state updates that card. |
| Direct messages | `directMessages` is true. A message written to the bot is read without a mention and answered in that conversation. |
| Links in an answer | `links` is true. Each HTTPS link is an element of its own after the text, with a label that is shown as written. |
| Files | Feishu sends files. The connector does not build them yet, so `files` is false. |

## Long connection

In Admin → Connections → Chat platforms select Feishu or Lark and generate the configuration. Create an enterprise custom app in the matching developer console and enable its bot. Enter the App ID and App Secret in Admin. Once the worker connects over outbound HTTPS and WSS, select long connection in Events and Callbacks. Subscribe to `im.message.receive_v1`, apply the generated permissions, release the version and include the test members in its availability range. No callback, Verification Token or Encrypt Key is needed in this mode.

Send a direct message or add the bot to a group and mention it. Use its private link to sign in and allow replies, then ask again. An answer that uses workspace data or has unknown sources stays private until the asker chooses to share it. Unlink in **My agents**.

## HTTPS callback

An administrator creates the installation with an app name alone. The workspace answers with the [configuration](manifest.ts) to enter in the developer console, without the request address yet: a custom app with the bot capability, the request address under Events and callbacks, an Encrypt Key (required), the event `im.message.receive_v1` subscribed as the app, the listed scopes, and a released version. Feishu issues four values, and the installation keeps each under its own id:

| Credential | In the console | Secret | Used for |
| --- | --- | --- | --- |
| `appId` | App ID | no | The exchange for a bearer, with the secret |
| `appSecret` | App Secret | yes | The exchange for a bearer |
| `verificationToken` | Verification Token | yes | The check of the request address |
| `encryptKey` | Encrypt Key | yes | The signature of an event, and opening every body |

The App ID is entered once, as the credential `appId`: it is also the installation's id (`installationFrom`), so the request address appears as soon as it is entered, and an App ID another installation already has is refused. Enter the Verification Token and the Encrypt Key before saving that address in the console: Feishu checks the address at once, and only the right key and token answer it. The installation receives once all four are there and the bot is identified.

An administrator's agent sets it up by the runbook [`admin-feishu-lark`](skills/admin-feishu-lark/SKILL.md), which the connector adds to the server's skills as it starts (X9): the App ID may pass through the conversation, the three secrets only through Admin.

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| AP9.1 | Connector, the interface's three additions, contract tests, configuration | done against signed and encrypted fixtures |
| AP9.2 | Registration of both services, identity's use of the additions, the API test against a stand-in | done on SQLite and PostgreSQL |
| AP9.3 | Credentials declared by the connector and kept by id, the app as the installation, its App ID entered once | done, Slack moved with it |
| BR2 | A group as a target from its link or by name (BRG-002) | implemented on `wp/br2-targets` (`conversations.test.ts`) |
| AP9.4 | A run against a real tenant, and the answers to what is [open](DESIGN.md#open) | the owner's |

## Rules here

- For HTTPS, verify the exact incoming body, then open it, then read it. Nothing reads an encrypted body.
- An HTTP event must be signed. The socket path accepts events only from the active installation’s authenticated worker. Only the check of the address is taken unsigned, and only when the Encrypt Key opens it and it carries the Verification Token.
- A tenant key and an `open_id` select a link made at workspace sign-in. Nothing else Feishu says about a person is read. A speaker of another tenant than the one the app runs in is outside the installation.
- The app secret is used only to obtain a bearer or open a long connection. Verifying and opening read the two keys and nothing else of what they are handed.
- Feishu's API is written from its published pages, each named in the design. What a page does not say is under Open, not guessed in the code.

**Forwarding-rule members (BR7).** An authorized source member can inspect an internal Feishu or Lark group's human members through the installed app's existing `im:chat:readonly` permission. Names appear alongside the app-specific open ID when the provider supplies them. Missing or external group visibility suppresses the roster. [Feishu Get group members](https://open.feishu.cn/document/server-docs/group/chat-member/get.md) · [Lark Get group members](https://open.larksuite.com/document/server-docs/group/chat-member/get.md)
## Private group pairing in Feishu and Lark

In Admin → Connections → Chat platforms, select the Feishu or Lark bot, enter its credentials and enable private group messages. Apply the generated permissions and select the matching connection method in its developer console. Verify any HTTPS callback and deliver an event from the company's tenant before pairing a group. The connection status and last verification are visible to the administrator. Authorizing ordinary group messages can require the provider's approval.

Add the installed app's group under Chat targets. A manager of an unencrypted OWS space can pair it in Forwarding settings. Only a private, internal group in the verified tenant qualifies. The current group roster supplies speaker names. A Flow author chooses that specific pair in the message starter. Messages and mapped replies appear once, as the outside person's name and platform. The paired app sends literal text with a stable UUID on bounded retries. OWS edits and removals target the accepted outside message. Signed group recalls remove its original copy in OWS. Provider delivery and approval in a real tenant are verified by the installation owner.

The [Feishu IM API](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1) and the [Lark message API](https://open.larksuite.com/document/server-docs/im-v1/message/intro) describe the bot permissions and message operations.

Feishu and Lark publish a recall event. Their API also returns the latest content of an individual message. While an original signed delivery is retained, one background task per installation revision rotates through groups of eight receipts. Before reading a message ID it confirms that its rule, workspace space, outside group and author still permit that read. A rule change or disabling the installation takes effect at the next check. The group history is never enumerated. The tenant's edit and recall windows still apply.
