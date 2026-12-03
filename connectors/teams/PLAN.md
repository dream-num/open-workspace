# Teams connector implementation plan

## BR4

The [work package](https://github.com/dream-num/open-workspace/issues/503) brings Microsoft Teams behind the interface Slack defined and Feishu extended (BRG-050, AGP-089), in both directions of AGP-090 as far as identity already serves them (BRG-051).

- [x] Add to the interface what Teams needs and the others did not: keys the platform publishes, read in steps and handed to `verify`, and a bot named by a credential where there is no lookup. Hand the installation's id to the manifest. Extend the contract kit, and keep Slack and Feishu passing.
- [x] Read the Bot Framework's OpenID metadata and its keys, keeping each key's endorsements.
- [x] Verify the token on an activity by every requirement Microsoft lists, the service address being Microsoft's, and the tenant being the installation's.
- [x] Read a message activity as a mention: the tenant, the speaker's Entra object id, the text with mentions named, the conversation at its service address and the message to reply to. Ignore everything else with a reason from the interface's list.
- [x] Build the requests: the bearer from the app's own tenant, a private message in the speaker's personal chat, an answer with links, a state, and the update of an earlier message. Read Microsoft's answers and refusals.
- [x] Write the configuration: the Azure Bot, the portal's name for each credential, and the Teams app's `manifest.json` once the App ID is known (AGP-091).
- [x] Register `teams`, have identity read the keys and name the bot, and name Teams' fields on the Admin page in English and Chinese.
- [x] Run AGP-AT-09 through the composed server on SQLite and PostgreSQL against stand-ins: an installation made, refused deliveries, an unlinked speaker invited, two speakers linked, a mention taken once and handed over, a state, its update and an answer sent.
- [x] The review and the owner's answer of 2026-11-28: `speakerSigned` false, so changes wait for the person's own yes; the speaker's membership asked before a hand-over; the private reply in two steps, with a neutral notice in the thread where the app is not installed for the person; `unavailable` for what Teams asks to retry; the bearer's `origins` and the exchange's origin; a delivery named by its conversation and id; the activity's time within the token's life; `crit` refused; 403 for a key that does not endorse Teams; keys read again only for an unknown key; the app's version and its Chinese texts.
- [x] A Teams Workflows webhook as a send-only target, in BR2's target model.
- [x] Offer individually paired private channel reads through Graph application RSC, with local SQLite/PostgreSQL qualification of source authorization, thread projection, visible edits and deletion, and native Flow wake-up. The live private-channel trial belongs to the tenant administrator.
- [x] Bind optional Bot writes to the signed service address and current Graph original of one company-only channel. A space manager opts into a separate two-way grant. Exercise ordered roots, replies, revisions, limits, lost receipts and revocation through both databases and the production client.
- [ ] Run against a real tenant, and settle each point under [Open](DESIGN.md#open).
- [ ] Send files in an answer.
- [ ] Serve GCC High and DoD, which have sign-in, keys and service addresses of their own.
