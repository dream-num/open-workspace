# Slack connector implementation plan

## AP8

The [work package](https://github.com/dream-num/open-workspace/issues/455) covers both directions of access in AGP-090.

- [x] Define the connector interface and its test kit. Verify Slack signatures, recognize challenges, mentions and retry ids, build answer requests, state requests and the app manifest, and read Slack's send results. The shared tests exercise the connector clauses of AGP-AT-09.
- [x] Register Slack for identity's installation capabilities and signed HTTP receiver. Migration 240 stores installations and claims each delivery once before acknowledgement. The outbox carries the mention hand-over without its text.
- [ ] Hand received mentions to AP6 tasks and send their progress and answers.
- [ ] Link a Slack account by workspace sign-in and apply that speaker's delegation (AGP-060, after AP1 and AP2). Exercise the unlinked-speaker case and AGP-AT-03 for two linked speakers. People outside the installing organization remain unserved until AGP-060 defines how to link their accounts.
- [ ] Add the organization's Admin setup page after its reference captures are on the issue. Verify the generated manifest against a live Slack installation.
- [ ] Run scheduled team work as the organization's service account (AGP-061).
