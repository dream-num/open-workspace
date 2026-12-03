# Teams connector design

## Shape

The [package entry](index.ts) returns one connector. Every operation returns data synchronously, as [Feishu's](../feishu/DESIGN.md) does: the caller reads the credentials from their references, reads the platform's keys, supplies its clock, claims delivery ids and sends the requests. The [server entry](server.ts) only registers the platform `teams` and adds the runbook.

Teams differs from Slack and Feishu in three ways, and each is an optional member of the [interface](../../platform/core/src/chat-platform.ts) that BR4 added:

| Teams | The interface |
| --- | --- |
| Signs nothing with a credential. The Bot Framework sends a token signed with keys it publishes in two documents | `signingKeys(answers)` names the next document to read, or returns the keys and the seconds they may be kept. `verify` is handed them as its fourth argument. |
| Has no lookup of its bot. The bot is `28:` and the app's id | `bot(credentials)` names it; `identify` answers unsupported. The caller still exchanges the credentials once when they are entered. |
| The app configuration names the app's own id | `manifest` is given the installation's id once it is known. |

Teams also issues a bearer for stored credentials, as Feishu does, so the connector has `authorize` and `authorized`.

The review of BR4 and the owner's answer of 2026-11-28 added five more, each optional:

| Teams | The interface |
| --- | --- |
| The token does not cover the message, so it does not prove who spoke | `speakerSigned: false`. Identity starts the person's agent with `confirmChanges`, and Copilot makes every call that writes, sends or deletes wait for the person's own yes on the private task page (requirements-agent-permissions, section 11 items 27 and 28 and 13.1). |
| Whether the speaker is in the conversation can be asked | `membership(mention)` builds Get Single Member, `member(response, mention)` reads it, true only for the speaker's own Entra object id; a 403 because the bot is not in the roster reads as not a member; identity asks before a mention is handed over and keeps one whose speaker is not a member as `not_a_member`. |
| A message to one person is two requests | `private` builds Create Conversation with the message kept in `pending`, and `next(response, request)` builds Send to Conversation to the chat it made. |
| An answer may carry the person's data into a thread whose speaker is unproven | Nothing in the connector: identity keeps such an answer for the person and posts it only when they choose so (item 28). Teams' part is the private message, in two steps. |
| Retrying is asked for 412, 502, 503 and 504 | The failure `unavailable`, which the sender turns into a retry with the queue's backoff. |
| The bearer goes to two hosts and the secret to one | `origins` and `exchangeOrigin`, which the sender checks before it adds either. |

A refused delivery reads the keys again only when its token names a key they do not hold (`keyKnown`), and a key that does not endorse Teams answers 403, as Microsoft asks (`verify` may return `"forbidden"`).

## Private channel reads

The Admin opt-in binds the Entra application ID in the manifest's `webApplicationInfo` and adds `ChannelSettings.Read.Group`, `ChannelMember.Read.Group` and `ChannelMessage.Read.Group` to the app manifest. Microsoft grants these application permissions for the team where the app is installed. OWS accepts only an exact tenant, owning team and channel ID, checks private membership type, and rejects an incomplete roster or a guest anywhere in its pages. The Microsoft Graph bearer is issued for the configured single tenant and permitted only on GET requests to the Graph origin. Bot Framework uses a separate cached token. [Declare RSC requirements](https://learn.microsoft.com/en-us/microsoftteams/platform/graph-api/rsc/declare-resource-specific-consent-requirements) · [Microsoft resource-specific consent](https://learn.microsoft.com/en-us/microsoftteams/platform/graph-api/rsc/resource-specific-consent) · [Private channels](https://learn.microsoft.com/en-us/microsoftteams/platform/build-apps-for-shared-private-channels) · [Channel metadata](https://learn.microsoft.com/en-us/graph/api/channel-get?view=graph-rest-1.0) · [Channel membership](https://learn.microsoft.com/en-us/graph/api/channel-list-members?view=graph-rest-1.0)

The existing durable per-pair reader lists channel threads with expanded replies. It follows each continuation in its original collection, including replies with their own continuation, until the frozen window is covered. It stores stable event and message IDs and verifies source access and the current text before projection. The message list reports the latest state. A transient change between polls can disappear. An original Graph message with `deletedDateTime` is a deletion. A 403 or a 404 alone cannot remove an accepted copy. Microsoft separately lists the team-scoped `ChannelMessage.Send.Group` application permission. The standard channel send endpoint also documents an application migration permission. This integration requests only the three read permissions. Paired sending uses the separately verified Bot Connector route described below. [List channel messages](https://learn.microsoft.com/en-us/graph/api/channel-list-messages?view=graph-rest-1.0) · [Get a message or reply](https://learn.microsoft.com/en-us/graph/api/chatmessage-get?view=graph-rest-1.0) · [Send channel messages](https://learn.microsoft.com/en-us/graph/api/chatmessage-post?view=graph-rest-1.0)

## Sources

Microsoft's API is written here from its published pages on learn.microsoft.com, read in their Markdown form (the page's address with `?accept=text/markdown`), and not from memory.

| Page | Used for |
| --- | --- |
| [Authenticate requests with the Bot Connector API](https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-authentication) | The single-tenant token request, its answer, the OpenID metadata's fixed address, the keys and their `endorsements`, refreshing them at least once every 24 hours, the seven requirements on the token, five minutes of clock skew |
| [Bot Framework Connector service REST API reference](https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-api-reference) | `serviceUrl` as the base of every request, Reply to Activity, Send to Conversation, Update Activity, Create Conversation and its `activity`, `ConversationResourceResponse.activityId`, the Activity, ChannelAccount, ConversationAccount and Mention objects, the error response |
| [Register a bot with Azure](https://learn.microsoft.com/en-us/azure/bot-service/bot-service-quickstart-registration) | The app types, that multi-tenant bots can no longer be created, the Configuration page's Microsoft App ID and App Tenant ID, a new client secret by Manage |
| [Configure authentication in your agent](https://learn.microsoft.com/en-us/microsoft-365/agents-sdk/configure-authentication-msal) | A single-tenant connection's authority, `https://login.microsoftonline.com/{tenant}`, and the scope `https://api.botframework.com/.default` |
| [OAuth 2.0 client credentials flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-client-creds-grant-flow) | The token request with a shared secret, `expires_in`, the error response |
| [Send proactive messages](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/conversations/send-proactive-messages) | Using the activity's service address for replies, the global service addresses, creating a personal conversation with the Entra object id as the member's id, the 403 when the app is not installed for the person or the person blocked it |
| [Proactive messages, Bot Framework v3 (archived)](https://learn.microsoft.com/en-us/previous-versions/microsoftteams/platform/resources/bot-v3/bot-conversations/bots-conv-proactive) | The body of Create Conversation with `bot`, `members`, `channelData.tenant`, `tenantId`, `isGroup` and `activity`, and its answer |
| [Channel and group conversations](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/conversations/channel-and-group-conversations) | That a bot in a channel or group chat receives only messages that mention it, the mention entity, reading mentions from the entities and not from the text |
| [Threads in channels and one-on-one chats](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/conversations/agent-chat-threads) | Replying in a channel's thread at the activity's service address, and that the existing route through `/activities` keeps working |
| [Conversations with an agent](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/build-conversational-capability) | An activity's shape in Teams (`recipient.id` `28:…`, `from.aadObjectId`, `conversation.conversationType`, `channelData.tenant`), the message size limit, the status codes and their codes |
| [Card types in Teams](https://learn.microsoft.com/en-us/microsoftteams/platform/task-modules-and-cards/cards/cards-reference), [Adaptive Cards text features](https://learn.microsoft.com/en-us/adaptive-cards/authoring-cards/text-features) | Adaptive Cards up to 1.6 for bots, the content type, and that `RichTextBlock` does not read Markdown |
| [App manifest schema](https://learn.microsoft.com/en-us/microsoft-365/extensibility/schema/), [root](https://learn.microsoft.com/en-us/microsoft-365/extensibility/schema/root), [bots](https://learn.microsoft.com/en-us/microsoft-365/extensibility/schema/root-bots) | Version 1.31 and its schema address, the required properties and their limits, the icons, a bot's `botId`, `scopes`, `supportsFiles`, `isNotificationOnly` |
| [Upload your custom app](https://learn.microsoft.com/en-us/microsoftteams/platform/concepts/deploy-and-publish/apps-upload) | The app package, uploading it, and that a bot must be part of a Teams app for people to chat with it |
| [ConfigurationManager.DefaultRefreshInterval](https://learn.microsoft.com/en-us/dotnet/api/microsoft.identitymodel.protocols.configurationmanager-1.defaultrefreshinterval) | Five minutes before keys are read again on request, which identity applies after a refused delivery |

## Credentials

The Azure portal shows three values for one bot. The connector [declares](index.ts) each as a credential of its own, and the caller keeps them under these ids:

| Id | Secret | Read by |
| --- | --- | --- |
| `appId` | no | `verify` (the token's audience), `bot`, `authorize` |
| `appSecret` | yes | `authorize`, and nothing else |
| `tenantId` | no | `verify` (the activity's tenant), `authorize` (the token endpoint) |

`sendsWith` names all three, since the exchange is built from them: a change to any identifies the bot again, and when the tenant refuses the exchange it is the client secret that is forgotten. `installationFrom` names `appId`: the App ID is entered once, as this credential, and it is also the installation's id, which the messaging endpoint contains and every token names as its audience. The tenant id must be a GUID, as the Configuration page shows it: it is written into the token endpoint's address and compared with each activity's tenant.

## Receiving an activity

**The keys.** [`signingKeys`](keys.ts) first names `https://login.botframework.com/v1/.well-known/openidconfiguration`, which Microsoft says may be hardcoded. Its answer must name the issuer `https://api.botframework.com`, RS256 among its algorithms, and a `jwks_uri` on `login.botframework.com` over HTTPS; that address is read next. Each RSA key for signing is kept with its id, its modulus and exponent, and its `endorsements`; certificate chains are not kept. The keys are kept for 24 hours, Microsoft's longest. [Identity](../../modules/identity/DESIGN.md) reads them, keeps them for the platform, and reads them again after a refused delivery once they are five minutes old.

**The token.** [`verify`](token.ts) holds every requirement Microsoft lists, none of which can be turned off: one `Authorization` header with a Bearer token; a JWT of three base64url parts; `alg` RS256 and a `kid` among the published keys, whose signature over the first two parts verifies with `node:crypto`; `iss` the metadata's issuer; `aud` exactly the installation's App ID, a string; `exp` present and `nbf` where present, each with five minutes of skew; the key's endorsements including the activity's `channelId`, which must be `msteams`; and the token's `serviceUrl` claim equal to the activity's `serviceUrl`. Two checks are the workspace's own: the service address must be one of Microsoft's (below), since replies go there, and `channelData.tenant.id` must be the installation's tenant, compared without regard to case, since a single-tenant app serves its tenant alone. Credentials without the App ID or the tenant, or no keys, verify nothing.

**What the token does not bind.** The token binds the bot, its time and the service address, not the body: a changed text under a valid token verifies. That is Microsoft's protocol, whose integrity rests on TLS and the token's short life. The contract kit's changed delivery for this connector changes the service address, which the token does bind. What follows from it is the owner's answer of 2026-11-28: the connector says `speakerSigned: false`; every change the person's agent would make for such a mention waits for that person's own yes; the speaker must be a member of the conversation; and the activity's own `timestamp` must lie within the token's life of now, plus the skew, so that a captured token cannot carry an old message as new. A token is a bearer: the deployment's reverse proxy must not log the `Authorization` header on `/workspace-api/chat-platforms/`, which the runbook says.

**The rest of the header.** A token whose header has `crit` is refused: it names extensions the reader must understand (RFC 7515), and this connector understands none. The App ID and the tenant must be GUIDs.

**Microsoft's service addresses.** [`teamsServiceUrl`](hosts.ts) takes an address only on `smba.trafficmanager.net` (the public cloud, with a path such as `/amer/` or `/teams/`) or `smba.infra.gcc.teams.microsoft.com` (GCC), over HTTPS, with no credentials, port, query or fragment and a path of plain segments. GCC High and DoD use other sign-in hosts and keys and are not served.

**Reading.** [`read`](receive.ts) takes the verified activity.

| Field | From |
| --- | --- |
| `installation` | The App ID after `28:` of the bot's id, which equals the token's audience; the registry's `installation` reads the audience |
| `speaker.platform` | `teams` |
| `speaker.workspace` | `channelData.tenant.id`, the tenant the conversation belongs to; `conversation.tenantId` must agree where present |
| `speaker.user` | `from.aadObjectId`, the person's Microsoft Entra object id |
| `conversation` | The conversation's own address: the activity's service address, `v3/conversations/` and the conversation's id, encoded |
| `thread` | The activity's `id`: an answer replies to the message that asked |
| `deliveryId` | The conversation's id, a line break and the activity's `id`: Microsoft does not say an activity's id is unique beyond its conversation |
| `sentAt` | `timestamp`, parsed |
| `text` | `text`, with each mention entity's own text (`<at>Workspace</at>`) replaced by `@` and the name, the longest first |

A message of `conversationType` `personal` is written to the bot and needs no mention. In a `groupChat` or a `channel` the message is for the bot only when a mention entity names the bot's id. A sender whose id is the bot's or another bot's (`28:`), or whose `role` is `bot`, reads as `from_a_bot`; a `messageUpdate` as `edited`; every other activity type as `not_a_mention`. The Teams-only `29:` id, the name, the principal name and everything else Teams says about the sender are not read (AGP-060).

**Why the conversation is an address.** Microsoft asks that a reply be sent to the service address of the activity it answers, and the interface's reply target is a conversation and a thread alone. So the conversation a mention names carries its address, and every request is built from it after its host is checked again ([`conversationAt`](conversation.ts)). A bare conversation id, such as an administrator gives for a weekly report, is on the public cloud's global address `https://smba.trafficmanager.net/teams/`, which Microsoft names for a conversation without an incoming activity.

**Taking an activity once.** A resent activity keeps its conversation and its `id`, which together are its delivery id.

**Whether the speaker is in the conversation.** Before a mention is handed over, or a link offered, identity sends `GET {service}v3/conversations/{conversation}/members/{Entra object id}` with the bot's bearer, outside its transaction. A 404 means the speaker is not a member, and the delivery is kept as `not_a_member`; another refusal, or no answer, is answered 503 and nothing is kept, so that Teams sends it again.

## Requests to send

Every message is an Adaptive Card of version 1.5: one `RichTextBlock` with a `TextRun` for the text, and for each HTTPS link a `RichTextBlock` whose `TextRun` is the label with an `Action.OpenUrl` to the address. A `TextRun` reads no Markdown, so the text and labels are shown as written and an address is never parsed; a line break in a label becomes a space. An address that is not HTTPS refuses the whole answer, and files answer `unsupported`.

| Target | Request |
| --- | --- |
| A thread (the message that asked) | Reply to Activity: `POST {service}v3/conversations/{conversation}/activities/{activity}` with `replyToId` |
| A conversation without one | Send to Conversation: `POST {service}v3/conversations/{conversation}/activities` |
| An earlier message of the bot | Update Activity: `PUT {service}v3/conversations/{conversation}/activities/{message}` |
| One speaker (`private`) | Create Conversation: `POST {service}v3/conversations` with the bot, the speaker's Entra object id as the one member, the tenant and `isGroup` false; then, from its answer, Send to Conversation: `POST {service}v3/conversations/{id}/activities` with the message |
| Whether the speaker is a member (`membership`) | Get Single Member: `GET {service}v3/conversations/{conversation}/members/{Entra object id}` |

A conversation whose address is not Microsoft's answers `unsupported` for its feature: only one an administrator named by hand can be one.

**The bearer.** `authorize` builds `POST https://login.microsoftonline.com/{tenantId}/oauth2/v2.0/token` with `grant_type=client_credentials`, the App ID, the client secret and the scope `https://api.botframework.com/.default`, form-encoded. It is the only request with a secret in it. `authorized` returns `access_token` and `expires_in`; `invalid_client` and `unauthorized_client` are `revoked`, a 429 is `rate_limited`, the rest `unknown`.

**Microsoft's answers.** `sent` returns the `id` of Reply to Activity, Send to Conversation and Update Activity. `next` reads Create Conversation's `id`; Teams refuses it with 403 `ForbiddenOperationException` where the app is not installed for the person, which reads as `not_in_conversation`, and identity then posts a neutral notice in the thread, without the link, saying to add the app.

| Microsoft | Reason |
| --- | --- |
| HTTP 429 | `rate_limited` |
| HTTP 412, 502, 503, 504; a 5xx from the token endpoint | `unavailable`: tried again with backoff |
| 403 or 404 with `BotNotInConversationRoster`, `BotDisabledByAdmin`, `ConversationBlockedByUser`, `ForbiddenOperationException`, `ConversationNotFound`, or the proactive refusal whose `subCode` is `MessageWritesBlocked` | `not_in_conversation` |
| Anything else, a body that is not Microsoft's, success without an id | `unknown` |

A 401 (`BotNotRegistered`, or a bearer no longer taken) is `unknown`, not `revoked`: the caller drops the bearer and asks for a new one, and the exchange says whether the secret still works.

## Setting up the app

[`manifest`](manifest.ts) is what the administrator does in two places (AGP-091). The app's `version` is `1.`, a revision of this file, `.` and the installation's last change in seconds, so that it rises with every change and Teams takes an upload as an update. The descriptions are in English, with Chinese in `zh.json`, named by `localizationInfo`. In the Azure portal: an Azure Bot of the type single tenant, its messaging endpoint once the App ID is known, the Microsoft Teams channel, and the portal's name for each credential. In Teams: the app, whose `manifest.json` of schema 1.31 is written once the App ID is known, since it is the bot's id and the app's: the workspace's name for the app, its address for the developer's three pages, a short and full description, the two icons by name, the bot in the personal, team and group chat scopes with `supportsFiles` false, and the workspace's host as the valid domain. The administrator puts it in a zip with the two icons and uploads it. The messaging endpoint must be HTTPS without credentials or a fragment.

## What identity does with it

Identity is the caller and holds every credential, by the ids declared here. Its receiver reads the keys before its transaction, verifies, and reads. Its sender exchanges the credentials when they are entered and names the bot, keeps the bearer until a minute before it ends, and treats an exchange refused as `revoked` as it treats a revoked Slack token. The [API test](../../apps/api/src/chat-platform-teams.test.ts) runs the whole of it against stand-ins for Microsoft's metadata, keys, token endpoint and Bot Connector service, with tokens signed by a key made for the test.

## Paired writes

A target's pending challenge lasts 15 minutes. Its random value, installation consent generation and bot identity bind the route. A verified Bot Framework activity supplies the regional service URL. Graph must independently return the exact top-level command, one mention of that application, the same Entra author and the configured team and channel. The server rechecks the administrator's authority before posting the test and enabling sending. The space manager separately enables writing for a new rule.

A new root uses Create Conversation with an initial activity. A reply uses the Bot activity route for the accepted parent. The marker is added as plain text. A success can name an activity to check directly in Graph. A lost reply is reconciled through the exact Graph message collection. Both routes check the author application, marker, channel and thread. Bounded searches retain their provider-validated continuation across workers and administrator checks. A definite 429 waits and retries. A missing ambiguous receipt stops the rule after its recovery attempts. Edits and removals first verify the accepted remote author and thread. Graph reads and Bot writes use different token audiences. The native Chat text limit is 4,096 characters. The connector also enforces Microsoft's recommended 80 kB UTF-16 envelope. [Proactive channel posts](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/conversations/send-proactive-messages) · [Bot Connector methods](https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-api-reference) · [Graph identity](https://learn.microsoft.com/en-us/graph/api/resources/chatmessagefromidentityset) · [Message limits](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/build-conversational-capability) · [Rate limits](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/rate-limit)

## Not done

- The app package as a zip with icons: the workspace writes `manifest.json`, and the administrator adds the icons and zips it.
- Files in an answer.
- GCC High, DoD and Teams operated by 21Vianet.

## Open

What Microsoft's pages leave unsaid, with what is built until a real tenant or the owner answers:

- **Get Single Member by Entra object id.** Teams' pages show the member's `29:` id from the activity; the review asked for the Entra object id, which the speaker is kept by. If a tenant answers 404 for it, the `29:` id would have to be kept with the mention.
- **The service hosts.** Teams' examples show `smba.trafficmanager.net` with regional paths, and older pages show other hosts. An activity from any other host is refused. If a tenant shows another of Microsoft's hosts, it is added to the list.
- **What Teams puts in `text`.** Mentions are written as `<at>…</at>` and replaced; whether Teams also encodes `&`, `<` and `>` as entities in a plain message's text is not documented. The text is passed on as it arrives.
- **A thread in a group chat.** Reply to Activity in a chat without threads behaves as Send to Conversation, by the reference. The newer `replyChains` route is not used.
- **The size of the key set.** The guarded transport bounds an answer to 64 KiB. The Bot Framework's key set is a few keys with their certificate chains; if it grows past that, the keys cannot be read and deliveries answer 503.
