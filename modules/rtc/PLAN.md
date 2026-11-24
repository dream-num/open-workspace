# Calls implementation plan

| Package | Deliverable |
| --- | --- |
| R1 | Registered feature and public contracts; RAT-36 covers its install combinations |
| R2 | Direct and group calls, current origin admission, persistent ringing, room expiry and one publishing seat per participant. The [lifecycle tests](../../apps/api/src/rtc-invitations.test.ts) cover the RTC parts of RAT-03, RAT-04 and RAT-08 on both databases. Meet's page, Chat's calls with their cards ([test](../../apps/api/src/chat-calls.test.ts)) and ringing through the notifications module are built. What needs real media, the forged unmute of RAT-07, the running call of RAT-33 and the cameras and background of RAT-34, passes with R3. |
| R3 | The optional media service [`services/media`](../../services/media/README.md) on mediasoup, its signed RPC, room placement with the media epoch, the registry of media objects, the signaling gateway and the page's signaling client. RAT-09, RAT-10, RAT-13, RAT-14 and the forged unmute of RAT-07 pass on both databases in [`rtc-media.test.ts`](../../apps/api/src/rtc-media.test.ts) against a stand-in media service; [`rtc-media-service.test.ts`](../../apps/api/src/rtc-media-service.test.ts) runs a call against the real one where it is installed, and the service has its own tests on mediasoup. No browser has connected to it: the page's media device (mediasoup-client) is not installed, so a real DTLS handshake, real packets, the running call of RAT-33 and the cameras and background of RAT-34 are still to come. |

RAT-36 covers installation with and without this feature. See the [requirements and acceptance scenarios](../../docs/requirements-rtc-meet.md).
