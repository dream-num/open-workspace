# 0071 Forwarding, rules and sync to chat platforms share one set of targets and one picker; connections a platform needs open are kept by the workers

Date: 2026-11-28. Status: accepted, by the owner's draft of that day and answers to the lead's questions ([requirements-chat-bridges.md](../requirements-chat-bridges.md), section 9). Extends [decision 0070](0070-outside-agents-and-tools-in-places.md) (each chat platform is a connector behind one interface); replaces nothing.

## Context

The owner asked for messages to reach the chat products companies already use: Slack, Microsoft Teams, Google Chat, Discord and Feishu first, DingTalk after them. People should forward one message from Chat, set a conversation to keep forwarding, and build finer rules in Flows, without knowing any platform's ids and without a model.

AP8 and AP9 built installations of a platform's app, with their credentials, the speaker's link and replies to a mention. What was missing: a place for webhooks that post to one conversation without an app, a target that a person can pick by name, the picker itself, a person's own place to send to, rules that keep forwarding, and a way to receive from platforms that deliver only over a connection the receiver opens.

The platforms differ in ways that decide what can be offered (requirements section 7): Teams retired its connector webhooks in May 2026 in favour of Workflows webhooks that post under a fixed name; Google Chat delivers a space's ordinary messages only through a Workspace Events subscription on Google Cloud Pub/Sub; Discord delivers messages only over its Gateway, a WebSocket the bot opens, and ordinary messages only with a privileged permission; Feishu, Slack and Teams deliver to an HTTP address.

## Decision

1. **Targets are one model.** A target is a place on a platform reached through a connection: a webhook for one conversation, or an installed app with the conversations it may reach. Each target declares what it can do, and only that is offered. Webhook addresses are secrets in the secret store; people see names.
2. **One picker.** Chat's Forward, a conversation's rules and Flows' "Send message" use one recipient picker with Me, people and conversations in Chat, outside conversations and, where a platform allows it, outside people.
3. **Me is a conversation with oneself in Chat.** It can be replied in, searched and forwarded from; nobody else can read it.
4. **Encrypted conversations stay inside.** Their messages are forwarded only to recipients in the workspace, and no rule sends them outside, since the server cannot read them and would have to be handed their text.
5. **A rule is one rule.** A conversation's automatic forwarding and its customization in Flows are the same rule, run once; the rule is checked again at each message.
6. **Bridged messages have no accounts.** In a sync, an outside author appears as their name and platform, posted by the rule; they are not members and open nothing in the workspace.
7. **Connections the receiver must open are kept by the workers.** For Discord's Gateway and DingTalk's Stream mode, the workers keep one connection per installation; a lease lets one machine of a cluster hold each, and another takes it over when that machine stops. It needs no public address, and it is not a heavy service of decision 0016: it is a connection, not a computation.
8. **No model is needed** for forwarding, rules, sending from Flows or sync; an agent runs only when a person asks for one.
9. **Order.** Forwarding first, then one-way rules and Flows, then sync platform by platform, each only once verified. DingTalk follows the first five platforms.

## Alternatives

- **A "Saved" list instead of a conversation with oneself.** Simpler, but nothing could be replied to or searched with the rest of Chat, and Flows would need a second place to send to.
- **Allowing an encrypted conversation's message to be forwarded outside after a warning.** It keeps convenience, and gives up what encryption promises for that message.
- **Discord sending only.** No Gateway to keep, but no mentions and no sync on Discord, and DingTalk's Stream mode would still need the same machinery.
- **Guest accounts for outside authors.** They would fit every place that expects an account, and fill the organization with people who never sign in, each a member to govern.

## Consequences

- Admin › Connections › Chat platforms takes in today's Admin › Apps › Chat platforms, with webhook targets beside app installations.
- `platform/core` gains the target, recipient and rule contracts; Chat gains Forward, the conversation with oneself, automatic forwarding and bridged messages; Flows gains the trigger and the action; identity's connectors gain sending to targets, and the ones that receive over a kept connection gain it in the workers.
- Each platform's sync is offered only when its connector declares it verified.
