# Feishu connector implementation plan

## AP9

The [work package](https://github.com/dream-num/open-workspace/issues/469) brings Feishu and Lark behind the interface Slack defined (AGP-089), in both directions of AGP-090 as far as identity already serves them.

- [x] Add to the interface what Feishu needs and Slack did not: a step that opens an encrypted delivery, the exchange of a stored credential for a bearer, and the request beside the answer in `sent`. Extend the contract kit, and keep Slack passing.
- [x] Verify an event's signature within a window, and the check of the request address by the Encrypt Key and the Verification Token. Decrypt with `node:crypto`, checked against Feishu's published example.
- [x] Read `im.message.receive_v1` as a mention: the tenant, the speaker, the text of a text or rich text message with its mention keys named, and the message to reply to. Ignore everything else with a reason from the interface's list.
- [x] Build the requests: the bearer, the bot's identity, a private message, an answer with links, a state, and the update of an earlier card. Read Feishu's answers and refusals.
- [x] Write the configuration an administrator enters in the developer console and where each issued value goes (AGP-091).
- [x] Register `feishu` and `lark`, have identity open deliveries and exchange credentials, and name Feishu's fields on the Admin page in English and Chinese.
- [x] Run AGP-AT-09 through the composed server on SQLite and PostgreSQL against a stand-in: an installation made, the address checked, refused deliveries, an unlinked speaker invited, a mention taken once and handed over, a state, its update and an answer sent.
- [x] Declare the four credentials, `appId`, `appSecret`, `verificationToken` and `encryptKey`, and read them by id in place of two packed secrets. Identity keeps an installation's credentials by the declared ids (migration 257), and Slack declares its own two ([decision on the issue](https://github.com/dream-num/open-workspace/issues/469)).
- [x] Make the app the installation: its id is the App ID of the developer console, which every event's header carries, and the tenant stays the speaker's team.
- [x] Enter the App ID once: the connector says the installation's id is its `appId` credential (`installationFrom`), so creating takes no id and the address appears once the App ID is entered.
- [x] Feishu and Lark long connections, including binary acknowledgements and heartbeat with the existing worker and [local SQLite and PostgreSQL tests](../../apps/api/src/chat-platform-sockets.test.ts).
- [ ] Run against a real Feishu tenant and a real Lark tenant, and settle each point under [Open](DESIGN.md#open).
- [x] Pair signed ordinary messages and replies in one opted-in private group with an unencrypted workspace space. A named Flow can start from this pair. A worker rechecks previously accepted human posts for edits. Both database backends cover duplicate and interrupted deliveries with simulated Feishu and Lark endpoints.
- [ ] Send files in an answer.
- [ ] Serve an app from Feishu's app directory, which is installed in many tenants and obtains its bearer differently.
