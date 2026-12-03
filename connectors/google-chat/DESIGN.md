# Google Chat connector design

## Shape

The [package entry](index.ts) returns one connector. Every operation returns data synchronously, as [Slack's](../slack/DESIGN.md) and [Feishu's](../feishu/DESIGN.md) do: the caller reads the keys Google publishes and the secrets from their references, supplies its clock, claims delivery ids and sends the requests. The [server entry](server.ts) only registers the platform `googlechat` and adds the runbook.

Google Chat differs from Slack and Feishu in the ways Microsoft Teams does, and uses the optional members of the [interface](../../platform/core/src/chat-platform.ts) that Teams' connector (BR4, PR #512) added for them. This package takes those additions as they are, in the same commits, rather than a mechanism of its own:

| Google Chat | The interface |
| --- | --- |
| Signs a token with keys its issuer publishes, not with a credential | `signingKeys(answers)` names the certificates' address and returns the keys to keep; `verify` takes them; `keyKnown` says whether they hold the token's key |
| Has no lookup of the app's own user | `bot(credentials)` names it `users/app`, Google's alias for the calling app; `identify` is unsupported and the exchange proves the key |
| Its token does not cover the event | `speakerSigned: false`; `membership(mention)` and `member(response, mention)` ask the space whether the speaker is in it before a mention is handed over |
| Issues the Chat API's bearer for a signed assertion of a service account | `authorize(credentials)` builds the exchange, `authorized(response)` reads it; `origins` and `exchangeOrigin` name the only hosts |

## Sources

Google's API is written here from its published pages and not from memory, as they read on 2026-11-28. Where the English page could not be fetched, its translation on `developers.google.cn` was read, which Google publishes from the same source.

| Page | Used for |
| --- | --- |
| [Verify requests from Google Chat](https://developers.google.com/workspace/chat/verify-requests-from-chat) | The bearer token in `Authorization`; for a Chat app that is not a Google Workspace add-on, the issuer `chat@system.gserviceaccount.com`; the two authentication audiences, the HTTP endpoint URL (an OIDC ID token) and the project number (a JWT that issuer signs); the certificates' address the samples read; answering 401 |
| [google-auth-library-nodejs, `OAuth2Client.verifySignedJwtWithCertsAsync`](https://github.com/googleapis/google-auth-library-nodejs/blob/main/src/auth/oauth2client.ts) | What the Node sample's call checks: the key by `kid`, the signature, `iat` and `exp` present, `exp` less than a day ahead, five minutes of skew either side, the issuer and the audience |
| [Receive and respond to interaction events](https://developers.google.com/workspace/chat/receive-respond-interactions) | When an app receives `MESSAGE` (a mention in any space, a direct message, a slash command), the 30 seconds to answer, an empty answer when the reply is sent later with the Chat API |
| [Event](https://developers.google.com/workspace/chat/api/reference/rest/v1/Event) | `type`, `eventTime`, `message`, `user`, `space`, `thread`; that this resource is for apps that are not Google Workspace add-ons |
| [User](https://developers.google.com/workspace/chat/api/reference/rest/v1/User) | `users/{user}`, `users/app` as the calling app's alias, `domainId`, `type` `HUMAN` or `BOT` |
| [Space](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces) | `spaceType` `SPACE`, `GROUP_CHAT`, `DIRECT_MESSAGE`, the deprecated `type`, `singleUserBotDm`, and `customer` (`customers/{customer}`), not given for direct messages or spaces of people without Google Workspace |
| [Message](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.messages) | `name`, `sender`, `createTime`, `text`, `argumentText` (the text without the app's mentions), `annotations`, `thread`, `slashCommand`, `privateMessageViewer`, `cardsV2` |
| [spaces.messages.create](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.messages/create) | The address, `messageReplyOption` and `REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD`, the scope `chat.bot` for app authentication, cards with app authentication |
| [spaces.messages.patch](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.messages/patch) | `updateMask` with `text` and `cardsV2`; that an app updates only the messages it made |
| [spaces.members.get](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.members/get), [Membership](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.members) | The address, the scope `chat.bot`, and `state` `JOINED`, `INVITED`, `NOT_A_MEMBER` |
| [Send a message](https://developers.google.com/workspace/chat/create-messages), [private messages](https://developers.google.com/workspace/chat/private-messages) | A reply in a thread by its name; a private message with `privateMessageViewer`, without attachments |
| [Format messages](https://developers.google.com/workspace/chat/format-messages) | The markup a message's text is read with (`*bold*`, `<url\|label>`, `<users/{user}>`, `<users/all>`), and no documented way to escape it; `markupSyntax` (`MARKUP_SYNTAX_CHAT` or `MARKUP_SYNTAX_MARKDOWN`), Markdown the default of new apps, a request's value overriding the app's, and never in an update's `updateMask` |
| [Identify and specify users](https://developers.google.com/workspace/chat/identify-reference-users) | That `domainId` is described nowhere beyond the User resource, and that a Chat user id is the Directory API's |
| [Configure the Google Chat API](https://developers.google.com/workspace/chat/configure-chat-api) | Clearing "Build this Chat app as a Google Workspace add-on", the app's name (25 characters) and description (40), the avatar, interactive features, "Join spaces and group conversations", the HTTP endpoint URL, visibility |
| [Using OAuth 2.0 for Server to Server Applications](https://developers.google.com/identity/protocols/oauth2/service-account) | The assertion's header and claims, an hour at most, the token endpoint, the grant type, the answer and the refusals (`invalid_grant`, `invalid_client`, `unauthorized_client`, `disabled_client`, `deleted_client`) |

## Credentials

The connector [declares](index.ts) five credentials, in the order the setup reads them:

| Id | Secret | Read by |
| --- | --- | --- |
| `projectNumber` | no | `verify`, as the token's audience; the installation's id |
| `serviceAccountEmail` | no | `authorize`, as the assertion's issuer; `bot` |
| `privateKey` | yes | `authorize`, to sign the assertion, and nothing else |
| `customerId` | no | `verify`, against a space's customer |
| `domainId` | no | `verify`, against the person's and the sender's `domainId` |

`sendsWith` names `serviceAccountEmail` and `privateKey`: a change to either exchanges them again, and when Google refuses the assertion it is the key that is forgotten. The key is taken as Google's JSON key file, pasted whole, whose `client_email` must be the address entered, or as the PEM of its `private_key`; a PEM whose line breaks a one-line field dropped, or kept as `\n`, is read too. An RSA key is required, since the assertion is RS256. While a value a step needs is missing or malformed, that step verifies nothing or builds no exchange.

`installationFrom` names `projectNumber`: the project number is entered once, as this credential, and it is also the installation's id, which the request address contains and every token names as its audience. Until it is entered the installation has no address and the configuration names no HTTP endpoint.

## Receiving a delivery

**The authentication audience is the project number.** Google Chat offers two for an app that is not an add-on. With the project number, the token is a JWT that `chat@system.gserviceaccount.com` signs, verified against that account's certificates; with the HTTP endpoint URL, it is an OIDC ID token of Google's, whose audience is the address. The project number was chosen because it is a credential the connector already holds, so `verify` needs nothing but the installation's credentials, and the address cannot drift from what Google was given behind a proxy. The configuration says to choose it.

**The keys.** [`googleChatSigningKeys`](keys.ts) reads `https://www.googleapis.com/service_accounts/v1/metadata/x509/chat@system.gserviceaccount.com`, a JSON object from each key id to a PEM certificate, and keeps each certificate's RSA public key by its id. An answer that is not such an object, or holds no RSA certificate, gives no keys. Google's answer names its lifetime in `Cache-Control`, which the interface does not carry, so the keys are kept an hour; identity reads them again sooner when a token names a key id they lack.

**The token.** [`verify`](token.ts) takes the one `Authorization: Bearer` header, and checks, as Google's library does for its samples: `alg` `RS256` and a `kid` among the keys, no `crit`, the signature, `iss` `chat@system.gserviceaccount.com`, `aud` the installation's project number as a string, `iat` and `exp` present, `exp` less than a day ahead, and the caller's clock between `iat` and `exp` with five minutes of skew either side.

**The token does not cover the event.** Nothing in it names the body, so a token taken from one request could carry another event for its life (an hour in the tests; Google publishes no figure). Two checks narrow that: the event's `eventTime` must lie within the token's life of now, with the skew, so that an old event cannot be sent as new; and a space that names its Google Workspace `customer`, in the event or in its message, must name the installation's `customerId`. Neither proves who wrote the message, and neither says the person is the company's: a space's `customer` is absent in a direct message, and a space of ours may admit other companies' people. So the event's `user.domainId` must be the installation's `domainId`, and the message's `sender`, which `read` holds to be the same user, may name no other; a bot that names no domain is read as a bot. Google does not document how `domainId` relates to the customer ID, so the administrator enters it (see Open). The connector therefore declares `speakerSigned: false`, with the consequences the interface gives it: identity asks the space for the speaker's membership before handing a mention over, every change the person's agent would make and every read that sends their data out waits for their own yes, and an answer that used their data is sent to them alone, as a private message (`privateMessageViewer`) in the space where they asked, until they post it themselves (requirements-agent-permissions, section 11 items 27 and 28 and 13.1, the owner on 2026-11-28).

**Reading.** [`read`](receive.ts) takes the verified delivery.

| Field | From |
| --- | --- |
| `installation` | The token's `aud`, the project number `verify` checked |
| `speaker.platform` | `googlechat` |
| `speaker.workspace` | `user.domainId`, the speaker's Google Workspace domain |
| `speaker.user` | `user.name`, `users/` and the person's id, which must be the message's `sender.name` |
| `conversation` | `space.name`, `spaces/…` |
| `thread` | `message.thread.name`, `spaces/…/threads/…`, in a named space only (`spaceType` `SPACE`, or the deprecated `type` `ROOM`): the Chat API takes `messageReplyOption` "only in named spaces", so in a direct message or a group chat an answer is a message of its own |
| `deliveryId` | `message.name`, `spaces/…/messages/…` |
| `sentAt` | `message.createTime`, else `eventTime` |
| `text` | `message.argumentText`, the text with the app's mentions taken out, else `message.text` |

`MESSAGE` is read, and `ADDED_TO_SPACE` when it carries the message whose mention added the app. In a direct message (`spaceType` `DIRECT_MESSAGE`, the deprecated `type` `DM`, or `singleUserBotDm`) every message is for the app. In a space or a group chat Google sends the app only a mention of it, and the connector still requires a `USER_MENTION` annotation of a user of type `BOT`, since an event names no recipient. A user or sender of type `BOT` reads as `from_a_bot`; a person without `domainId`, someone with a personal Google account, as `outside_installation`; so is every message in a space whose `externalUserAllowed` is true, from the company's own people too, as Slack's connector refuses a channel shared with another company: who reads an answer there is not the company's to say; a slash command, which this app does not declare, and every other event type as `not_a_mention`. An event without a message is taken once by its type, space and `eventTime`. Names that are not the Chat API's resource names, or a message, thread or sender that does not belong to the space and the user, read as `incomplete`. The person's name and address, and everything else Google Chat says about them, are not read (AGP-060).

## Sending

All requests carry the bearer the caller obtained with `authorize`, and go to `https://chat.googleapis.com` alone (`origins`). Spaces, threads and messages are resource names, checked before a path is built from them, so no address is taken from what an event says.

**The bearer.** `authorize` signs, with the service account's key, the assertion Google describes: header `{"alg": "RS256", "typ": "JWT"}`, claims `iss` the account's address, `scope` `https://www.googleapis.com/auth/chat.bot`, `aud` `https://oauth2.googleapis.com/token`, `iat` now and `exp` an hour later; and posts `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` with it to that endpoint (`exchangeOrigin`). The interface gives `authorize` no clock, so the connector is made with one (`googleChatConnector(bot, now)`, the system's by default). `authorized` reads `access_token` and `expires_in`; Google's refusals of the account or its key (`invalid_grant`, `invalid_client`, `unauthorized_client`, `disabled_client`, `deleted_client`) are `revoked`, except an `invalid_grant` whose description says the JWT's times are wrong ("Check your iat and exp values"), which is the workspace's clock and `unknown`; 429 is `rate_limited`, a 5xx `unavailable`.

**Text.** A message's text is read as Google Chat's markup, and Google documents no escape: `<users/all>` would notify everyone in the space and `<url|label>` would make a link. The connector puts a zero-width space after each `<`, which keeps the text looking as written and forms neither. The emphasis markers (`*`, `_`, `~`, backquotes) still format; nothing else is changed. New Chat apps read text as Markdown by default, where a link written in Markdown would make one that shows one address and opens another: every create, update and private message says `markupSyntax` `MARKUP_SYNTAX_CHAT`, which "Format messages" says overrides the app's setting (an update sends it with the text, never in `updateMask`, which Google refuses), and the configuration asks for Markup syntax Chat as well.

**Links** are buttons in one card (`cardsV2`, a `buttonList`), each with its label as plain text on one line and an `openLink` to its HTTPS address, after the text. Cards need app authentication, which every request here has.

**An answer or a state** is `spaces.messages.create` in the space, in the mention's thread with `REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD`. A later state or the answer updates that message with `spaces.messages.patch` and `updateMask=text,cardsV2`, so that buttons an answer adds, or a state does not have, are set either way; the message must belong to the space.

**A private message** is the same create with `privateMessageViewer` `{ "name": "users/…" }`, the speaker: only they and the app see it, in the space and thread where they asked. It carries the link to sign in. Where Google refuses it as `PERMISSION_DENIED` or `NOT_FOUND`, identity posts its notice in the thread in Google Chat's words (`identity.platformLink.privateRefused.googlechat`): write to the app in a direct message, then mention it again.

**Membership.** `spaces.members.get` at `spaces/{space}/members/{id}`, the speaker's numeric id. `JOINED` is a member, and only where the membership's `member.name` is the speaker's own `users/{id}`: another member's, or one that names nobody, proves nothing. Another state, or 404, is not a member.

**Answers.** A message's `name` is its id. `PERMISSION_DENIED` (403) and `NOT_FOUND` (404) are `not_in_conversation`, the app no longer in the space or the space gone; 429 is `rate_limited`; 500, 503 and 504 are `unavailable`; anything else is `unknown`, and Google's words stay inside the connector.

## Private space event source

An opted-in installation polls the authenticated Chat API for one explicitly paired space. The current access setting must be `PRIVATE`, its customer must match the installation, and external users must be disallowed. Current membership, the exact source message and its author are rechecked before displaying content. `spaces.get` requires `chat.app.spaces` to return access settings. Only GET requests can use the event credential. The ordinary `chat.bot` bearer can list human memberships. [Get a space](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces/get) · [List space members](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.members/list)

The durable worker pages through creation, edit and deletion events using an exclusive start and inclusive end frozen across continuation tokens. Batches use a receipt per event and message. Recent windows overlap, and a separate daily pass recovers delayed event IDs within retention after both consents. Thread replies resolve their actual root through the API. Local replies use Google's idempotent client message ID and strict reply option. Public outbox entries contain only internal receipt references. [List space events](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.spaceEvents/list) · [Get a message](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.messages/get) · [Create a message](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.messages/create)

## Open

Each with what is built until it is answered, to be settled by the owner's run against a real Google Workspace (BR5.5):

- **Where an administrator reads the domain id.** Google documents `domainId` as "Unique identifier of the user's Google Workspace domain" and nothing more: no console page shows it, and its relation to the customer ID is not stated. Until the owner's run settles it, the administrator enters it as `domainId`, an installation without it stays pending and receives nothing, and a person of any other domain, or of none, is refused. If it turns out to be derived from the customer ID, the credential goes and the check compares with that.
- **Whether every event carries the user's `domainId`.** The User resource documents it; an event without it is refused, and would leave people unserved.
- **Whether events carry a space's `customer`.** The Space resource documents it for spaces of a Google Workspace customer; the check applies only where it is there, so an event without it is taken.
- **The membership's `{member}`.** The reference names `spaces/{space}/members/{member}` and the email alias; the connector uses the user's numeric id, as membership names are written, and reads 404 as "not a member", which the page does not state.
- **A private message in a direct message or a group chat.** Google's page speaks of "a specific user in the space"; whether `privateMessageViewer` is taken in the others is not said. Where it is refused for any other reason than the app's absence, the speaker gets no link until they mention the app in a space.
- **The zero-width space.** That it keeps Google Chat from reading `<users/all>` as a mention is the reading of the format page, which names no escape; a real space should confirm it.
- **Limits.** Google publishes per-space write quotas and a size for a message's text; the interface has no place for them yet (BRG-053), so nothing is split or slowed here beyond what identity does for `rate_limited`.
- **Google Workspace add-ons.** Since 2025 a new Chat app is built as an add-on unless the box is cleared. An add-on's events, its token (signed for the project's own add-on service account, with the endpoint as audience) and its answers differ; serving them is a later step.
