# Discord connector implementation plan

## BR6

The [work package](https://github.com/dream-num/open-workspace/issues/505) brings Discord behind AP8's interface (BRG-050), received over a connection the workers keep (BRG-061).

- [x] The connector: the seal and its verification, `MESSAGE_CREATE` read as a mention or a direct message, the requests and Discord's answers, the private message in two steps, the configuration for the Developer Portal; the shared contract tests.
- [x] The Gateway: Hello, heartbeats and zombies, Identify with three intents, READY's application checked, Resume and replay, Reconnect, Invalid Session, close codes; tested against a stand-in that speaks its frames (`gateway.test.ts`).
- [x] Registration with the Gateway as `keep`; AGP-AT-09 and BAT-09 over HTTP and MCP on SQLite and PostgreSQL, BAT-11 on PostgreSQL (`apps/api/src/chat-platform-discord.test.ts`).
- [x] The runbook `admin-discord`.
- [ ] A channel webhook as a send-only target, once BR2's targets are on the main line.
- [x] BR8 personal mention source in company text and announcement channels, including native channel visibility, event receipt, queued retry and withdrawal on both workspace databases.
- [ ] Run against a real Discord server, and settle each point under [Open](DESIGN.md#open).
- [ ] Files in an answer.
