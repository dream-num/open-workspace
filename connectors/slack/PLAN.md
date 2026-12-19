# Slack connector implementation plan

## AP8

The [work package](https://github.com/dream-num/open-workspace/issues/455) covers both directions of access in AGP-090.

- [x] Define the connector interface and its test kit. Verify Slack signatures, recognize challenges, mentions and retry ids, build answer requests, state requests and the app manifest, and read Slack's send results. The shared tests exercise the connector clauses of AGP-AT-09.
- [x] Register Slack for identity's installation capabilities and signed HTTP receiver. Migration 240 stores installations and claims each delivery once before acknowledgement. The outbox carries the mention hand-over without its text.
- [x] Hand a verified delivery to one personal agent task through the AP6 port. For reusable grants, send the first state to the thread, edit it for later states and post the answer. A missing model produces one private notice.
- [x] Send an unlinked speaker a private confirmation address and resolve each linked participant through their signed-in workspace account (AGP-060, account-resolution half of AGP-AT-03).
- [x] Bind the installation's reply grant and the signed delivery to the linked speaker. Exercise separate task histories and file links under the reader's own access.
- [x] Complete the single-use child send with AP2's root receipt (#459) and link the waiting state to Identity's private task page.
- [x] Run the speaker's own agent with the real Copilot from a signed Slack mention, decide its approval on the private task page through AP6's answer operation, and post the answer in the thread ([end-to-end test](../../apps/api/src/chat-platform-slack.test.ts), both databases).
- [x] Identify the bot from its token and manage the organization's installations in Admin.
- [x] Verify the setup screens in Chrome at both sizes (on the owner's Mac runner (Chrome, production build, SQLite), 2026-11-27).
- [x] Slack Socket Mode and direct messages with the existing worker and [local SQLite and PostgreSQL tests](../../apps/api/src/chat-platform-sockets.test.ts).
- [ ] Verify the generated manifest against a live Slack installation (the owner's).
- [x] Run scheduled team work as the organization's service account (AGP-061), posted through Slack with each file as a labeled link ([schedule scenarios](../../apps/api/src/chat-platform-schedules.test.ts)).

- [x] BR3. Share selected, authorized Drive uploads in one channel post, with one final completion after the byte and policy checks. BAT-02 exercises the staged upload alongside an unchanged native Drive link on SQLite and PostgreSQL.
