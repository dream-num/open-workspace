# DingTalk connector design

## Shape

The [package entry](index.ts) returns one connector for the platform `dingtalk`. Every operation returns data synchronously, as [Slack's](../slack/DESIGN.md) and [Feishu's](../feishu/DESIGN.md) do: the caller reads the secrets from their references, supplies its clock, takes signatures and delivery ids and sends the requests. The [server entry](server.ts) registers the platform and the runbook.

DingTalk differs from Slack and Feishu in six ways, and each is an optional member of the [interface](../../platform/core/src/chat-platform.ts), or an optional argument, that they do not use:

| DingTalk | The interface |
| --- | --- |
| Signs the time of a post and not its body | `signatureId(delivery)` returns the signature's id after `verify`. The caller takes it with the first delivery that carries it, and a second delivery under it makes nothing. |
| Reads its access token from `x-acs-dingtalk-access-token`, not from `Authorization` | `bearerHeader` names that header. The caller puts the bearer there, as it is. |
| Has no call that says who the robot is; its calls name the robot by a code the administrator enters | `identify(credentials)` is given the credentials that are no secret, and builds a query of that robot code. |
| Answers that query without naming the robot | `identified(response, request)` is also given the request, and reads the robot code from it. |
| Names the robot's organization in the body, outside what the signature covers | `tenant(delivery)` returns `chatbotCorpId`. The caller keeps the first one a verified post names with the installation and refuses a post that names another. |
| Does not prove who spoke with the message, as Teams and Google Chat do not | `speakerSigned: false`; `membership(mention)` and `member(response, mention)` ask DingTalk whether the speaker is in the group before a mention is handed over, and `ownConversation(mention)` says a direct conversation is the speaker's own, so nothing is asked for it. |

Like Slack, Feishu, Teams and Google Chat it declares the `origins` its requests go to, `https://api.dingtalk.com` alone, and the `exchangeOrigin` of the access token's exchange, the same; the caller refuses a request to any other before it adds the access token, and sends the Client Secret nowhere else.
Like Feishu, it exchanges stored credentials for a bearer (`authorize` and `authorized`), and the installation's id is one of its credentials (`installationFrom`).

## Why the HTTP address and not Stream mode

DingTalk offers two ways for a robot to receive messages: HTTP mode, where DingTalk posts each message to an address of the app, and Stream mode, where the app holds a WebSocket connection to DingTalk open and messages arrive on it. DingTalk's pages recommend Stream mode.

The connector serves HTTP mode, because the workspace receives every chat platform through identity's one signed route, and Stream mode needs a connection each server holds open for each installation, which identity does not have, and whose protocol is not on the pages that could be read for this package (see Sources). HTTP mode's signature covers the time and not the body, which the next section deals with. The owner has decided that Stream mode comes next and becomes the default; until then HTTP mode is accepted with what it leaves, both under [Open](#open).

## Sources

DingTalk's API is written here from its published pages and not from memory. The pages under `open.dingtalk.com` could not be fetched from where this package was built. DingTalk publishes the same reference at `help.dingtalk.io`, in English, Chinese and Japanese, with the hosts of its international service (`api.dingtalk.io`). The paths, fields and codes below are from those pages; the hosts are the ones `open.dingtalk.com`'s pages give, as quoted on Alibaba's developer forum ([question 585232](https://developer.aliyun.com/ask/585232)): `api.dingtalk.com`, with `x-acs-dingtalk-access-token`.

| Page | Used for |
| --- | --- |
| [Receive messages](https://help.dingtalk.io/open/development/receive-message.md) | The `timestamp` and `sign` headers, the signature and its example, the hour, every field of a message, `conversationType`, `isInAtList`, `senderStaffId` as the user to use |
| [The robot receiving messages](https://help.dingtalk.io/open/dingstart/robot-receive-message.md) | HTTP mode and Stream mode, and `robotCode` in a message |
| [Configure an enterprise robot](https://help.dingtalk.io/zh/open/dingstart/configure-the-robot-application.md), [robot overview](https://help.dingtalk.io/zh/open/dingstart/robot-application-overview) | The console's robot page: the receiving mode, the receiving address (HTTPS), publishing the robot and then the app |
| [Send group messages with an enterprise robot](https://help.dingtalk.io/zh/open/development/the-application-robot-in-the-enterprise-sends-group-chat-messages.md), [send direct messages with an enterprise robot](https://help.dingtalk.io/open/development/the-application-robot-in-the-enterprise-sends-a-single-chat.md) | That the robot code and the conversation come from the received message, the permission to send as the robot, `senderStaffId` as the person to answer |
| [The robot sends a group message](https://help.dingtalk.io/zh/open/development/the-robot-sends-a-group-message.md) | `POST /v1.0/robot/groupMessages/send`, its body, `processQueryKey`, its error codes |
| [Send to people in batches](https://help.dingtalk.io/zh/open/development/chatbots-send-one-on-one-chat-messages-in-batches) | `POST /v1.0/robot/oToMessages/batchSend`, `invalidStaffIdList`, `flowControlledStaffIdList`, its error codes |
| [Message types](https://help.dingtalk.io/open/development/robot-message-type.md) | `sampleText` and `content`; that Markdown and the cards read a subset of Markdown, with no way given to write a character literally |
| [Access token of an internal app](https://help.dingtalk.io/open/development/obtain-the-access-token-of-an-internal-app.md) | `POST /v1.0/oauth2/accessToken`, `appKey` and `appSecret` as the Client ID and Secret, `expireIn` in seconds, the two hours, `invalidClientIdOrSecret` |
| [Query a single-chat robot's quick entries](https://help.dingtalk.io/open/development/quick-entrance-of-inquiry-single-chat-robot.md) | `POST /v1.0/robot/plugins/query`, its permission, `pluginInfoList`, `invalidRequest.robotCodeNotMatch` |
| [Call frequency limits](https://help.dingtalk.io/open/development/call-frequency-limit) | That a limit is answered as an error, and the limit per address |
| [Query group information](https://help.dingtalk.io/open/development/obtain-a-group-session.md) | `qyapi_chat_read`, the read permission for basic information of groups, which their member lists are part of |
| [DingTalk's own SDK](https://www.npmjs.com/package/@alicloud/dingtalk), `im_1_0`, `GetInnerGroupMembers` ("query an internal group's members") | `POST /v1.0/im/innerGroups/members/query` with `openConversationId`, `userId` and `maxResults`, all required, and `nextToken`; the answer's `userIds`, `hasMore` and `nextToken`. No page of `help.dingtalk.io` that could be read describes a query of an ordinary group's members; the SDK DingTalk publishes for its API is the source here, and its `BatchQueryGroupMember` gives 200 as the example of a page of group members |

## Credentials

DingTalk shows three values for one app and its robot. The connector [declares](index.ts) each as a credential of its own, in the order the console shows them, and the caller keeps them under these ids and hands them back by id:

| Id | Secret | Read by |
| --- | --- | --- |
| `clientId` | no | `authorize` |
| `clientSecret` | yes | `authorize` and `verify`, and nothing else |
| `robotCode` | no | `authorize`, which asks for nothing without it, and `identify` |

`sendsWith` names all three: the access token is issued for the Client ID and Secret, and every call names the robot it sends as, so a change to any of them identifies the robot again. When DingTalk refuses the exchange it is the Client Secret that is forgotten. A value is taken exactly as it was entered. While one a step needs is missing, that step verifies nothing or builds no exchange.

`installationFrom` names `robotCode`: the RobotCode is entered once, as this credential, and it is also the installation's id, which the receiving address contains and every message names. Until it is entered the installation has no address and its configuration is written without one.

## Receiving a delivery

**The signature.** `verify(delivery, credentials, now)` reads the `timestamp` and `sign` headers, each once, by name in any case. The timestamp is the time of the post in milliseconds, and it must lie within an hour of the caller's clock, both boundaries included: that is DingTalk's own rule. `sign` must be the Base64 of the HMAC-SHA256, keyed with the Client Secret, of the timestamp, a line break and the Client Secret, compared in constant time. It is 32 bytes in 43 characters and the padding, and the 43rd character carries two bits that encode nothing; a decoder ignores them, so four strings decode to the same bytes. Only the one an encoder writes, with those bits zero (`[AEIMQUYcgkosw048]`), is accepted. The tests pin the value DingTalk's example's inputs give, since the page prints none.

**The signature covers the time and not the body.** Whoever sees one post's headers, a proxy's log for instance, could send any body under them for an hour, and the body names the speaker. So the connector gives the signature's id (`signatureId`: the timestamp and the decoded bytes of the sign, so that no other spelling of a signature is another id), and identity takes it with the first delivery that carries it, by its SHA-256, within the same transaction as everything else the delivery does ([migration 268](../../platform/database/src/schema/chat-platforms.ts)). A second delivery under a signature already taken is answered 200 and makes nothing, whatever its body. The taken signatures are purged with the deliveries, after `identity.platform.deliveryRetentionDays` days, at least one, which is longer than the hour a signature verifies. What this does not cover is under Open.

**The organization is pinned.** The body names the robot's organization, `chatbotCorpId`, which the signature does not cover and a speaker's link is found by. `tenant` gives it, for every message that names one, ignored or not, and identity keeps the first one a verified post names with the installation ([migration 269](../../platform/database/src/schema/chat-platforms.ts)); a post that names another is answered 403 and makes nothing. A robot belongs to one app of one organization, so a new RobotCode, which is a new installation id, forgets it.

**There is no check of the address** on DingTalk's pages, and no challenge: an installation is verified by its first signed delivery.

**Reading.** [`read`](receive.ts) takes the verified delivery.

| Field | From |
| --- | --- |
| `installation` | `robotCode`, the robot the message was sent to, which the console shows as RobotCode |
| `speaker.platform` | `dingtalk` |
| `speaker.workspace` | `chatbotCorpId`, the robot's organization, which a speaker's `senderCorpId` must equal |
| `speaker.user` | `senderStaffId`, the person's `userId` in that organization |
| `conversation` | `conversationId` in a group (`conversationType` `2`); in a direct conversation (`1`), `user:` and the speaker's `userId`, since the robot answers a person by `userId` |
| `thread` | none: a robot's message replies to no message |
| `deliveryId` | `msgId` |
| `sentAt` | `createAt`, in milliseconds |
| `text` | `text.content` of a `text` message, trimmed: DingTalk takes the robot's mention out of it |

In a group the message is a mention only when `isInAtList` is true. A direct message needs none. A speaker whose `senderCorpId` is not the robot's organization, or who has none, as a member of another organization in a shared group, reads as `outside_installation`. A sender whose `senderId` is the robot's `chatbotUserId` reads as `from_a_bot`. A message that is not text reads as `not_a_mention`. The name, the encrypted `senderId`, `isAdmin` and everything else DingTalk says about the sender are not read (AGP-060). Nor is `sessionWebhook`, the address DingTalk offers for answering this conversation for a while: it carries a session of its own, and the robot's calls serve every answer, early or late.

**Who spoke is not proved.** A post that never reached the workspace leaves its signature untaken, and whoever saw its headers can send under them a body that names another linked person of the robot's organization, for up to an hour (see Open). The connector therefore declares `speakerSigned: false`, and identity handles a mention as Teams' and Google Chat's (requirements-agent-permissions, section 11 items 27 and 28 and 13.1; BRG-051): DingTalk is asked whether the speaker is in the group before anything is handed over, and a speaker it does not list makes nothing (`not_a_member`); every change the speaker's agent would make, and every read that sends their data out, waits for that person's own yes on the private task page; and an answer that used their data goes to them alone, in the robot's message to them, the group saying only that it was answered privately, until they post it. A direct conversation with the robot is the speaker's userId, so it is theirs and nobody else's (`ownConversation`), and DingTalk is not asked about it.

**Asking whether the speaker is in the group.** `membership(mention)` is `POST /v1.0/im/innerGroups/members/query` with the group's `openConversationId`, the speaker's `userId` and `maxResults` 200. `member(response, mention)` is true when DingTalk's `userIds` list the speaker, false when they do not and no page follows (`hasMore` false). A page that does not list them while more follow, an answer that is not that list, and a refusal are no answer: the receiver hands nothing over, keeps nothing and answers DingTalk 503. A direct conversation is never asked about; `membership` is unsupported for it.

**Taking a delivery once.** DingTalk's pages say nothing of sending a message again. A message's id is its `msgId`, so a second sending of it, under a signature of its own, is one mention.

## Requests to send

Every address is under `https://api.dingtalk.com`.

**The access token.** `authorize(credentials)` builds `POST /v1.0/oauth2/accessToken` with `appKey` and `appSecret` from the credentials `clientId` and `clientSecret`. It is the only request with a secret in it, and its type has no place for a bearer. `authorized` returns `accessToken` and `expireIn`, which is in seconds. Every other request declares `authorization: "bearer"`, carries no credential and names neither `Authorization` nor `x-acs-dingtalk-access-token`; the caller adds the access token in the latter, which `bearerHeader` names.

**The robot.** `identify({ robotCode })` is `POST /v1.0/robot/plugins/query` with the robot code. It reads a single-chat robot's quick entries and changes nothing, and DingTalk refuses it for a robot code that is not the app's (`invalidRequest.robotCodeNotMatch`). `identified(response, request)` returns the robot code of the request when DingTalk answers with `pluginInfoList`, empty or not. That code is the bot's id: `connect(botUserId)` hands it back, and every robot call names it.

**Every message is plain text**, `msgKey` `sampleText` with `msgParam` `{"content": …}`, which DingTalk shows as written. Markdown and the cards read their text as a subset of Markdown, and the pages give no way to write a character literally, so an answer's text would not be shown as the agent wrote it.

| Target | Request |
| --- | --- |
| A group | `POST /v1.0/robot/groupMessages/send` with `robotCode`, `openConversationId` and the text |
| A direct conversation (`user:…`), and one speaker (`private`) | `POST /v1.0/robot/oToMessages/batchSend` with `robotCode`, `userIds` with that one person, and the text |
| A thread, an earlier message, links, files | `unsupported`: `threads`, `editAnswer`, `links`, `files` |
| Whether the speaker is in a group | `POST /v1.0/im/innerGroups/members/query` with `openConversationId`, `userId` and `maxResults`, see above |

A state is a message of its own each time, since a robot's message cannot be changed: the person sees "queued", then "working", then the answer.

**DingTalk's answers.** `sent` returns `processQueryKey`. A message to people is answered 200 with the people it did not reach: the one person in `flowControlledStaffIdList` is `rate_limited`, in `invalidStaffIdList` `not_in_conversation`. DingTalk refuses with an error code in the body, under HTTP 400:

| DingTalk | Reason |
| --- | --- |
| HTTP 429, `send.byToken.tooFast`, `send.too.fast`, `too.many.group`, `too.many.people` | `rate_limited` |
| `group.disbanded`, `bot.stopped`, `bot.forbidden.sendMessage`, `invalidParameter.robotCode.empty` (the robot may not be in the group), `miss.openConversationId`, `invalid.openConversationId`, `conversation.org.notMatch`, `staffId.notExisted`, `robot.oto.notExist`, `chatbotId.notAllow.sendOTO` | `not_in_conversation` |
| `invalidParameter.robotCode.auth` (the robot is not the app's), `invalidParameter.robotCode.notExsit`, `template.not.existed`, `template.stopped` (the robot was stopped); when asking for a token `invalidClientIdOrSecret` | `revoked` |
| Anything else, a body that is not DingTalk's, success without a key | `unknown` |

An access token DingTalk no longer takes is `unknown`, not `revoked`: the caller asks for a new one on the next request.

## Setting up the app

DingTalk's developer console takes no file for a whole app. [`manifest`](manifest.ts) is therefore what an administrator enters there, in the console's order (AGP-091): the console's address, an internal app, its robot with HTTP mode and the receiving address, publishing the robot, the permissions, releasing the app, and the console's name for each credential. The receiving address must be HTTPS without credentials or a fragment.

| Permission | For |
| --- | --- |
| Permission to send messages from an internal bot | Sending as the robot to a group and to people |
| `Robot.SingleChat.ReadWrite` | The robot query that identifies the robot |
| `qyapi_chat_read` | The query of a group's members that asks whether the speaker is in it |

The Admin page draws one input for each declared credential and labels it in DingTalk's words: Client ID, Client Secret, RobotCode.

## What identity does with it

Identity is the caller and holds every credential, by the ids declared here. Its receiver verifies, takes the signature, then reads; for a mention in a group it ends that transaction, giving the signature back, asks DingTalk whether the speaker is in the group, and runs it again with the answer, which takes the signature for good. Its run starts the speaker's agent with `confirmChanges` and keeps an answer that used their data for them alone. Its sender exchanges the Client ID and Secret before the first request, keeps the access token in the process until a minute before it ends, presents it in `x-acs-dingtalk-access-token`, and identifies the robot with the robot code entered. The [API test](../../apps/api/src/chat-platform-dingtalk.test.ts) runs the whole of it against a stand-in for DingTalk, on SQLite and PostgreSQL, and [the runs test](../../apps/api/src/chat-platform-dingtalk-runs.test.ts) shows, with the real Copilot, that a body forged under untaken headers changes nothing without its person's yes, that an approved change is made once, that the answer stays private until the person posts it, that nobody else, no app and no agent can answer or post it, and that a speaker outside the group makes nothing.

## Not done

- Links and files in an answer, and a state that changes in place. DingTalk's interactive cards can be updated and carry buttons, but they need a card template an administrator creates in DingTalk's card platform, and their own calls.
- Stream mode, the next step, see Open.
- An app from DingTalk's app market, installed in many organizations, which obtains its token differently.
- Rich text, pictures, voice and files a person sends: only text is read.

## Open

What DingTalk's pages leave unsaid, with what is built until a real tenant or the owner answers:

- **HTTP mode until Stream mode (the owner, 2026-11-28).** HTTP mode is accepted with the residual risk below until Stream mode is built. Stream mode is the next step and will be the default: the owner decided that long-lived connections to a platform run in the workers, one machine holding each installation's connection and another taking it over when that machine fails. Its protocol still has to come from a page that can be read. What HTTP mode leaves, since its signature covers the time and not the body:
  - **A post rolled back or never handled leaves its signature unused for up to an hour.** A signature is taken in the transaction that handles the post. When that transaction rolls back, or the post never reaches the workspace (a proxy that logs and drops it), the signature is not taken, and whoever saw its headers can send any body under them until DingTalk's hour ends. The organization is pinned and a speaker's link is still needed, so such a body can only speak for a linked person of the robot's own organization, and only for one DingTalk lists in the group it names. Since the owner's answer of 2026-11-28 (requirements-agent-permissions, section 11 items 27 and 28) such a body changes nothing without that person's own yes and shows the group none of their data unless they post it: see "Who spoke is not proved" above.
  - **Two posts DingTalk signs in the same millisecond lose the second.** Their signatures are the same, so the second is answered 200 and makes nothing. Its speaker sees no answer and can write again.
- **The query of a group's members.** Its path, fields and answer are from DingTalk's SDK, not from a page; its permission is taken to be `qyapi_chat_read`, which the page on group information names for reading a group's basic information. Whether `userId` must itself be in the group, and what DingTalk answers when it is not, a tenant has to show: either way such a speaker makes nothing, since only a list that names them is a yes. Whether it serves every group a robot is in, and not only those created through the API, is also a tenant's to show; where it does not, no group mention is handed over until it does.
- **Groups larger than a page.** One request asks for 200 members. A speaker not on that page of a larger group is no answer, so their mention makes nothing; reading further pages needs the interface's membership to take more than one request.
- **Why a private message is refused.** `invalidStaffIdList` is read as a person the robot cannot write to alone, most likely one outside the app's availability, and the group's notice (`identity.platformLink.privateRefused.dingtalk`) asks them to have an administrator check it. A tenant has to confirm the reason.
- **`robotCode` in an HTTP post.** The page on receiving messages lists it for Stream mode and not for HTTP mode; the guides to sending say to take it from the received message. A post without it is refused as for no installation. If a tenant shows it missing, the installation would have to be taken from the address alone, which the receiver does not do for any platform today.
- **The hosts.** The paths and fields are from `help.dingtalk.io`, whose pages show `api.dingtalk.io`; the connector talks to `api.dingtalk.com`, as `open.dingtalk.com`'s pages do. Whether DingTalk's international service should be a second platform, as Lark is to Feishu, is the owner's.
- **The body of a refusal.** The pages list error codes and HTTP statuses, not the body's shape. The connector reads the code from `code`.
- **Identification needs a permission that also writes.** `Robot.SingleChat.ReadWrite` covers the quick entries of a single-chat robot, which the connector only reads. No other call found confirms a robot code without sending. Proposed if the owner prefers fewer permissions: take the robot code as the bot's id without asking DingTalk, and learn of a wrong one at the first send.
- **Retries.** The pages do not say whether DingTalk posts a message again, with the same timestamp or a new one. Either way the `msgId` makes it one mention.
- **`senderCorpId` in a direct conversation.** The example is a group. If DingTalk leaves it out in a direct conversation, a direct message reads as `outside_installation`.
- **What DingTalk really answers** for a wrong Client Secret, a stopped robot and a robot removed from a group: the codes are from the pages, and no tenant has answered them yet.
