# Chat webhooks: technical design

## Shape

A webhook is the simplest connection a chat platform offers (BRG-001): an address made for one conversation, to which whoever holds it posts. There is no app, no bot identity and nothing to receive, so a target reached through one can only send (BRG-003). Each platform's webhook is a `ChatWebhook` (`platform/core/src/chat-platform-targets.ts`), registered with the chat platform registry beside the apps' connectors, so that a platform has a webhook whether or not its app connector is installed. Teams, Google Chat and Discord have their webhooks here before their apps (BR4 to BR6) are on the main line.

## The address

`check` takes an address only on the platform's fixed HTTPS host (a pattern for Teams, whose hosts carry a region), on the default port, without a user, password or fragment, with the platform's own path and query. Anything else is refused with a reason that does not repeat the address. The guarded transport the identity module sends with adds what holds for every outside request: public addresses only, no redirect followed, bodies bounded.

## The post

| Platform | Body | Reading the answer |
| --- | --- | --- |
| Slack | `{ text, unfurl_links: false, unfurl_media: false }`, `&`, `<`, `>` escaped so that nothing mentions a channel or forms a link | 200 `ok`; the error word otherwise (`no_service`, `channel_is_archived`, `action_prohibited`, `invalid_token`, …) |
| Teams | `{ type: "message", attachments: [Adaptive Card 1.2 with one wrapped TextBlock] }`, as the Workflows template takes it | 202; 404 for a removed or turned off flow, 401 or 403 for a wrong signature |
| Google Chat | `{ text }` | 200 with the message; a `google.rpc.Status` with its HTTP code |
| Discord | `{ content, allowed_mentions: { parse: [] } }` to the address with `wait=true` | 200 with the message; 404 Unknown Webhook, 401 for a wrong token, 403 missing permission |
| Feishu, Lark | `{ msg_type: "text", content: { text } }`, with `timestamp` in seconds and `sign`, Base64 of HMAC-SHA256 keyed with `<timestamp>\n<secret>` over nothing, where a signing secret is kept | 200 with `code` 0; 19021 signature refused, 19022 address not allowed, 19024 keyword missing, 11232 rate, 19001 webhook gone |

A text longer than the platform takes is cut at a whole character and ends with an ellipsis (BRG-053); splitting and a link back are the sender's choice in BR3.

## Limits

Each webhook declares the posts its platform takes per span of time, from its documentation: Slack one a second; Teams four a second; Google Chat one a second per space; Discord five in two seconds and thirty a minute per channel; Feishu and Lark five a second and a hundred a minute. The identity module's sender counts posts per target and waits within them.

## Open

- Each platform's error words were taken from its documentation and community answers of 2026-11-28; a run against a real webhook of each is the owner's. Feishu's documentation names the signature and keyword errors; 19001 for a removed bot is from its answers in practice.
- Teams' Workflows webhooks of government clouds (`logic.azure.us`) are not taken: no requirement names them.
