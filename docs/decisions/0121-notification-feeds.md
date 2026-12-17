# 0121 Show existing notifications in Chat and Drive

Date 2026-12-17. PEO-005, PEO-006, GLB-021 and GLB-025. This serves the notice, discuss and carry out stages.

## Decision

Use one delivery record per recipient and event. The notifications module provides the list and its filters. A client manifest declares which sources belong to the app and can provide a lazy action component. Each server module declares its protected notification resources and remains responsible for authorizing actions. A filter never grants access.

Chat retains its own message history and independent thread read positions. Its Mentions view merges that history with mentions from the installed apps. A position change clears covered deliveries, including a delayed delivery made after the read. An individual alert never moves the reader past other messages. Without Notifications, Chat still shows its own mentions.

## Alternatives and consequences

Posting a second message into a bot conversation would introduce a second retention policy, unread count and permission check. A fixed list of apps in Chat would couple it to optional modules. Manifest contributions keep the module graph acyclic. Each host now needs to handle missing contributions and each resource owner must recheck visibility when an action runs.

See the [notification design](../../modules/notifications/DESIGN.md#reading-delivery-records-in-other-apps) and [interaction rules](../ui/notifications.md#chat-apps-mentions-and-drive-activity).
