# 0099. Separate consent for private Google meeting synchronization

Status: accepted.

The availability connection powers scheduling and attention pacing using busy intervals. A one-time external copy also exists. Neither action grants permission to import the titles, guests or descriptions of a member's Google meetings.

A member who wants ongoing meeting synchronization selects one writable Google calendar and explicitly enables it. Organization and personal write settings also apply. The member receives a separate native calendar with private organization access. New connections start with meeting synchronization off. Existing connections keep their original scope.

This keeps the member's primary workspace calendar and shared calendars independent. The dedicated calendar can show native events, replies and conference links without extending Google calendar sharing to other workspace members. Pausing sync leaves the existing private copy available. Disconnecting stops further reads and writes.

Remote ETags and native revisions protect edits on either side. Calendar sends a remote cancellation only after a native cancellation was explicitly recorded. A missing local event by itself has no external effect.
