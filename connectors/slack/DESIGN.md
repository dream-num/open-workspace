# Slack connector design

## Shape

The [package entry](index.ts) takes the installation's bot user id. Every operation returns data synchronously. The caller reads the signing secret from its reference, supplies its clock, claims delivery ids and sends requests with the installation's bot token.

## Contracts

`@open-workspace/core/chat-platform` defines the delivery, speaker, mention, reply inputs, requests, send results and manifest options with their JSON Schemas. The [contract kit](../../platform/server-core/src/testing/chat-platform.ts) lives in server-core because connectors may depend on that package and its testing entries already use Node's test runner. The connector supplies signed fixtures to `@open-workspace/server-core/chat-platform/testing`. Core's exported interface stays independent of Node.

## Receiving a delivery

First call `verify(delivery, secret, now)`. The [signature check](signature.ts) uses Slack's v0 HMAC on the timestamp and exact incoming string encoded as UTF-8. The supplied Unix clock is in milliseconds. The five-minute window includes both boundaries. Headers are a plain name-to-value record. Lookup ignores case and requires exactly one value for each signing header. [Slack request verification](https://docs.slack.dev/authentication/verifying-requests-from-slack/).

Only after verification may the caller use `deliveryId` and `read`. A URL challenge has no delivery id. For event callbacks, Slack retries carry the original `event_id`. The future receiver must durably claim that id per installation before acknowledgment (CHAT-091, AGP-089).

For an app mention, `team_id` and `event.user` identify the speaker in Slack. The conversation comes from `event.channel`. The parent thread is `event.thread_ts` when present and the message's own `event.ts` otherwise. In both cases `sentAt` comes from `event.ts`, converted from decimal Unix seconds to whole milliseconds by discarding sub-millisecond digits. The [reader](receive.ts) ignores bots, edits and other event types. [Slack app mention events](https://docs.slack.dev/reference/events/app_mention/).

## Requests to send

Both methods put the answer in a literal `text` element of a `rich_text` block and escape Slack control characters in the top-level fallback for notifications and screen readers. Both set `parse: "none"` and `link_names: false` to suppress automatic links and mentions, and the initial post also disables link and media unfurls. [Slack formatting](https://docs.slack.dev/messaging/formatting-message-text/) and [rich text elements](https://docs.slack.dev/reference/block-kit/blocks/rich-text-block/).

`answer` and `state` build a JSON POST to `chat.postMessage`. When given the id of the earlier message, they build a `chat.update` request with that id as `ts`. Direct messages and file replies yield a typed unsupported result. Each request declares bearer authorization. Its headers carry only the content type. The sender reads the installation's bot token from its secret reference at send time. The connector's `sent` reads the HTTP status and response body. A success returns Slack's `ts` as `message` for the next edit. Refusals map to `rate_limited`, `not_in_conversation`, `revoked` or `unknown`. [Posting a message](https://docs.slack.dev/reference/methods/chat.postMessage/) and [updating a message](https://docs.slack.dev/reference/methods/chat.update/).

HTTP 429 takes precedence over the body. For a 2xx refusal (`ok: false`), the connector maps the documented error name to a fixed reason. [Slack post errors](https://docs.slack.dev/reference/methods/chat.postMessage/#errors) and [update errors](https://docs.slack.dev/reference/methods/chat.update/#errors).

| Slack response | Connector reason |
| --- | --- |
| HTTP 429, `ratelimited`, `rate_limited` | `rate_limited` |
| `not_in_channel`, `channel_not_found` | `not_in_conversation` |
| `token_revoked`, `invalid_auth`, `account_inactive`, `not_authed`, `token_expired` | `revoked` |
| Any other non-2xx status, unknown error, malformed body or success without a valid `ts` | `unknown` |

## Setting up the app

`manifest({ appName, requestUrl })` uses the caller's full public HTTPS URL verbatim. It configures the bot user, the `app_mention` subscription and the two scopes `app_mentions:read` and `chat:write`. [Slack app manifest reference](https://docs.slack.dev/reference/app-manifest/).

## Settled

The lead settled response handling, bearer authorization and the meaning of the support flags in the [AP8 issue decision](https://github.com/dream-num/open-workspace/issues/455#issuecomment-7183011595).

## Open

- In a Slack Connect shared channel, should the speaker's `workspace` identify the installing team or the speaker's own team, or should the connector ignore outside speakers? It currently uses the envelope's `team_id`. [AP8 question on shared channels](https://github.com/dream-num/open-workspace/issues/455#issuecomment-7183213618).
- Should the caller supply localized task state text or should the connector supply it from a message catalog? The connector currently sends the bare state word, such as `queued` or `running`. [AP8 question on state text](https://github.com/dream-num/open-workspace/issues/455#issuecomment-7183213618).

A live Slack installation can verify the full request URL and exercise delivery once the HTTP receiver and sender exist.
