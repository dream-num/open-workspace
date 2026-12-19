# Feishu connector design

## Shape

The [package entry](index.ts) returns one connector for a platform id, `feishu` or `lark`. Every operation returns data synchronously, as [Slack's](../slack/DESIGN.md) does: the caller reads the secrets from their references, supplies its clock, claims delivery ids and sends the requests. The [server entry](server.ts) only registers the two platforms.

Feishu differs from Slack in three ways, and each is an optional member of the [interface](../../platform/core/src/chat-platform.ts) that Slack does not have:

| Feishu | The interface |
| --- | --- |
| Encrypts the HTTPS callback body | `open(delivery, credentials)` returns the plain delivery after `verify`. `deliveryId`, `read` and the registry's `installation` take what it returns. |
| Issues a bearer for the app's id and secret, valid for two hours | `authorize(credentials)` builds the exchange and `authorized(response)` reads it. The caller keeps the bearer until shortly before it ends. |
| Answers an updated card without naming the message | `sent(response, request)` is also given the request, and reads the id from the address the connector built. |

## Sources

Feishu's API is written here from its published pages and not from memory. Each page was read in its Markdown form, which is the page's address with `.md` appended. The pages are in Chinese; Lark publishes the same pages under `open.larksuite.com`.

| Page | Used for |
| --- | --- |
| [Event overview](https://open.feishu.cn/document/server-docs/event-subscription-guide/overview) | The 2.0 envelope and its header, answering 200 within three seconds, the retries, `event_id` as an event's identity |
| [Send events to the developer's server](https://open.feishu.cn/document/event-subscription-guide/event-subscriptions/event-subscription-configure-/choose-a-subscription-mode/send-notifications-to-developers-server) | The check of the request address, its answer within one second, where the address and the two keys are in the console, the encryption steps |
| [Add events](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/subscription-event-case) | Subscribing as the app, and that a version must be released |
| [Receive events](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/encrypt-key-encryption-configuration-case) | The signature and its three headers, the Verification Token, decryption, and the example the tests decrypt |
| [Receive message](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive) | `im.message.receive_v1`, its fields, its scopes, taking a message once by `message_id` |
| [Content of a received message](https://open.feishu.cn/document/server-docs/im-v1/message-content-description/message_content) | The text of a `text` and of a `post` message, and the mention keys |
| [Send message](https://open.feishu.cn/document/server-docs/im-v1/message/create), [on Lark](https://open.larksuite.com/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create) | `im/v1/messages`, `receive_id_type`, its answer and its refusals; Lark's host |
| [Content of a sent message](https://open.feishu.cn/document/server-docs/im-v1/message-content-description/create_json) | That a `text` message reads markup and offers no way to write it literally, which is why none is sent |
| [Reply to a message](https://open.feishu.cn/document/server-docs/im-v1/message/reply) | `im/v1/messages/:message_id/reply`, and that a reply to a message in a topic stays in the topic |
| [Update a sent card](https://open.feishu.cn/document/server-docs/im-v1/message-card/patch) | `PATCH im/v1/messages/:message_id`, `update_multi`, the empty answer, fourteen days |
| [Edit a message](https://open.feishu.cn/document/server-docs/im-v1/message/update) | Read and not used: text can be edited twenty times, within a time the tenant's administrator sets |
| [A card only some people see](https://open.feishu.cn/document/server-docs/im-v1/message-card/send-message-cards-that-are-only-visible-to-certain-people) | Read and not used, see Open |
| [Cards of a message](https://open.feishu.cn/document/server-docs/im-v1/message-card/overview), [card JSON 1.0](https://open.larksuite.com/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/card-json-structure) | The card's `config` and `elements`, and a `div` with `plain_text` |
| [Rich text in a card](https://open.feishu.cn/document/feishu-cards/card-components/content-components/rich-text), [plain text in a card](https://open.feishu.cn/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/card-json-v2-components/content-components/plain-text) | A link whose address is a field (`href.urlVal`), the numbered entities that write a character literally, `plain_text` beside `lark_md` |
| [Tenant access token of a custom app](https://open.feishu.cn/document/server-docs/authentication-management/access-token/tenant_access_token_internal), [access tokens](https://open.feishu.cn/document/server-docs/api-call-guide/calling-process/get-access-token) | The exchange, `expire` in seconds, the two hours, `Authorization: Bearer` |
| [Bot information](https://open.feishu.cn/document/client-docs/bot-v3/obtain-bot-info) | `bot/v3/info` and the bot's `open_id` |
| [Common error codes](https://open.feishu.cn/document/server-docs/api-call-guide/generic-error-code), [rate limits](https://open.feishu.cn/document/server-docs/api-call-guide/frequency-control) | The refusals mapped below, HTTP 429 and `99991400` |
| [API scopes](https://open.feishu.cn/document/server-docs/application-scope/introduction) | Where scopes are requested, and that the console imports them in bulk |
| [Topics](https://open.feishu.cn/document/im-v1/message/thread-introduction) | What a topic is, for the reply |

## Credentials

Feishu issues four values for one app. The connector [declares](index.ts) each as a credential of its own, in the order the console shows them, and the caller keeps them under these ids and hands them back by id:

| Id | Secret | Read by |
| --- | --- | --- |
| `appId` | no | `authorize` |
| `appSecret` | yes | `authorize`, and nothing else |
| `verificationToken` | yes | `verify`, for the check of the address |
| `encryptKey` | yes | `verify` and `open` |

`sendsWith` names `appId` and `appSecret`: a change to either identifies the bot again, and when Feishu refuses the exchange it is the app secret that is forgotten. A value is taken exactly as it was entered. While one that a step needs is missing, that step verifies nothing, opens nothing or builds no exchange.

`installationFrom` names `appId`: the App ID is entered once, as this credential, and it is also the installation's id, which the request address contains and every event's header names. Until it is entered the installation has no address and its configuration is written without `request_url`.

## Long connection

The worker sends the app ID and secret to the service's `/callback/ws/endpoint` and opens its temporary WSS URL. It uses the [official protocol](https://github.com/larksuite/oapi-sdk-go/blob/v3_main/ws/client.go) with binary Protobuf frames, a heartbeat, bounded reassembly and a response carrying the original sequence and log IDs. The connection lease owns retries. Only the current worker may submit a plain event. The receiver checks installation, tenant, speaker and delivery ID before acknowledging it. HTTPS requests cannot take this path.

## Receiving an HTTPS delivery

**An event is signed.** `verify(delivery, credentials, now)` computes the SHA-256 of the timestamp, the nonce, the Encrypt Key and the body as it arrived, in that order, and compares it in constant time with `X-Lark-Signature`, read as hexadecimal in either case. Header names are matched without regard to case, and each must occur once. Feishu signs only where an Encrypt Key is set, so the connector requires one: an unsigned event is refused whether or not its body opens (AGP-089).

**The window.** The timestamp of `X-Lark-Request-Timestamp` must lie within five minutes of the caller's clock, both boundaries included. Feishu's pages publish no tolerance and no unit. Five minutes is [Slack's](https://docs.slack.dev/authentication/verifying-requests-from-slack/), which the workspace's other signed callbacks use; a value of eleven digits or more is read as milliseconds and a shorter one as seconds.

**The check of the address is not signed.** Feishu's page says the signature covers events "excluding the check of the request address". With an Encrypt Key that request is `{"encrypt": …}` alone, and decrypted it is `{"challenge", "token", "type": "url_verification"}`. A delivery without any of the three signature headers verifies only when the Encrypt Key opens it to that type and its `token` equals the Verification Token, compared in constant time. It carries no time, so a copy of it verifies again; answering it again only repeats a value Feishu already knows. Sent in the clear it proves nothing and is refused.

**Opening.** [`open`](encryption.ts) decrypts with AES-256-CBC: the key is the SHA-256 of the Encrypt Key, the first 16 bytes of the decoded base64 are the IV, and the padding is PKCS #7. CBC does not authenticate, so the plain text is accepted only when it is a JSON object, and a body that another key happens to unpad is refused. A signed body without `encrypt` is already plain and is returned as it arrived. The tests decrypt the example on Feishu's page.

**Reading.** [`read`](receive.ts) takes the opened delivery.

| Field | From |
| --- | --- |
| `installation` | `header.app_id`, the app the event was sent to, which is the App ID the developer console shows |
| `speaker.platform` | `feishu` or `lark`, the platform the installation was made for |
| `speaker.workspace` | `event.sender.tenant_key`, the speaker's own tenant |
| `speaker.user` | `event.sender.sender_id.open_id` |
| `conversation` | `event.message.chat_id` |
| `thread` | `event.message.message_id`: an answer is a reply to the message that asked |
| `deliveryId` | `event.message.message_id` |
| `sentAt` | `event.message.create_time`, already in milliseconds |
| `text` | The `text` of a `text` message, or the title and lines of a `post` message, with each mention key (`@_user_1`) replaced by `@` and the name Feishu gives for it, the longest key first |

A message with `chat_type` `p2p` is written to the bot and needs no mention. In a `group` the message is a mention only when `mentions` names the bot's `open_id`. The installation is the app, and the tenant it runs in is the event's `header.tenant_key`. A speaker whose own tenant is not that one reads as `outside_installation`, as a Slack speaker from another team does. A sender whose `sender_type` is not `user`, or who is the bot, reads as `from_a_bot`. Another event type, an event of the older schema and a message that is neither text nor rich text read as `not_a_mention`. The user id inside the tenant (`user_id`), the name, and everything else Feishu says about the sender are not read (AGP-060).

**Taking a delivery once.** Feishu sends an event again after 15 seconds, 5 minutes, 1 hour and 6 hours until it is answered with 200 within three seconds, and its page on this event says that a message can arrive twice and is to be told apart by `message_id`, not by `event_id`. So a message event's delivery id is its `message_id`, and every other event's is its `event_id`. One message under two events is one mention.

## Requests to send

Every address is under the platform's host: `https://open.feishu.cn` or `https://open.larksuite.com`, which the connector declares as its `origin`; identity's sender refuses a request to any other before it asks for or adds the tenant access token.

**The bearer.** `authorize(credentials)` builds `POST /open-apis/auth/v3/tenant_access_token/internal` with `app_id` and `app_secret` in its body, from the credentials `appId` and `appSecret`. It is the only request with a secret in it, it presents no bearer, and its type has no place for one. `authorized` returns `tenant_access_token` and `expire`, which is in seconds. Feishu answers the same bearer until it has less than thirty minutes left. Every other request declares `authorization: "bearer"` and carries no credential; the caller adds the bearer when it sends.

**The bot.** `identify()` is `GET /open-apis/bot/v3/info`, and `identified` returns `bot.open_id`, which is what a mention of the bot carries.

**An answer and a state** are one kind of message, a card, so that a state can become the next state in place. The card is the documented JSON 1.0 structure: `config.update_multi` true, which an update requires, and `elements`. The text is a `div` whose `text` is `plain_text`. Each link of an answer is a `markdown` element of its own: a Markdown link whose target is the variable `$urlVal`, with the address in `href.urlVal.url`, so the address is never parsed as Markdown; in the label every ASCII punctuation character is written as the numbered entity Feishu documents (`*` as `&#42;`) and a line break becomes a space. An address that is not HTTPS refuses the whole answer, and files answer `unsupported`.

| Target | Request |
| --- | --- |
| A thread (the message that asked) | `POST /open-apis/im/v1/messages/:message_id/reply` with `msg_type: "interactive"` |
| A conversation without one | `POST /open-apis/im/v1/messages?receive_id_type=chat_id` |
| An earlier message of the bot | `PATCH /open-apis/im/v1/messages/:message_id` with the new card |
| One speaker (`private`) | `POST /open-apis/im/v1/messages?receive_id_type=open_id` to the speaker's `open_id` |

A reply to a message inside a topic stays in that topic, by Feishu's rule for replies; `reply_in_thread` is left at its default, so a reply elsewhere does not start a topic. A direct conversation has a `chat_id` like any other, so the same requests serve it.

**Feishu's answers.** `sent` returns `data.message_id`. An updated card is answered with empty `data`, and then the id is the last segment of the `PATCH` request's own address. Feishu refuses with a number in the body, usually under HTTP 400, so the body is read whatever the status:

| Feishu | Reason |
| --- | --- |
| HTTP 429, `99991400`, `230020`, `1000004`, `1000005` | `rate_limited` |
| `230002` (the bot is not in the chat), `232009` (the chat was dissolved) | `not_in_conversation` |
| `99991662`, `99991673` (the app is disabled or not installed in the tenant); when asking for a bearer also `10014`, `10015`, `20002`, `99991543` (the app or its secret is not accepted) | `revoked` |
| Anything else, a body that is not Feishu's, success without an id | `unknown` |

A bearer that Feishu no longer accepts (`99991663` and its neighbours) is `unknown`, not `revoked`: the credential may be sound, and the caller asks for a new bearer on the next request. A send never learns that the app secret is wrong; the exchange does.

## Setting up the app

Feishu's developer console takes no file for a whole app. [`manifest`](manifest.ts) is therefore what an administrator enters there, in the console's order (AGP-091): the console's address, a custom app with the bot capability, the request address with an Encrypt Key required, `im.message.receive_v1` subscribed as the app, the scopes, that a version must be released, and the console's name for each credential the installation asks for. The request address must be HTTPS without credentials or a fragment.

| Scope | For |
| --- | --- |
| `im:message.group_at_msg:readonly` | Messages in a group that mention the bot, from people |
| `im:message.p2p_msg:readonly` | Messages written to the bot directly |
| `im:message:send_as_bot` | Sending, replying and updating a card as the bot |

Identifying the bot and asking for a bearer need no scope. The Admin page draws one input for each declared credential and labels it in Feishu's words: App ID, App Secret, Verification Token, Encrypt Key. The installation's id is labelled App ID as well.

## What identity does with it

Identity is the caller and holds every credential, by the ids declared here. Its receiver verifies, then opens, then reads; a delivery the credentials do not open is answered 401 like one they do not verify. Its sender exchanges the app's id and secret before the first request, keeps the bearer in the process until a minute before it ends, drops it when a request fails as `unknown` or `revoked`, and treats an exchange refused as `revoked` as it treats a revoked Slack token. The [API test](../../apps/api/src/chat-platform-feishu.test.ts) runs the whole of it against a stand-in for Feishu.

## Settled

Two points that were open in the first step were decided on the [package's issue](https://github.com/dream-num/open-workspace/issues/469) and are built: the installation is the app, by its App ID, and the tenant stays the speaker's team; the four values are four declared credentials, kept by id, in place of two packed secrets; and the App ID is entered once, as the credential the installation's id is taken from.

## Not done

- Files in an answer.
- An app from Feishu's directory, installed in many tenants: it obtains its bearer from an app ticket and another address, and one request address then serves many tenants.
- Messages from other bots, which need a further scope the configuration does not ask for.

## Open

What Feishu's pages leave unsaid, with what is built until a real tenant or the owner answers:

- **The check of the address.** Built from the page: unsigned, encrypted, with the Verification Token inside. If a tenant shows that Feishu signs it as well, it verifies by its signature and nothing changes.
- **The timestamp.** Its unit is not published, and neither is whether a retry carries the first sending's time. If it does, a retry more than five minutes after the first sending is refused, and a mention made while the server was down for longer is lost, as it is with Slack after its last retry. Proposed if so: a window that covers Feishu's schedule of retries, since the kept delivery id already refuses a repeat for seven days.
- **The speaker is an `open_id`.** It is the id this app sees for the person, so links end when the app is replaced by another. `union_id` survives that for apps of one developer. Proposed: stay with `open_id`, which is also what a private message is addressed to.
- **A private reply.** Built as the bot's own message to the speaker, which needs the person to be within the app's availability. Feishu also has a card only one person sees in the group, which is shown only on clients that are online, gives no notification and is not available in topic groups; it was not used for the way to sign in.
- **How a card shows text.** `plain_text` is documented as ordinary text beside `lark_md`, which reads Markdown; the page read for it is the one for card JSON 2.0, since the 1.0 page was not available in a readable form. Whether line breaks show, and whether an address inside the text can be clicked, only a client shows. The invitation to link and the state that waits for input both carry an address in their text. If it cannot be clicked, the caller should pass it as a link, which `state` and `private` do not take today.
- **The scopes as a file.** The console imports and exports scopes in bulk as JSON, and the page shows that format only in a picture. The configuration lists the scopes under `scopes.tenant`; whether that object can be pasted as it is has to be tried.
- **Waiting after a rate limit.** Feishu names the wait in `x-ogw-ratelimit-reset`, in seconds. Identity's transport reads `Retry-After`, so the queue's own backoff applies.
- **Sending twice.** Feishu takes a `uuid` that makes a send happen once within an hour. The interface passes the connector no key, so a send repeated after a lost answer posts twice, as with Slack.
- **What Feishu really answers** for a wrong app secret, a disabled app and a bot removed from a chat: the numbers are from the page of common codes and the pages of each call, and no tenant has answered them yet.
- **Edits and mentions of everyone.** The pages do not say whether an edited message is delivered again or how a mention of everyone appears. An edit under the same `message_id` makes no second mention; a mention of everyone that does not name the bot is not read.
