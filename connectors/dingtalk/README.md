# DingTalk

DingTalk posts each message that mentions an internal app's robot, or is written to it, to an address of the workspace, and signs the time of the post with the app's Client Secret. The group, or the person, the message came from is where a reply belongs.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work package | AP10 in the [roadmap](../../docs/roadmap.md#agent-permissions) |
| Requirements | AGP-089 to AGP-091, with AGP-060 for the speaker |
| Read first | [Decision 0070](../../docs/decisions/0070-outside-agents-and-tools-in-places.md), [Feishu's connector](../feishu/README.md), which this one follows |
| Depends on | `platform/core` for the interface and `platform/server-core` for the registry and the contract tests |
| Today | The connector registers the platform `dingtalk` with the server, with its runbook for an administrator's agent, `skills/admin-dingtalk`. Identity verifies deliveries through it, takes each signature with one delivery, pins the installation to the robot's organization, keeps a mention once, exchanges the Client ID and Secret for an access token, identifies the robot and sends the connector's requests. Everything is exercised against signed fixtures and a stand-in for DingTalk's API; no real tenant has been used. |

## Owns

- DingTalk's signature on a delivery and the id of that signature, which the caller takes once
- Reading a robot's message: the robot as the installation, the speaker's organization and `userId`, a mention in a group, a message written to the robot directly, and the `msgId` a message is taken once by
- The requests for the access token, the robot's identification, a message to a group, a message to one person, and the reading of DingTalk's answers
- The three credentials an installation keeps, and what an administrator enters in DingTalk's developer console

## Offers to others

`dingtalkConnector(botUserId?)` implements the [chat platform interface](../../platform/core/src/chat-platform.ts), with its optional members `authorize`, `authorized`, `bearerHeader`, `signatureId`, `tenant` and `origin`, and declares its credentials. Without a bot id it writes the configuration; the bot's id is the robot code identification confirmed, and every robot call names it.

| Supports | In this step |
| --- | --- |
| Bot identification | `identify` is true. A robot query that changes nothing answers only for the app's own robot code. |
| Replies visible to one speaker | `privateReplies` is true. It is the robot's own message to the speaker, in their conversation with the robot. |
| Direct messages | `directMessages` is true. A message written to the robot is read without a mention and answered to that person. |
| Showing task states | `states` is true. Each state is a message of its own. |
| Threads, editing an answer | No. A robot's plain message replies to no message and cannot be changed, so `threads` and `editAnswer` are false. |
| Links in an answer | No. DingTalk shows a link only inside Markdown or a card, which read the text of the answer as Markdown too, and it publishes no way to write that text as it is. `links` is false. |
| Files | DingTalk sends files after an upload of their own. The connector does not build them, so `files` is false. |

## Setting it up

An administrator creates the installation with an app name alone. The workspace answers with the [configuration](manifest.ts) to enter in the developer console, without the message receiving address yet: an internal app with the robot capability, HTTP mode and the receiving address, two permissions, the robot published and the app released. DingTalk shows three values, and the installation keeps each under its own id:

| Credential | In the console | Secret | Used for |
| --- | --- | --- | --- |
| `clientId` | Client ID (formerly AppKey) | no | The exchange for an access token, with the secret |
| `clientSecret` | Client Secret (formerly AppSecret) | yes | The exchange for an access token, and the signature of every delivery |
| `robotCode` | RobotCode | no | The robot every call sends as; the installation's id |

The RobotCode is entered once, as the credential `robotCode`: it is also the installation's id (`installationFrom`), so the receiving address appears as soon as it is entered, and a robot code another installation already has is refused. The installation receives once all three are there and the robot is identified. The [runbook](skills/admin-dingtalk/SKILL.md) walks an administrator's agent through it.

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| AP10.1 | The interface's additions for DingTalk, the connector, its contract tests and configuration | done against signed fixtures |
| AP10.2 | Registration, identity's use of the additions, signatures taken once (migration 268), the API test against a stand-in, the runbook | done on SQLite and PostgreSQL |
| AP10.3 | A run against a real tenant, and the answers to what is [open](DESIGN.md#open) | the owner's |
| AP10.4 | Stream mode, held in the workers, then the default | next; HTTP mode is accepted until then |

## Rules here

- Verify the signature, then take it, then read the body. A body is accepted only as the first one under its signature: DingTalk signs the time, not the body. A signature has one spelling, and its id is made of what it decodes to.
- The robot's organization (`chatbotCorpId`) is not signed either: identity pins the installation to the first one a verified post names.
- A delivery without the client secret's signature, or more than an hour from the server's clock, is refused.
- An organization (`chatbotCorpId`) and a `userId` select a link made at workspace sign-in. Nothing else DingTalk says about a person is read, and the reply address it offers with each message (`sessionWebhook`) is not kept.
- The Client Secret appears in one request, the exchange for an access token, and in the check of a signature. No request is built with the access token: the caller adds it in `x-acs-dingtalk-access-token`.
- DingTalk's API is written from its published pages, each named in the design. What a page does not say is under Open, not guessed in the code.
