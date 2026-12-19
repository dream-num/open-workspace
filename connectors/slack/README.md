# Slack

Slack delivers channel mentions and direct messages over Socket Mode or a signed HTTPS callback. The same installation handles both receiving and replying.

## Connect a workspace

In Admin → Connections → Chat platforms, choose Slack, copy the team ID from the Slack workspace URL and generate the configuration. New setups default to [Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/). Apply the generated manifest to the app, generate an app-level token with `connections:write`, install or reinstall the app and enter the app token and bot token in Admin. The worker needs outbound HTTPS and WSS. In callback mode enter the Signing Secret instead of the app-level token and verify the generated public HTTPS address.

Invite the bot to an internal channel and mention it, or open the app's Messages tab. Sign in through the private one-time link, allow replies and ask again. Each person uses their own workspace access. Answers that use workspace data or lack complete source information stay private until the person chooses to post them. Unlink in **My agents**. A private channel pairing is a separate opt-in for forwarding ordinary messages.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work package | AP8 in the [roadmap](../../docs/roadmap.md#agent-permissions) |
| Requirements | AGP-060, AGP-061, AGP-089 to AGP-091 |
| Read first | [Decision 0070](../../docs/decisions/0070-outside-agents-and-tools-in-places.md) |
| Depends on | `platform/core` for the interface and `platform/server-core` for the contract tests |
| Today | Slack registers its connector and Socket Mode worker with the server. Identity checks each delivery and records it once. The connector also builds requests for progress and replies and reads Slack's send results. A linked speaker's mention reaches their own Workspace Agent, whose progress appears in the thread, and an organization's weekly report posts to a channel as its service account. Its runbook for an administrator's agent, `skills/admin-slack`, is added to the server's skills as it starts (X9). BR2: a channel is added as a target from its Copy link or the browser's address of it, or found by name, through `conversations.info` and `conversations.list` (`conversations.ts`), for which the manifest asks `channels:read` and `groups:read`; a channel reached through the app can post, reply in threads, edit and receive mentions. A channel's incoming webhook is in `connectors/chat-webhooks`. |
## Owns

- Slack signature verification, installation-scoped delivery ids, the speaker's own team and user id, and the thread to reply to
- The request bodies for answers, progress and edits, and the Slack app manifest

## Offers to others

`slackConnector(botUserId)` implements the [chat platform interface](../../platform/core/src/chat-platform.ts). During setup, call it without a bot user id to generate the manifest and answer a signed challenge. Once Slack assigns the id, supply it so the connector can read mentions and recognize its own messages.

| Supports | In this step |
| --- | --- |
| Bot identification and replies visible to one speaker | `identify` and `privateReplies` are true. The connector builds `auth.test` and `chat.postEphemeral` requests. |
| Threads, editing an answer, showing task states | Yes. The connector builds requests for the original conversation and thread and displays the caller's task state text literally. |
| Links in an answer | `links` is true. Posts and edits display labeled HTTPS links after the answer text, in the order supplied. |
| Direct messages, files | The app receives `message.im` with `im:history` and replies in that conversation. Agent file replies remain unsupported. |

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| AP8.1 | Connector, shared contract tests and manifest | done against signed fixtures |
| AP8.2 | Register Slack for identity's installation capabilities and signed receiver | done against signed HTTP fixtures |
| AP8.3 | Bot identification, private account linking and Admin setup | implemented and tested with signed fixtures |
| AP8 integration | Delegated task handoff, Slack answers and scheduled work | done against signed fixtures and a stand-in of Slack's Web API: a linked speaker's mention runs their own agent with the real Copilot, its approval is decided on the workspace's private task page, the answer is posted in the thread, and the weekly report posts as the service account (`apps/api/src/chat-platform-slack.test.ts`, `chat-platform-schedules.test.ts`, both databases). A real Slack workspace has not been used: that run is the owner's |

## Rules here

- For HTTPS, verify the exact incoming body before reading an event or answering a challenge.
- A mention must identify a speaker on the installing team and come from a channel outside Slack Connect. Ignored deliveries carry fixed codes for logs and counters.
- A Slack team and user id select a link made at workspace sign-in. A Slack profile or role grants no access.
- The connector declares `botToken` and either `signingSecret` (HTTPS) or `appToken` (Socket Mode), all secret. The signing secret is an input to verification alone. The bot token is what requests are sent with, and the caller adds it when it sends.


**Forwarding-rule members (BR7).** An authorized source member can page through Slack’s user IDs when the installed app can read the saved internal channel. The workspace uses the existing channel permissions. A missing scope or an unconfirmed internal channel yields unknown membership. [Slack conversations.members](https://docs.slack.dev/reference/methods/conversations.members/)

**Forwarded file copies (BR3).** A channel target can receive an uploaded Drive file through Slack's staged upload API when both the sender and the organization authorize it. A fresh permission check precedes sharing. Older installations need the new `files:write` scope. The native two-engine qualification includes actual binary bytes and withdrawal during staging.

**Receive from a paired private channel.** In Admin → Chat platforms, an administrator can enable private channel messages for one Slack app. Reinstall its generated manifest in Slack, then invite the app to the named private channel. This profile adds `message.groups`, `groups:history` and `users:read`. The last scope supplies the original author's display name and the display names of people mentioned in that same private channel. The workspace verifies roster membership and team before using a name. A person reference inside a code span stays literal. [Slack message formatting](https://docs.slack.dev/messaging/formatting-message-text/). Mention and direct-message subscriptions work without this opt-in. [Slack private channel events](https://docs.slack.dev/reference/events/message.groups/) and [Slack user profiles](https://docs.slack.dev/reference/methods/users.info/).
