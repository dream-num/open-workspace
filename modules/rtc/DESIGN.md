# Calls design

Chat and Meet can share this service. Selecting Meet installs Calls. Selecting Chat alone keeps text chat independent of the call service.

The install-time dependency list is in [module.json](module.json). Its [server manifest](server/index.ts) is discovered by the API entry. Leaving the feature out removes its manifest from the generated module list.

R3 and R4 add signaling and media transport.

The product contracts are in [Calls, Meet and meeting records](../../docs/requirements-rtc-meet.md).

R2 registers its authoritative call memberships, device ownership and media bindings on `RTC_PERMISSIONS`. Each lookup uses the verified session. The shared idempotency repository records a grant’s random identifier through expiry, so only one API process can accept it.

## R2 invitation and device scenarios

- **RAT-03.** A direct invitation rings only the person named by its origin. Declining, cancellation by the starter, and expiry each close the offer once. Reading another user's invitations or an invitation from a different workspace reveals no call.
- **RAT-04.** Declining a group invitation affects that invitee. The remaining participants continue after the starter leaves unless the call's policy says to end it.
- **RAT-08.** Concurrent answers from two devices of one person claim at most one publishing seat. Both stop ringing. A second device can listen, or take over the publishing seat explicitly. Reconnecting the same endpoint keeps the same participant.

RTC evaluates the originating module's current admission decision before joining. A direct call has its two people and nobody else. A group call admits whoever its origin admits at that moment, rung or not: for a conversation its members, also one added after the call began; an origin that admits only the people called, as Meet's own calls do, refuses the others in its rule. A meeting or conversation retains its business ID when a call ends. Each new session has a separate call ID. Device joins and answers can return one-use grant material. These results are excluded from reusable command receipts.

The last device leaving an active room starts a 30-second grace period. A return within that period clears the stored deadline. The RTC sweep ends a room still empty at the deadline, including after a process restart. Migration 122 recovers the deadline for already-empty rooms.

A grant for a versioned endpoint carries its connection epoch. Reconnecting or handing the publishing seat to a second device changes that epoch. The permission service reads the current endpoint mode and connection epoch before accepting a grant. A listening device can subscribe. The origin supplies the current role for moderation.
