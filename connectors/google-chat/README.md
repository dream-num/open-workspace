# Google Chat

Google Chat delivers each interaction event for a Chat app to its HTTP endpoint, with a token Google Chat's own service account signs. The event names the space, the thread and the message. The app is a Chat app that is not a Google Workspace add-on, configured in the company's own Google Cloud project, and it answers with the Chat API as itself, with a service account of the same project.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work package | BR5 in the [roadmap](../../docs/roadmap.md) |
| Requirements | BRG-050, BRG-051 ([chat bridges](../../docs/requirements-chat-bridges.md)), AGP-089 to AGP-091, with AGP-060 for the speaker |
| Read first | [Decision 0070](../../docs/decisions/0070-outside-agents-and-tools-in-places.md), [decision 0071](../../docs/decisions/0071-chat-bridges.md), [Feishu's connector](../feishu/README.md), which this one follows |
| Depends on | `platform/core` for the interface and `platform/server-core` for the registry and the contract tests |
| Today | The connector registers the platform `googlechat` with the server. Identity reads the certificates Google Chat's issuer publishes through it, verifies each event's token, keeps a mention once, asks the space whether the speaker is a member, names the app `users/app`, exchanges the service account's signed assertion with Google for the Chat API's bearer and sends the connector's requests. A mention's changes and open-world reads wait for its person's yes, and an answer that used their data reaches them alone until they post it (section 11 items 27 and 28). Everything is exercised against tokens signed with a key made for the tests and stand-ins for Google's certificates, token endpoint and Chat API; no real Google Workspace has been used. |

## Owns

- The certificates of `chat@system.gserviceaccount.com`, and the check of the token on an event against them, with everything Google's verification samples check
- Reading an interaction event: the project as the installation, the speaker by their Google user id in their Google Workspace domain, a mention of the app in a space or group chat, a direct message, and the id a message is taken once by
- The service account's assertion for its bearer, a private message, an answer, a state and their updates in the Chat API, the membership of the speaker, and the reading of Google's answers
- The five credentials an installation keeps, and what an administrator sets up in the Google Cloud console

## Offers to others

`googleChatConnector()` implements the [chat platform interface](../../platform/core/src/chat-platform.ts), with its optional members `signingKeys`, `keyKnown`, `bot`, `membership`, `member`, `authorize` and `authorized`, and declares its credentials.

| Supports | In this step |
| --- | --- |
| Bot identification | `identify` is true and needs no lookup: the app is `users/app`, Google's alias for the calling app (`bot`). Entering the credentials still exchanges them once, which proves the key. |
| Replies visible to one speaker | `privateReplies` is true. It is a message in the space (and, in a named space, the thread) where they asked, with `privateMessageViewer` naming them: only they and the app see it. Where Google refuses it, the thread is told in Google Chat's words to write to the app directly, without the link. |
| Threads, editing an answer, showing task states | Yes. In a named space an answer or a state replies in the thread of the message that asked; in a direct message or a group chat, where the Chat API takes no thread, it is a message of its own. A later state updates that message. |
| Direct messages | `directMessages` is true. In a direct message with the app every message is for it, without a mention. |
| Links in an answer | `links` is true. Each HTTPS link is a button of its own under the text, labelled as written. |
| Files | Google Chat takes files from an app through a media upload. The connector does not build it, so `files` is false. |

Only the company's own people are served: a person must be of the installation's Google Workspace domain, and a space that admits people from outside the company (`externalUserAllowed`) is refused whole, as Slack's connector refuses Slack Connect. Every message says it is written in Chat's own syntax (`markupSyntax`), so a new app's Markdown default cannot make a disguised link.

The token on an event does not cover its body, so it does not prove who wrote the message (`speakerSigned` is false). By the owner's answers of 2026-11-28 (requirements-agent-permissions, section 11 items 27 and 28), a mention in Google Chat may be read and answered, but every change the person's agent would make for it, and every read that sends their data out, waits for that person's own yes in the workspace, showing what the call would be made with; a speaker Google Chat does not place in the space makes nothing; and an answer that used the person's data goes to them alone, in a message only they see in the space and on their task page, while the thread shows only that it was answered privately, until they post it with "Post to the conversation" (`identity.platform.task.post`).

An incoming webhook uses the shared send-only target. For ordinary private-space messages, the administrator enables the event reader and adds the Chat app's target. The OWS space manager consents to the pairing. The worker reads Google Chat events from that point and verifies the source message and its author before showing it in Chat. Employees with access can select the paired source when building a Flow. [Setup and permissions](skills/admin-google-chat/SKILL.md#ordinary-messages-from-one-private-space)

## Setting it up

An administrator creates the installation with an app name alone. The workspace answers with the [configuration](manifest.ts): the Chat API's configuration to enter, not built as a Google Workspace add-on, with **Project Number** as the authentication audience, the service account to create, and where each credential is read. Once the project number is entered, the configuration names the request address as the HTTP endpoint. The installation keeps five values, each under its own id:

| Credential | Where it is read | Secret | Used for |
| --- | --- | --- | --- |
| `projectNumber` | Google Cloud console, IAM & Admin › Settings | no | The token's audience, and the installation's id |
| `serviceAccountEmail` | The service account's address | no | The assertion exchanged for a bearer |
| `privateKey` | The service account's JSON key file, pasted whole (or its PEM) | yes | Signing that assertion, and nothing else |
| `customerId` | Google Admin console, Account › Account settings | no | Refusing a space of another Google Workspace customer |
| `domainId` | The `domainId` Google Chat gives the company's people; where an administrator reads it is [open](DESIGN.md#open) | no | Refusing a person of another domain, in a space or a direct message |

The project number is entered once, as the credential `projectNumber`: it is also the installation's id (`installationFrom`), so the request address appears as soon as it is entered. The installation is active once all five are there and Google has issued a bearer for the service account.

An administrator's agent sets it up by the runbook [`admin-google-chat`](skills/admin-google-chat/SKILL.md), which the connector adds to the server's skills as it starts (X9): the project number, the service account's address, the customer ID and the domain ID may pass through the conversation, the key only through Admin.

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| BR5.1 | The interface's additions from PR #512 (published keys, a bot named by a credential, an unsigned speaker and its membership), the connector, its contract tests with tokens signed by a test key | done |
| BR5.2 | Registration, the Admin labels, the runbook, AGP-AT-09 and the forged body through the composed server against stand-ins for Google | done on SQLite and PostgreSQL |
| BR5.2a | #512's reviewed mechanism merged in: `speakerSigned` required, open-world reads asked, the asked call's input shown, the answer with a person's data kept for them (items 27 and 28); the membership held to the speaker's own; the private-first answer through the composed server ([test](../../apps/api/src/chat-platform-google-chat-runs.test.ts)) | done on SQLite and PostgreSQL |
| BR5.3 | A space's incoming webhook as a send-only target | Covered by [the shared Chat targets](../../apps/api/src/chat-targets.test.ts). |
| BR5.4 | Private spaces through authenticated Chat API events and the existing Chat/Flow pairing | [Worker and permission tests](../../apps/api/src/chat-google-private-events.test.ts). The administrator checks a live Google tenant in Admin. |
| BR5.5 | A run against a real Google Workspace, and the answers to what is [open](DESIGN.md#open) | the owner's |

## Rules here

- Verify the token on the exact event before reading it. A delivery is taken only when every check holds, and none of them can be turned off.
- Requests that carry the bearer go to `chat.googleapis.com` alone (`origins`), and the assertion to `oauth2.googleapis.com` alone (`exchangeOrigin`). Nothing is sent to an address an event names: spaces, threads and messages are resource names, checked before a path is built from them.
- The speaker's statement is not signed with the message: changes wait for the person's own yes, and the speaker must be a member of the space. Nothing here relaxes that.
- The speaker's Google user id and domain select a link made at workspace sign-in. Nothing else Google Chat says about a person is read.
- The private key signs one assertion and is never sent; no request is built with it.
- Google's API is written from its published pages, each named in the design. What a page does not say is under Open, not guessed in the code.
