# Slack connector implementation plan

## AP8

The [work package](https://github.com/dream-num/open-workspace/issues/455) covers both directions of access in AGP-090.

- [x] Define the connector interface and its test kit. Verify Slack signatures, recognize challenges, mentions and retry ids, build answer requests, state requests and the app manifest, and read Slack's send results. The shared tests exercise the connector clauses of AGP-AT-09.
- [x] Register Slack for identity's installation capabilities and signed HTTP receiver. Migration 240 stores installations and claims each delivery once before acknowledgement. The outbox carries the mention hand-over without its text.
- [ ] Hand received mentions to AP6 tasks and send their progress and answers.
- [x] Send an unlinked speaker a private confirmation address and resolve each linked participant through their signed-in workspace account (AGP-060, account-resolution half of AGP-AT-03).
- [ ] Apply the grant and the speaker's delegation with AP1 and AP2.
- [x] Identify the bot from its token and manage the organization's installations in Admin.
- [ ] Verify the setup screens in Chrome and the generated manifest against a live Slack installation.
- [ ] Run scheduled team work as the organization's service account (AGP-061).
