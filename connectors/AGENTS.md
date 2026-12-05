# Working in `connectors/`

This applies together with the [repository guide](../AGENTS.md).

- A connector implements a provider interface that a module's contracts define, and states what it supports. What it lacks is switched off, never imitated.
- It runs the contract tests of that interface.
- Nothing the outside system says about who the user is or what they may do is trusted: identity comes from the workspace's session, and the source's own answer can only narrow access.
- Its credentials are secrets, referred to and never written into configuration, logs or events.
- The plans: [storage](storage/README.md), [nextcloud](nextcloud/README.md), [Slack](slack/README.md), [Feishu and Lark](feishu/README.md), [DingTalk](dingtalk/README.md), [WeCom](wecom/README.md), [Microsoft Teams](teams/README.md), [Google Chat](google-chat/README.md), [Discord](discord/README.md), [chat platforms' webhooks](chat-webhooks/README.md).
