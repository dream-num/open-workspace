# Chat webhooks implementation plan

## BR2

The [work package](https://github.com/dream-num/open-workspace/issues/501).

- [x] Declare a platform's webhook in the core (`ChatWebhook`) and register webhooks beside the apps' connectors.
- [x] Slack's incoming webhook, a Teams Workflows webhook, a Google Chat space's webhook, a Discord channel webhook, a Feishu and a Lark custom bot with its signature: the address each takes, its post and the reading of its answer (`webhooks.test.ts`).
- [x] Each platform's limits on length and rate, for the sender.
- [ ] Post to a real webhook of each platform (the owner's).
