# DingTalk connector implementation plan

## AP10

The [work package](https://github.com/dream-num/open-workspace/issues/494) brings DingTalk behind the interface Slack defined and Feishu extended (AGP-089), in both directions of AGP-090 as far as identity already serves them.

- [x] Add to the interface what DingTalk needs and Slack and Feishu did not: the header that carries the bearer, the id of a signature that covers the time alone, the credentials that are no secret for identification, and the request beside the answer in `identified`. Extend the contract kit, and keep Slack and Feishu passing.
- [x] Verify a delivery's `timestamp` and `sign` with the Client Secret within an hour, and give the signature's id. Take each signature with one delivery in identity, kept and purged with the deliveries (migration 268).
- [x] Read a robot's text message as a mention: the robot code, the speaker's organization and `userId`, a mention in a group, a message written to the robot, and the `msgId`. Ignore everything else with a reason from the interface's list.
- [x] Build the requests: the access token, the robot query that identifies the robot, a message to a group and a message to one person, as plain text. Read DingTalk's answers and refusals.
- [x] Write the configuration an administrator enters in the developer console and where each value goes (AGP-091), and the runbook for an administrator's agent.
- [x] Register `dingtalk`, name its fields on the Admin page in English and Chinese, and run AGP-AT-09 through the composed server on SQLite and PostgreSQL against a stand-in.
- [ ] Run against a real DingTalk tenant, and settle each point under [Open](DESIGN.md#open).
- [ ] Links and files in an answer, and states that change in place, through a card DingTalk updates.
- [ ] Stream mode, if the owner prefers it to the HTTP address (see Open).
