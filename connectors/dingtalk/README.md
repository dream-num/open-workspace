# DingTalk

DingTalk posts each message that mentions an internal app's robot, or is written to it, to an address of the workspace, and signs the time of the post with the app's Client Secret. The group, or the person, the message came from is where a reply belongs.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work package | AP10 in the [roadmap](../../docs/roadmap.md#agent-permissions) |
| Requirements | AGP-089 to AGP-091, with AGP-060 for the speaker; BRG-050 and BRG-051, and requirements-agent-permissions section 11 items 27 and 28 for a speaker HTTP mode does not prove |
| Read first | [Decision 0070](../../docs/decisions/0070-outside-agents-and-tools-in-places.md), [decision 0071](../../docs/decisions/0071-chat-bridges.md), [Feishu's connector](../feishu/README.md), which this one follows, and [Teams'](../teams/README.md) and [Google Chat's](../google-chat/README.md), whose speaker is not proved either |
| Depends on | `platform/core` for the interface and `platform/server-core` for the registry and the contract tests |
| Today | The connector registers the platform `dingtalk` with the server, with its runbook for an administrator's agent, `skills/admin-dingtalk`. Identity verifies deliveries through it, takes each signature with one delivery, pins the installation to the robot's organization, keeps a mention once, exchanges the Client ID and Secret for an access token, identifies the robot and sends the connector's requests. HTTP mode's speaker is declared unsigned (`speakerSigned: false`): a group's membership is asked of DingTalk before a hand-over, the speaker's agent confirms each change with them, and an answer with their data goes to them alone until they post it. Everything is exercised against signed fixtures and a stand-in for DingTalk's API; no real tenant has been used. |

## Owns

- DingTalk's signature on a delivery and the id of that signature, which the caller takes once
- Reading a robot's message: the robot as the installation, the speaker's organization and `userId`, a mention in a group, a message written to the robot directly, and the `msgId` a message is taken once by
- The requests for the access token, the robot's identification, a message to a group, a message to one person, and the reading of DingTalk's answers
- The three credentials an installation keeps, and what an administrator enters in DingTalk's developer console

## Offers to others

`dingtalkConnector(botUserId?)` implements the [chat platform interface](../../platform/core/src/chat-platform.ts), with its optional members `authorize`, `authorized`, `bearerHeader`, `signatureId`, `tenant`, `origins`, `exchangeOrigin`, `membership`, `member` and `ownConversation`, and declares its credentials. Without a bot id it writes the configuration; the bot's id is the robot code identification confirmed, and every robot call names it.

| Supports | In this step |
| --- | --- |
| Bot identification | `identify` is true. A robot query that changes nothing answers only for the app's own robot code. |
| Replies visible to one speaker | `privateReplies` is true. It is the robot's own message to the speaker, in their conversation with the robot. |
| Direct messages | `directMessages` is true. A message written to the robot is read without a mention and answered to that person. |
| Showing task states | `states` is true. Each state is a message of its own. |
| Threads, editing an answer | No. A robot's plain message replies to no message and cannot be changed, so `threads` and `editAnswer` are false. |
| Links in an answer | No. DingTalk shows a link only inside Markdown or a card, which read the text of the answer as Markdown too, and it publishes no way to write that text as it is. `links` is false. |
| Files | DingTalk sends files after an upload of their own. The connector does not build them, so `files` is false. |

HTTP mode's signature covers the time of a post and not its body, so it does not prove who wrote the message (`speakerSigned` is false). By the owner's answers of 2026-11-28 (requirements-agent-permissions, section 11, items 27 and 28; BRG-051), a mention in DingTalk may be read and answered, but every change the person's agent would make for it, and every read that sends their data out, waits for that person's own yes in the workspace; an answer that used their data goes to them alone, in the robot's message to them, the group saying only that it was answered privately, until they post it; and a speaker DingTalk does not list among the group's members makes nothing. A direct conversation with the robot is addressed by the speaker's own userId, so it is theirs and nothing is asked. Stream mode, over a connection the workers open, is the step that will prove the speaker.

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
| AP10.2b | Main's mechanism for a speaker the message does not prove: `speakerSigned: false`, the group's membership asked before a hand-over, confirmations, the answer kept private until posted, and the API test of a forged body on SQLite and PostgreSQL | done |
| AP10.3 | A run against a real tenant, and the answers to what is [open](DESIGN.md#open) | the owner's |
| AP10.4 | Stream mode, held in the workers, then the default | next; HTTP mode is accepted until then |

## Rules here

- Verify the signature, then take it, then read the body. A body is accepted only as the first one under its signature: DingTalk signs the time, not the body. A signature has one spelling, and its id is made of what it decodes to.
- The robot's organization (`chatbotCorpId`) is not signed either: identity pins the installation to the first one a verified post names.
- Who spoke is not signed either (`speakerSigned: false`). A speaker counts as a member of a group only when DingTalk lists them among its members; any other answer hands nothing over.
- A delivery without the client secret's signature, or more than an hour from the server's clock, is refused.
- An organization (`chatbotCorpId`) and a `userId` select a link made at workspace sign-in. Nothing else DingTalk says about a person is read, and the reply address it offers with each message (`sessionWebhook`) is not kept.
- The Client Secret appears in one request, the exchange for an access token, and in the check of a signature. No request is built with the access token: the caller adds it in `x-acs-dingtalk-access-token`.
- DingTalk's API is written from its published pages, each named in the design. What a page does not say is under Open, not guessed in the code.
