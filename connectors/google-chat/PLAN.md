# Google Chat connector implementation plan

## BR5

The [work package](https://github.com/dream-num/open-workspace/issues/504) brings Google Chat behind the interface Slack defined and Feishu and Teams extended (BRG-050, AGP-089), in both directions of AGP-090 as far as identity already serves them (BRG-051).

- [x] Take the interface's additions Teams needs from PR #512 as they are, since Google Chat needs the same: keys a platform publishes, a bot named by a credential, a speaker the platform does not sign with the message and its membership, and the run that asks its person before any change. No other mechanism is added.
- [x] Read the certificates of `chat@system.gserviceaccount.com`, keeping each certificate's public key.
- [x] Verify the token on an event as Google's samples do, with the event's time within the token's life and the space's customer the installation's.
- [x] Read `MESSAGE`, and `ADDED_TO_SPACE` with a message, as a mention: the speaker's Google user id and domain, the text without the app's mention, the space, the thread and the message. Ignore everything else with a reason from the interface's list.
- [x] Build the requests: the service account's assertion for a bearer, the speaker's membership, a private message, an answer with links, a state, and the update of an earlier message. Read Google's answers and refusals.
- [x] Write the configuration: the Chat API's configuration, the service account, and where each credential is read (AGP-091).
- [x] Register `googlechat`, name its fields on the Admin page in English and Chinese, and add the runbook `admin-google-chat`.
- [x] Run AGP-AT-09 through the composed server on SQLite and PostgreSQL against stand-ins: an installation made, a refused key, refused deliveries, a speaker outside the space, an unlinked speaker invited, two speakers linked, a mention taken once and handed over, a state, its update and an answer sent; and a body forged under a captured token, whose change waits for its person's yes.
- [x] Take #512's reviewed mechanism by merging its branch, in place of the copies first taken: `speakerSigned` declared `false` as the now required boolean, open-world reads asked, the asked call's input shown, and an answer that used the person's data kept for them alone (requirements-agent-permissions, section 11 items 27 and 28). Hold a membership to the speaker's own `users/{id}`.
- [x] Run the private-first answer through the composed server on SQLite and PostgreSQL with the real Copilot: a body forged under a captured token names Bob, his agent reads his files, nothing of it reaches the space, Bob gets it privately, Ada can neither read nor post it, and Bob's own post reaches the thread once.
- [x] A space's incoming webhook uses the shared send-only target in BR2.
- [x] Read ordinary private-space events with the Chat API under explicit app and space-manager consent (BR9). The worker handles pagination, late events, edits, removals and current membership. A live customer's consent and scopes are checked in Admin.
- [ ] Run against a real Google Workspace, and settle each point under [Open](DESIGN.md#open).
- [ ] Send files in an answer.
- [ ] Serve a Chat app built as a Google Workspace add-on, whose events and token differ.
