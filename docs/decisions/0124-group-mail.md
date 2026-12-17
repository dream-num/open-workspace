# 0124 Separate group mail from member mail

Date 2026-12-17. BP25, GRP-002, GRP-005, GRP-007, MAIL-020 and MAIL-021. Decision stages are discuss and review.

## Context

A support desk needs to accept messages from customers. Giving the same permission to each worker would also expose their personal address. Sending as a team needs an explicit grant, including for an owner who manages the discussion.

## Decision

An administrator chooses the organization, a department subtree, the members of a group or a person to configure individual mailboxes. The configuration service resolves each key using existing priorities and locks. The group address is a separate, opt-in target. Its mailbox rules inherit from the organization. Changing that address never grants a member a personal exception. To send externally as a group, both the actor and the address must be allowed to send externally. Only active, eligible members can use the identity. A group role alone grants no organization privilege. Pausing an address disables external delivery and sending as the group while retaining internal discussions and the saved choices. A renamed address needs explicit reactivation. The administrator assistant reads the target and the source of each rule before proposing changes.

Native SMTP consults the workspace after DATA, when it has the recipient, envelope sender, parsed author, message references and authentication results. Mail keeps reply metadata under the existing delivery retention policy. A subject prefix has no authority. A reply must reference an accepted message for that receiving address and come from one of its recipients. The server checks sender authentication for restricted external delivery outside local test mode. A group reply may reuse the prior discussion only for that group.

## Consequences

The organization module resolves current membership, subscription and moderation. Mail controls the SMTP envelope and maps directory users to native mailboxes. Visible To and Cc fields keep the list address. Individual subscriptions do not add names to those headers. Public SMTP list delivery uses local native bindings. External contacts can write or reply according to the address policy without being enrolled. Sending as a list files the message in the sender's Sent folder and records the discussion. A shared mailbox with shared folders and a password is unnecessary for a list.

A deployment must update the native daemon together with the API and configure its authenticated gateway. Unmanaged remote providers receive mail independently of this gateway. No org chart or second directory hierarchy is introduced.
