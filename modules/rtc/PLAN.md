# Calls implementation plan

| Package | Deliverable |
| --- | --- |
| R1 | Registered feature and public contracts; RAT-36 covers its install combinations |
| R2 | Direct and group calls, current origin admission, persistent ringing, room expiry and one publishing seat per participant. The [lifecycle tests](../../apps/api/src/rtc-invitations.test.ts) cover the RTC parts of RAT-03, RAT-04 and RAT-08 on both databases. Meet's page, Chat's calls with their cards ([test](../../apps/api/src/chat-calls.test.ts)) and ringing through the notifications module are built. What needs real media, the forged unmute of RAT-07, the running call of RAT-33 and the cameras and background of RAT-34, passes with R3. |

RAT-36 covers installation with and without this feature. See the [requirements and acceptance scenarios](../../docs/requirements-rtc-meet.md).
