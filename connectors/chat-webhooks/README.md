# Chat webhooks

Each chat platform's incoming webhook, which posts to one conversation without an app: the addresses each platform gives, the post of a text, and the reading of the platform's answer as a reason in words.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work package | BR2 in the [roadmap](../../docs/roadmap.md) |
| Requirements | BRG-001, BRG-003, BRG-004, BRG-053 |
| Read first | [Requirements on chat platforms](../../docs/requirements-chat-bridges.md), section 7; [decision 0071](../../docs/decisions/0071-chat-bridges.md) |
| Depends on | `platform/core` for the webhook's interface (`chat-platform-targets.ts`) and `platform/server-core` for the chat platform registry |
| Today | BR2: the connector registers the incoming webhooks of Slack, Microsoft Teams (a Workflows webhook), Google Chat, Discord, Feishu and Lark with the server's chat platform registry; the identity module keeps the targets made from them. Each takes only its platform's own HTTPS address, posts a text cut to its platform's length that mentions nobody, signs a Feishu or Lark post where the bot checks signatures, declares its platform's rate, and reads each answer as sent, removed, may not post, credentials refused or rate limited (`webhooks.test.ts`). |

## Owns

- Which addresses are each platform's webhook: host, path and query, nothing else
- The body of a post on each platform, and Feishu's and Lark's signature
- Each platform's limits on a post's length and on the posts per span of time
- The reading of each platform's answer, whose words stay here

## Offers to others

`chatWebhooks`, a server module that registers each webhook with `CHAT_PLATFORMS.registerWebhook`. Each is a `ChatWebhook` of [`platform/core/src/chat-platform-targets.ts`](../../platform/core/src/chat-platform-targets.ts): `check(address)`, `post(address, text, secrets, now)`, `posted(response)`, `secrets`, `limits` and, for Google Chat, `unit(address)`. `./testing` exports an address of each platform's shape for tests; none is a real webhook.

| Platform | Address | Post | Rate |
| --- | --- | --- | --- |
| Slack | `https://hooks.slack.com/services/T…/B…/…` | `text`, escaped | 1 a second |
| Microsoft Teams | A Workflows trigger on `prod-NN.<region>.logic.azure.com` or `<environment>.environment.api.powerplatform.com`, signed by `sig`; the commercial cloud only | A message with one Adaptive Card | 4 a second |
| Google Chat | `https://chat.googleapis.com/v1/spaces/<space>/messages?key=…&token=…` | `text` in Chat's markup, no `<users/…>` read | 1 a second per space |
| Discord | `https://discord.com/api/webhooks/<id>/<token>` | `content` with no mentions allowed, `wait=true` | 5 in 2 seconds, 30 a minute |
| Feishu, Lark | `https://open.feishu.cn/open-apis/bot/v2/hook/<token>`, `open.larksuite.com` for Lark | A rich text of `text` elements, with `timestamp` and `sign` where the bot checks signatures | 5 a second, 100 a minute |

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| BR2 | The five platforms' webhooks, checked, posted and read (BRG-001, BRG-003, BRG-004, BRG-053) | implemented on `wp/br2-targets`: `webhooks.test.ts`; BAT-04 through identity over HTTP and MCP on SQLite and PostgreSQL (`apps/api/src/chat-targets.test.ts`) |
| Later | Posts to a real webhook of each platform | the owner's: the tests use stand-ins |

## Rules here

- An address is a credential. It is checked here and posted to; a refusal never repeats it
- Nothing but the platform's own HTTPS host is posted to, on the default port, without a user or a query the platform does not use
- A text mentions nobody and formats no link the platform would expand
- What the platform answers is read here and said as a reason; its words never leave
