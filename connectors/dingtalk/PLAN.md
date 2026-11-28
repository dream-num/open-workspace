# DingTalk connector implementation plan

## AP10

The [work package](https://github.com/dream-num/open-workspace/issues/494) brings DingTalk behind the interface Slack defined and Feishu extended (AGP-089), in both directions of AGP-090 as far as identity already serves them.

- [x] Add to the interface what DingTalk needs and Slack and Feishu did not: the header that carries the bearer, the id of a signature that covers the time alone, the credentials that are no secret for identification, and the request beside the answer in `identified`. Extend the contract kit, and keep Slack and Feishu passing.
- [x] Verify a delivery's `timestamp` and `sign` with the Client Secret within an hour, and give the signature's id. Take each signature with one delivery in identity, kept and purged with the deliveries (migration 268).
- [x] Read a robot's text message as a mention: the robot code, the speaker's organization and `userId`, a mention in a group, a message written to the robot, and the `msgId`. Ignore everything else with a reason from the interface's list.
- [x] Build the requests: the access token, the robot query that identifies the robot, a message to a group and a message to one person, as plain text. Read DingTalk's answers and refusals.
- [x] Write the configuration an administrator enters in the developer console and where each value goes (AGP-091), and the runbook for an administrator's agent.
- [x] Register `dingtalk`, name its fields on the Admin page in English and Chinese, and run AGP-AT-09 through the composed server on SQLite and PostgreSQL against a stand-in.
- [x] After review: accept one spelling of a signature and take it by its bytes, with the case in the contract kit; pin the installation to the organization its first verified post names (migration 269); declare the origin the connector sends to.
- [x] After batch 22: take main's mechanism for a speaker the message does not prove, as Teams and Google Chat do (requirements-agent-permissions, section 11 items 27 and 28; BRG-051). Declare `speakerSigned: false`, ask DingTalk whether the speaker is in the group before a hand-over and fail closed on any other answer, take a direct conversation as the speaker's own, add `qyapi_chat_read` to the configuration, word the refused private reply for DingTalk, and show with [the runs test](../../apps/api/src/chat-platform-dingtalk-runs.test.ts) on SQLite and PostgreSQL that a forged body changes nothing without its person's yes, an approved change runs once, the answer stays private until posted, nobody else can answer or post, and a non-member makes nothing. The connector's `origin` became main's `origins` and `exchangeOrigin`.
- [ ] Run against a real DingTalk tenant, and settle each point under [Open](DESIGN.md#open).
- [ ] Links and files in an answer, and states that change in place, through a card DingTalk updates.
- [ ] Stream mode, the next step and then the default (see Open): its connection held in the workers, one machine per installation, taken over on failure.
