# Slack connector design

## Shape

The [package entry](index.ts) can build the manifest and read setup challenges before Slack assigns a bot user id. It needs the id to read a mention. Every operation returns data synchronously. The connector declares two credentials, `signingSecret` and `botToken`, both secret, and that requests are sent with the bot token, which is itself the bearer. The caller keeps them under those ids, hands them to `verify`, supplies its clock, claims delivery ids and sends requests with the bot token.

## Contracts

`@open-workspace/core/chat-platform` defines the delivery, speaker, mention, reply inputs, requests, send results and manifest options with their JSON Schemas. The [contract kit](../../platform/server-core/src/testing/chat-platform.ts) lives in server-core because connectors may depend on that package and its testing entries already use Node's test runner. The connector supplies signed fixtures to `@open-workspace/server-core/chat-platform/testing`. Core's exported interface stays independent of Node.

## Receiving a delivery

With [Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/), the worker exchanges the app token for a temporary WSS URL at `apps.connections.open`. It checks the app ID from the hello against each event and checks the team's installation. The bot token is used for Web API calls. Only the active worker may pass these frames to the receiver. Acknowledgement follows the transaction that claims the delivery. A disconnect reopens with a fresh URL.

For HTTPS, first call `verify(delivery, secret, now)`. The [signature check](signature.ts) uses Slack's v0 HMAC on the timestamp and exact incoming string encoded as UTF-8. The supplied Unix clock is in milliseconds. The five-minute window includes both boundaries. Headers are a plain name-to-value record. Lookup ignores case and requires exactly one value for each signing header. [Slack request verification](https://docs.slack.dev/authentication/verifying-requests-from-slack/).

Only after verification may the caller use `deliveryId` and `read`. A URL challenge has no delivery id. For event callbacks, Slack retries carry the original `event_id`. Identity claims that id per installation and commits the delivery and its mention event before acknowledgment (CHAT-091, AGP-089).

For an app mention, the envelope's `team_id` identifies the installation. The speaker's `workspace` comes from `event.user_team`, the author's own team, and `event.user` identifies the person there. If the teams differ or the envelope sets `is_ext_shared_channel` to true, the reader returns `outside_installation`. [Slack's Enterprise Events API field definitions](https://docs.slack.dev/enterprise/developing-for-enterprise-orgs/#the-events-api) and [event envelope](https://docs.slack.dev/apis/events-api/#callback-field-overview).

Slack makes `user_team` optional and omits it in its ordinary mention examples. A mention without it, in a channel the envelope does not mark as shared with another organization, is taken as the installing team's: such a channel holds only that team's people, and a shared one is refused before the speaker is read. A `user_team` that is present and empty is `incomplete`. [Slack app mention examples](https://docs.slack.dev/reference/events/app_mention/), [app mention fields](https://docs.slack.dev/tools/node-slack-sdk/reference/web-api/interfaces/AppMentionEvent/#user_team) and [the decision](https://github.com/dream-num/open-workspace/issues/455).

The conversation comes from `event.channel`. The parent thread is `event.thread_ts` when present and the message's own `event.ts` otherwise. In both cases `sentAt` comes from `event.ts`, converted from decimal Unix seconds to whole milliseconds by discarding sub-millisecond digits. The [reader](receive.ts) reports ignored deliveries with fixed codes for logs and counters.

## Requests to send

Every request goes to `https://slack.com`, which the connector declares as its `origin`; identity's sender refuses a request to any other before it adds the bot token.

`identify()` builds an `auth.test` request. On a successful bot response, `identified` returns `user_id` as `botUserId`. A successful user-token response without `bot_id` yields `unknown`. [Slack auth.test](https://docs.slack.dev/reference/methods/auth.test/).

`private(target, speaker, text)` builds a `chat.postEphemeral` request addressed to the speaker in the original channel, even before a thread exists. In a direct conversation it sends a regular message there. It uses the same literal text and escaped fallback as a public reply. Slack returns `message_ts` for an ephemeral post. [Slack chat.postEphemeral](https://docs.slack.dev/reference/methods/chat.postEphemeral/).

`answer` and `state` put the answer in a literal `text` element of a `rich_text` block and escape Slack control characters in the top-level fallback for notifications and screen readers. Both set `parse: "none"` and `link_names: false` to suppress automatic links and mentions, and the initial post also disables link and media unfurls. [Slack formatting](https://docs.slack.dev/messaging/formatting-message-text/) and [rich text elements](https://docs.slack.dev/reference/block-kit/blocks/rich-text-block/).

For an answer with explicit links, Slack appends each HTTPS address as a `link` element in the same `rich_text_section`, on its own line. Its `text` field holds the literal label, which also appears in the escaped plain fallback. An invalid address refuses the whole answer before the connector builds a request. [Slack Block Kit link element](https://docs.slack.dev/reference/block-kit/block-elements/link-element/).

`answer` and `state` build a JSON POST to `chat.postMessage`. When given the id of the earlier message, they build a `chat.update` request with that id as `ts`. Direct messages use their original one-to-one conversation without a thread timestamp. File replies yield a typed unsupported result. Each request declares bearer authorization. Its headers carry only the content type. The sender reads the installation's bot token from its secret reference at send time. The connector's `sent` reads the HTTP status and response body. A success returns Slack's `ts` as `message` for the next edit. Refusals map to `rate_limited`, `not_in_conversation`, `revoked` or `unknown`. [Posting a message](https://docs.slack.dev/reference/methods/chat.postMessage/) and [updating a message](https://docs.slack.dev/reference/methods/chat.update/).

HTTP 429 takes precedence over the body. For a 2xx refusal (`ok: false`), the connector maps the documented error name to a fixed reason. [Slack post errors](https://docs.slack.dev/reference/methods/chat.postMessage/#errors) and [update errors](https://docs.slack.dev/reference/methods/chat.update/#errors).

| Slack response | Connector reason |
| --- | --- |
| HTTP 429, `ratelimited`, `rate_limited` | `rate_limited` |
| `not_in_channel`, `user_not_in_channel`, `channel_not_found` | `not_in_conversation` |
| `token_revoked`, `invalid_auth`, `account_inactive`, `not_authed`, `token_expired` | `revoked` |
| Any other non-2xx status, unknown error, malformed body or success without a valid `ts` | `unknown` |

## Setting up the app

`manifest({ appName, requestUrl })` sets the full request URL for HTTPS or enables Socket Mode. Both profiles enable the Messages tab, `app_mention` and `message.im`. Reinstall the app when adding `im:history` to an existing installation. [Slack app manifest reference](https://docs.slack.dev/reference/app-manifest/).

## Settled

The lead settled response handling, bearer authorization and the meaning of the support flags in the [AP8 issue decision](https://github.com/dream-num/open-workspace/issues/455#issuecomment-7183011595).

The installation scopes the delivery claim, and the speaker's own team scopes account linking. The caller resolves task state text in the applicable language and passes `{ state, text }`. Slack presents `text` literally on both posts and edits. [AP8 review decision](https://github.com/dream-num/open-workspace/issues/455#issuecomment-7183400213).

## Open

A live Slack installation still needs to confirm the generated request URL and the envelopes Slack sends for ordinary mentions, retries and Slack Connect channels. The receiver has been exercised with signed fixtures.

### File copies in a forwarded conversation

A target reached by the installed Slack app can also receive an explicitly selected Drive upload. Its setup requests `files:write`. Existing installations require the updated scopes on Slack. The connector requests a private slot, checks the returned file id and HTTPS upload origin, sends the approved bytes without a bearer on the signed upload URL, and shares the staged files together in one channel message. The sender checks content length, SHA-256, source access and the current target/organization policy. A revoked selection leaves a staged file unshared. An incoming webhook carries links only. [Request an upload slot](https://docs.slack.dev/reference/methods/files.getUploadURLExternal/) · [Complete the upload](https://docs.slack.dev/reference/methods/files.completeUploadExternal/)

### Private Slack channel messages

For the optional receiving profile, the signed event identifies the team, private channel, author and native message timestamp. A thread reply also has its root’s exact Slack timestamp. The workspace checks the saved app can still see the private channel of that team, resolves the current active human through `users.info`, and checks the paginated channel roster at the final native send. A shared, archived or unknown channel, foreign user, missing membership, bot or attachment cannot become an incoming post. Slack throttling and temporary server failures leave delivery eligible to retry. [Slack conversation membership](https://docs.slack.dev/reference/methods/conversations.members/).

Outgoing replies supply the paired root in Slack’s `thread_ts` field. Both endpoints check the current parent and audience before sending. Incoming replies wait for the parent’s native receipt. [Slack thread messages](https://docs.slack.dev/reference/methods/chat.postMessage/).

Paired private-channel posts carry a random `block_id` on their rich text block. The worker checkpoints the marker before posting. On an ambiguous response it reads [channel history](https://docs.slack.dev/reference/methods/conversations.history/) or [the paired thread](https://docs.slack.dev/reference/methods/conversations.replies/) with the current bot token. A receipt must belong to that bot, marker and thread. The bounded lookup may retry as Slack makes the message visible. It never retries an ambiguous write.

A signed [message edit](https://docs.slack.dev/reference/events/message/message_changed/) names the original author, timestamp and revision. A [removal](https://docs.slack.dev/reference/events/message/message_deleted/) identifies the original by its timestamp. Only a paired, Slack-authored Chat message can change. A revision received before its original waits for its receipt. Chat orders edits by Slack microseconds and keeps a removal terminal.

For an accepted native copy, [chat.update](https://docs.slack.dev/reference/methods/chat.update/) and [chat.delete](https://docs.slack.dev/reference/methods/chat.delete/) address its stored channel and timestamp. Slack restricts these operations to messages the bot can change. A repeated deletion may report that the addressed message is already gone.
