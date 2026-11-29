# Open Workspace supplementary requirements: chat platforms, forwarding and their automation

Version: 1.0
Date: 2026-11-28
Main documents: [Chat](requirements-chat.md) v1.2, [Flows](requirements-flows.md), [permissions and consent for agents](requirements-agent-permissions.md)
For: product, the Chat and Flows modules, identity and its chat platform connectors, Admin, testing

Written in English from the owner's draft of 2026-11-28, which was in Chinese, and completed with the owner's answers of the same day (section 9). Where the draft named a platform's mechanism, the platform's current documentation was checked and the result is recorded in section 7; where it differs from the draft, the platform's limit governs what is offered, and the draft's intent is kept. The choices with alternatives are [decision 0071](decisions/0071-chat-bridges.md).

What follows are requirements to implement and accept, not a description of code. Ids, names and protocols are proposals and may change as long as their meaning is kept.

## 1. Goal and scope

People reach the other chat products their company and its partners use, without leaving Open Workspace and without knowing any of those products' ids: they forward one message from Chat, set a conversation to keep forwarding, and build finer rules in Flows. All three use one set of connections and one recipient picker.

The first platforms are **Slack, Microsoft Teams, Google Chat, Discord and Feishu**. DingTalk follows them (AP10's connector is kept and completed later); WeCom (AP11) after it.

| Stage | Delivers |
| --- | --- |
| 1. Forwarding | The recipient picker, "Me", the common outside targets, forwarding one message with its preview |
| 2. One-way automation | A conversation that keeps forwarding its new messages, Flows' trigger on a conversation's message and action that sends one, with the same picker |
| 3. Two-way sync | Ordinary messages and replies from an outside conversation brought back, platform by platform, each only once verified |

Not in scope: federation between Open Workspace deployments; importing an outside product's history; calls. A platform not listed above must not be ruled out: every platform is a connector behind one interface ([decision 0070](decisions/0070-outside-agents-and-tools-in-places.md), AGP-089).

| Term | Meaning |
| --- | --- |
| Platform | An outside chat product: Slack, Teams, Google Chat, Discord, Feishu, later DingTalk and WeCom |
| Connection | What an administrator sets up once for a platform: a webhook for one conversation, or an app (bot) installed in the company's account on that platform |
| Target | One place on a platform a message can go: a channel, a group, a space, or one person where the platform allows direct messages |
| Recipient | Whatever the picker offers: Me, a member of the organization, a conversation in Chat, or a target |
| Forward | Sending a copy of one message to a recipient, once |
| Rule | A conversation's standing instruction to forward its new messages, from Chat's conversation settings or from Flows |
| Sync | A rule that also brings the target's messages and replies back |
| Bridged message | A message in Chat that came from a platform through a sync, shown as its author's name and platform |

## 2. The references

| Product | What we take |
| --- | --- |
| Slack, "Share message" and "Send to yourself" | One menu item that shares a message to a person or channel with an optional note, a preview of what will be sent, and a conversation with oneself |
| Google Chat, "Forward to inbox" and the conversation with oneself | Forwarding a message out of a conversation; a direct message to oneself as a personal place |
| Microsoft Teams, "Share to Outlook" and Workflows | A message sent onward to another product; a channel's message as the trigger of a workflow |
| Each platform's own incoming webhooks and bots | What a webhook can do (post to one conversation) and what needs a bot (mentions, direct messages, reading) |

## 3. Connections and targets

**BRG-001 P0 One place to connect**
An organization's administrator connects platforms in Admin › Connections › Chat platforms, which takes in today's Admin › Apps › Chat platforms (AP8, AP9). A connection is made in the way its use needs:

| Use | Connection | Set up by |
| --- | --- | --- |
| Post to one fixed conversation | The platform's incoming webhook for that conversation (section 7) | Pasting the webhook address and naming the target, such as "Feishu · Sales". The address is a secret: kept in the secret store, never shown again, never in a log |
| Post to many conversations, to people, receive mentions, or sync | The platform's app or bot, installed in the company's account | The installation of AP8 and AP9: the configuration the workspace writes, the credentials the connector declares, the permissions the use needs listed before they are granted |

**BRG-002 P0 Finding a target without its id**
With an app installed, an administrator adds a target by pasting a link to the conversation, from which the workspace reads the platform's workspace and conversation ids (a Slack channel link, a Teams channel link, a Google Chat space link, a Discord channel link, a Feishu group's share link), or by searching names where the app may list conversations. The target is shown as the platform, the workspace on it and the conversation's name: "Univer Slack · #sales". Two targets of the same name show what tells them apart.

**BRG-003 P0 What each target can do, shown**
Every target carries what it can do, from its connection and the connector's declared support: post, post as a reply in a thread, edit a post, receive mentions, receive ordinary messages, direct messages, files. Only what a target can do is offered anywhere: a target reached by a webhook offers sending alone. The connector declares only what it implements and has verified (AGP-090).

**BRG-004 P0 Testing a target**
"Send test message" posts a short message the person can recognize. A failure says why in words: the bot is not in the channel, it may not post there, the webhook was removed, the credentials were refused, the platform limited the rate. The same reasons appear wherever a send fails later.

**BRG-005 P0 What people see**
People who forward or set rules see platforms, workspaces, conversation names and people's names, never a webhook address, a secret or a platform id.

**BRG-006 P1 Who may use which target**
An administrator sets for each target who may send to it (everyone, groups, nobody but rules), and the organization sets which conversations may send outside at all (BRG-034). A guest never sends outside.

## 4. Forwarding one message from Chat

**BRG-010 P0 Forward**
A message's menu has "Forward". The person picks recipients, sees the preview, may add a line of their own, and sends. One forward sends the one message chosen, to each recipient once. Forwarding is a capability (`chat.message.forward`) served over HTTP, MCP, the command line and flows; for an agent it is an act that leaves the workspace when a recipient is outside, and asks first (AGP-031).

**BRG-011 P0 The recipient picker**
One picker, shared by Chat's forward, a conversation's rules and Flows' "Send message":

| Section | Offers |
| --- | --- |
| Me | Always first. By default the person's conversation with themselves in Chat (BRG-012). Where the person has linked an account on a platform that allows direct messages to it, "Me on Feishu" and the like, chosen explicitly |
| People and conversations | Members of the organization, group conversations and spaces in Chat, searched by name |
| Outside conversations | Targets the person may send to (BRG-006), each with its platform and workspace |
| Outside people | Only where the platform allows the app to write to a person, the connection is authorized for it, and the person is reachable; shown with the exact account it reaches before sending |

**BRG-012 P0 A conversation with oneself**
Every person has a conversation with themselves in Chat, shown first in their list once it holds anything: what they forward to "Me", what they note, and what a personal flow "sends to me" lands there, and they can reply, search and forward from it like any conversation. Nobody else can read or join it, apps and the person's agent included unless the person's own grants say so.

**BRG-013 P0 What the recipient will receive**
The preview shows exactly what leaves, per recipient: the message's text as the platform will render it, mentions as names, and each file as what it will be:

| A file in the message | Sent as | When |
| --- | --- | --- |
| A link to it | The default. The link keeps the file's own access: a recipient who may not open it sees the workspace's sign-in or "no access" | Always available |
| A copy of its content | The file itself attached on the platform | Only when the person chooses it for that file, the organization's policy allows copies to leave to that target (BRG-035), and the target can receive files |

The preview says which recipients cannot open a link (outside people and conversations always; members according to their access).

**BRG-014 P0 Where forwarding is not offered**
In an encrypted conversation (CHAT-084), Forward offers only recipients inside the workspace; outside recipients are shown disabled with the reason, and no rule may send outside (owner, 2026-11-28). A guest's Forward offers only what a guest may reach. A message an app posted may be forwarded like any other; a bridged message (BRG-052) may be forwarded inside the workspace, and outside only to its own platform's targets.

**BRG-015 P0 What is recorded**
The audit records who forwarded which message, to which recipients, as link or copy, and the outcome per recipient. The forwarded copy in Chat names the original conversation, its author and its time, and links back to it for those who may read it.

## 5. A conversation that keeps forwarding

**BRG-030 P1 Automatic forwarding in a conversation's settings**
A conversation's settings have "Automatic forwarding". Opened from a conversation, the source is that conversation; the simplest rule needs only a target: "Forward new messages of Sales to Univer Slack · #sales". A rule forwards the messages posted after it is turned on, one way, in order.

**BRG-031 P1 What the rule shows**
The settings show the source, the target, the direction, and who is known to be on each side: the conversation's members, and on the platform the conversation's members as the app can read them, or "unknown" where it cannot. Every member of the source conversation sees, in the conversation's header, that it is forwarding and where.

**BRG-032 P1 Who controls a rule**
Those who manage the conversation create, pause, resume and remove its rules. The organization's administrators see every rule, pause or remove any, and limit which conversations may forward outside (BRG-034). A rule is checked again at every message: a target removed, a connection turned off, a conversation that became encrypted or gained guests where the policy refuses them, stops the rule with its reason, shown in the settings and told to its managers.

**BRG-033 P1 Customizing in Flows**
"Customize in Flows" opens the same rule as a flow, with its source, target and fields; from then on the rule is the flow, listed in the settings as such. One rule never runs twice, as a rule and as a flow.

**BRG-034 P1 Organization policy**
Administrators set whether conversations may send outside at all, which conversations or spaces may (all, those of chosen groups, none), whether conversations with guests may, and which targets each may reach. Administrators explicitly bind each eligible group conversation or space to an organization department. Adding people from other departments preserves the association. An unbound conversation cannot forward outside in chosen-groups mode. [Owner decision](https://github.com/dream-num/open-workspace/issues/506#issuecomment-7252186502).

**BRG-035 P1 Files leaving**
Administrators set whether file copies may be sent to outside targets, per target or for all, and the largest size. Without that, files leave as links only, whatever a person or rule chooses.

## 6. Flows

**BRG-040 P1 The trigger "A conversation receives a message"**
Choose a platform and the conversation (Chat's own included), then optionally narrow by who wrote it, whether it mentions the app, and words it contains. Where the platform delivers only mentions to the app (section 7), the trigger says so and offers no more.

**BRG-041 P1 The action "Send message"**
Recipients from the picker; the text fixed or built from earlier steps' fields. A personal flow may send to "Me". A flow shared in the organization names fixed recipients or recipients from its data, such as "the record's owner", and never "the person running it".

**BRG-042 P1 Preview before saving**
Both a conversation's rule and a flow show, before they are saved, the message they would send for an example input, per recipient, as BRG-013.

**BRG-043 P1 What stays in the workspace**
Fields a flow does not put in its message do not leave: "when a quote for Japan is approved, send only the customer's name and the quote's number to #sales-japan; the amount stays here" is one flow.

## 7. The platforms

What each platform offers, from its documentation as of 2026-11-28. A connector offers only what its platform allows and it has verified.

| Platform | Post to one conversation without an app | App or bot | Mentions to the app | Ordinary messages to the app | Direct messages |
| --- | --- | --- | --- | --- | --- |
| Slack | Incoming webhook per channel | Slack app (AP8) | Events API | Events API with the channel history scopes; channels shared with other companies (Slack Connect) are refused | Yes |
| Microsoft Teams | A "Workflows" webhook. The older Office 365 connector webhooks are retired (May 2026), and a Workflows webhook posts as "Workflows", without the sender's name or icon | Teams app with a bot (Azure Bot Service), AP12 | Yes | With the resource-specific consent permission to read a team's channel messages | To people who have the app |
| Google Chat | Incoming webhook per space | Chat app in the company's Google Workspace | Yes | Through a Google Workspace Events subscription, delivered by Google Cloud Pub/Sub: a connection needs a Google Cloud project | To people who have added the app |
| Discord | Channel webhook, which may set the post's name and avatar | Bot in the company's server | Only over Discord's Gateway, a connection the workspace keeps open (BRG-060); mentions and direct messages need no special permission | Over the Gateway, with Discord's privileged "Message Content" permission enabled for the bot | To people who share a server with the bot |
| Feishu | Custom bot webhook per group, with its signature check | App bot (AP9) | Yes | With the permission to read all group messages | To people of the tenant |

**BRG-050 P0 Each connector by the same contract**
Every platform's connector implements AP8's interface and its contract tests: verified deliveries taken once, the speaker's statement, the credentials it declares, sends built without credentials, what it supports declared truthfully.

**BRG-051 P1 Mentions in outside conversations**
In an outside conversation the app is in, a mention of the workspace's app runs as AP8 defines: the speaker is the platform's signed statement, linked once to a member. The work is that member's own asking (requirements-agent-permissions 13.1) only on a platform whose statement of who spoke is signed with the message or arrives over a connection the workspace opened (Slack, Feishu, Discord). On one where it is not (Microsoft Teams, Google Chat, DingTalk's HTTP mode), the speaker must be a member of the conversation, every write, send or delete and every read that sends their data out waits for their own confirmation in the workspace, and an answer that used their data goes to them alone until they post it (requirements-agent-permissions, section 11, items 27 and 28); what the bot may post in the conversation does not let everyone in it read what the member may read. A company's own bot may also call the workspace's MCP endpoint as an outside agent (AP6), under its own grants.

**BRG-052 P2 Two-way sync, platform by platform**
A rule may also bring the target's new messages and replies back into the conversation, once the target's connection can receive ordinary messages. The two sides' messages and threads are paired; a message is delivered once on each side; a message that came from the other side is never sent back; a reply goes to the paired thread; failures are retried in order, and a paused rule resumes from where it stopped. A message from the platform appears as its author's name and platform, "Ada Chen (Slack)", posted by the rule: the author has no account, is no member, and opens no workspace file (owner, 2026-11-28). Edits and removals follow on each side where both platforms allow. A platform's sync is offered only once these are verified for it.

**BRG-053 P1 Rate and size limits**
Each connector declares its platform's limits on rate and message size; long messages are split or shortened with a link back, as the connector declares, and sending waits within the rate rather than failing.

## 8. Without models, and agents

**BRG-060 P0 No model needed**
Forwarding, notifications, rules, Flows' sending and sync work on a deployment without any model (AGP-072). A bot is the app's identity on a platform for sending and receiving; an agent is called only when a person asks for understanding, analysis or work.

**BRG-061 P0 Connections the workspace keeps open**
Where a platform delivers events only over a connection the receiver opens (Discord's Gateway, DingTalk's Stream mode), the workspace's workers keep one connection per installation: one machine of a cluster holds it at a time, another takes it over when that machine stops, and Admin shows its state. A deployment then needs no public address to receive from that platform (owner, 2026-11-28; decision 0071).

**BRG-062 P0 Who is speaking, and what they may see**
Whatever the bot may post in a conversation, work on the workspace's files or business is done as the verified speaker, within that person's own access and grants; a bot that may post in the sales group gives nobody in it the right to read the quote.

## 9. Settled by the owner on 2026-11-28

1. "Me" is a conversation with oneself in Chat, which can be replied in and searched (BRG-012).
2. An encrypted conversation forwards only inside the workspace and keeps no rule that sends outside (BRG-014).
3. Platform connections that the receiver must open run in the workers, one machine holding each installation's connection (BRG-061).
4. In a sync, an outside author appears as their name and platform, with no account (BRG-052).
5. DingTalk follows the first five platforms.

## 10. Acceptance

| Id | Scenario |
| --- | --- |
| BAT-01 | An employee who knows no platform id forwards one message from Chat to "Me", to a colleague, to "Univer Slack · #sales" and to "Feishu · Sales" (a webhook target); the preview shows the text and each file as a link; each recipient receives it once; the audit lists each. Over HTTP and MCP on both databases, the platforms as stand-ins |
| BAT-02 | A file copy is refused until the organization allows copies to that target, then sent; a recipient outside who opens the link meets the sign-in |
| BAT-03 | Forward in an encrypted conversation offers only inside recipients, with the reason; a guest's Forward offers no outside target |
| BAT-04 | A webhook target offers only sending; "Send test message" reports a removed webhook in words; nobody but the administrator ever sees its address |
| BAT-05 | A conversation's manager sets "Forward new messages to #sales"; later messages arrive once and in order; members see where it forwards; the administrator pauses it; turning the conversation encrypted stops it with its reason |
| BAT-06 | "Customize in Flows" turns the rule into a flow that sends only the customer's name and the quote's number; the amount does not leave; the rule never also runs |
| BAT-07 | A personal flow sends to "Me"; a shared flow cannot |
| BAT-08 | With no model configured, BAT-01, BAT-05 and BAT-06 pass |
| BAT-09 | Per platform, a mention in an outside conversation runs as the linked speaker (AGP-AT-09) |
| BAT-10 | Per platform with sync: messages and replies pair, nothing loops, a paused rule resumes, an outside author shows as "name (platform)" and opens nothing |
| BAT-11 | A Discord installation receives a mention through a connection the workers keep; stopping the machine holding it, another takes it over and nothing is lost or taken twice |
