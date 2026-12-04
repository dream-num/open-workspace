# Call voice service

The optional service through which a call is heard by the workspace: for the captions people turn on for themselves and for an agent that was appointed to a call ([requirements](../../docs/requirements-agent-host.md), AGH-110 to AGH-115; [design](../../docs/design/agent-host.md), sections 2 to 4; [decision 0016](../../docs/decisions/0016-heavy-work-optional-and-queued.md)). It receives each microphone as RTP from a media service's exit, puts the packets in order, tells when there is voice, and sends the audio on to the workspace on one stream, as the Opus it came as or decoded to PCM. The workspace's main install carries none of it. A deployment may use any service that speaks the protocol below instead; which one is the workspace's setting `rtc.callVoiceUrl`.

It calls no model and holds no model key: recognition is the workspace's, through its models module. It keeps no audio: a packet is in memory while it waits for an earlier one (40 ms) or for a voice to start (100 ms), and nowhere after it was sent on. What no stream takes is dropped. Nothing is written to a disk or a log.

It decodes with [libopus](https://opus-codec.org/) (BSD-3-Clause) through [`@discordjs/opus`](https://github.com/discordjs/opus) 0.11.0 (MIT), its one dependency beside the workspace's contracts. RTP, SRTP and the WebSocket of its stream are its own code on Node's `dgram`, `crypto` and `http`.

## Run beside the workspace

The service needs the secret the workspace has, and an address the media service can send to.

```sh
cd services/call-voice
pnpm install --ignore-workspace --frozen-lockfile
WORKSPACE_RTC_CALL_VOICE_SECRET=… pnpm start
```

`pnpm install` fetches the Opus addon prebuilt for the platform, by the addon's own install step, which this package allows (`pnpm.onlyBuiltDependencies`). Version 0.11.0 publishes binaries for Linux on x64 and arm64 with glibc (2.36 and 2.39 were checked, for Node 22 and 24), for macOS on arm64 and for Windows on x64. Where there is none, as on Alpine's musl, that step compiles the addon, which takes Python and a C++ toolchain: use the container image or a platform upstream builds for. A service whose addon is missing still starts, says so, and passes Opus through only.

| Variable | Meaning | Default |
| --- | --- | --- |
| `WORKSPACE_RTC_CALL_VOICE_SECRET` | The secret shared with the workspace (`rtc.callVoiceSecret`), at least 32 bytes. Never printed | Required |
| `HOST`, `PORT` | Where the control endpoint and the stream listen. Only the workspace reaches it | `127.0.0.1`, `3070` |
| `WORKSPACE_CALL_VOICE_RECEIVE_IP` | The address tracks are received at, as the media service is told to send to it. Off the loopback every track must come with SRTP | `127.0.0.1` |
| `WORKSPACE_CALL_VOICE_LISTEN_IP` | The address the ports are bound on, where it is not the one others reach | The receiving address |
| `WORKSPACE_CALL_VOICE_PORTS` | The UDP ports tracks are received on, one a track, RTCP on the same | `53000-53999` |
| `WORKSPACE_CALL_VOICE_SESSIONS`, `WORKSPACE_CALL_VOICE_TRACKS` | The most sessions and tracks at once; past them a request is answered `capacity` | `64`, `512` |
| `WORKSPACE_CALL_VOICE_LEVEL` | The audio level, in -dBov, at which a packet counts as voice: 0 is the loudest, 127 silence | `50` |
| `WORKSPACE_CALL_VOICE_HANGOVER_MS` | How long after its last voiced packet a track still counts as speaking | `200` |
| `WORKSPACE_CALL_VOICE_SESSION_IDLE_SECONDS` | After how long without a stream and without a request a session is closed with its ports | `60` |
| `WORKSPACE_CALL_VOICE_CODEC` | `none` runs without the codec: tracks are passed through as Opus only | The addon, where it is built |
| `WORKSPACE_CALL_VOICE_NODE` | The node's name in the workspace's records | The host name |

The control endpoint speaks plain HTTP and belongs on a private network. Its stream carries what people say, so off its own host it stands behind TLS: the workspace refuses an address that is neither `https` nor a loopback address. The media node must be allowed to send to the receiving address (`WORKSPACE_RTC_EXIT_ADDRESSES` there, `rtc.callVoiceAddresses` in the workspace).

In a container, from the repository root: `docker build -f services/call-voice/Dockerfile -t open-workspace-call-voice .`, then run it with the secret and the receiving address, the control port on the private network and `53000-53199/udp` reachable by the media service. The image accepts the prebuilt Opus addon only by its SHA-256, which [`check-opus.mjs`](check-opus.mjs) records for Node 22 on Debian bookworm, x64 and arm64; for another platform, check the binary and give its digest as the build argument `OPUS_SHA256`.

## Protocol

The contract is [`platform/core/src/call-voice-service.ts`](../../platform/core/src/call-voice-service.ts), version 1.

| Request | Answer |
| --- | --- |
| `GET /health/ready` | 200 with `{"ready":true}`. It says nothing else |
| `POST /rpc/<method>` with a JSON object, signed | 200 with the method's answer, signed |
| `GET /sessions/<id>/stream?fence=<n>` asking for a WebSocket, signed as the method `session.stream` over the id and the fence | 101, and the stream; a refusal is an ordinary signed answer |
| A request without a valid signature, with a timestamp more than 60 s off, with a nonce seen before, or a stream whose address says other than what was signed | 401, unsigned, the same for each |
| A refusal | 400, 404, 409, 422 or 503 with `{"error":{"code","message"}}`, signed |

A request is signed with HMAC-SHA-256 over `open-workspace-call-voice-rpc-v1`, the method, its timestamp, its nonce and the SHA-256 of its body, in the headers `x-workspace-call-voice-timestamp`, `-nonce` and `-signature`. The answer is signed the same way over the request's nonce. The signing text has its own first line, so a request signed for the media service or the recorder is a stranger's here.

| Rule | How it holds |
| --- | --- |
| A session is one call at one epoch | `session.open` asked again answers the session as it is. One of another call or epoch under the same id is `conflict`. A newer epoch of a call closes the older session with its tracks; an older one is `conflict` |
| A track is one microphone | `track.add` binds a UDP port and answers it with the number the track's frames carry; asked again with the same id it answers the same port. `track.start` takes what the exit sends, which must be Opus at 48 kHz with its payload type, and from then on the port is listened to. A track that ended is not started again under its id, and a number is never given twice in a session |
| A track takes its exit's packets alone | `track.start` must name the exit's source number (`encodings[0].ssrc`), since a port is used again by later tracks. A packet of another source is dropped before it is opened, as is one of another payload type. The address of the first packet taken is the exit's; what comes from elsewhere afterwards is dropped. RTCP on the same port is not read |
| Off this host, SRTP only | Unless both the receiving and the listening address are loopback addresses, `track.start` without `srtp` is refused; a service that listens on an address others reach but says it is reached at a loopback address does not start. A packet that does not authenticate with the key given, or that was taken before, is dropped (RFC 3711 with `AES_CM_128_HMAC_SHA1_80`, RFC 7714 with AES-GCM of 128 and 256 bits), and a source number is remembered only once one of its packets authenticated, so forged packets cannot crowd out the exit |
| Packets leave in the order sent | A packet ahead of an earlier one waits for it for 40 ms, then the stream goes on without it. Nothing is concealed: a frame's timestamp shows the gap |
| Only voice is sent on | A packet counts as voice at the level the sender wrote for it (RFC 6464) or, for a track heard as PCM without one, at the level measured after decoding. A track's frames are sent from 100 ms before a voice starts until 200 ms after its last voiced packet, and nothing between two voices. `voice` says when it started and ended, in milliseconds of the track's own time, which is its frames' timestamps divided by 48 |
| A track passed through is not decoded | So its voice is known from the sender's level alone. A track whose exit declared no level ends at its first packet, and one that declared it and sent 50 packets without ends then, as `track.closed` with the reason `no_level` and the state `failed`: the workspace asks for it as PCM |
| PCM is decoded only where it is sent | With the sender's level, silence is not decoded. 25 packets in a row that do not decode end the track as `decode_failed` |
| One stream per session | The one opened with the highest fence. A lower fence is `stale_fence`; the same fence replaces the stream it equals; a higher one takes over, and the stream it replaces is closed with the code 1008 |
| A stream lives by its pings | The service sends `ping` when it sent nothing for a second, and closes a stream on which nothing came for 3 seconds. What a track did while no stream was open, its voice starting or ending and its closing, is told to the next stream; the audio is not |
| One packet never ends the service | A packet longer than a frame of the stream holds (32 KiB) is dropped before it is ordered. Whatever goes wrong with one track's packets ends that track as `receive_failed`, and nothing else |
| A reader that does not keep up is not waited for | Past 1 MiB waiting on the stream, frames are dropped and counted in the log. Their sequence numbers show it |
| A session nobody holds ends | After 60 seconds without a stream and without a request, with its ports |
| It hears what it may and no more | Sessions and tracks past the capacity are answered `capacity`, at once: the workspace refuses to turn hearing on, and nothing is thinned out (AGH-304) |

## Tests

```sh
node --experimental-strip-types --test
```

`service.test.ts` runs the registry and the signed endpoint with a stand-in for each side: the workspace as a signed client and a WebSocket, a media service's exit as a UDP socket sending Opus made in code (20 ms of silence is three fixed bytes, and a "voiced" packet differs only in the level its header extension carries), and a codec that decodes nothing. `rtp.test.ts` reads and writes packets and orders them. `srtp.test.ts` opens and seals libsrtp's own reference packets, the library mediasoup's worker is built on. `opus.test.ts` runs the service on libopus itself and is skipped where the addon was not built. `check-opus.test.mjs` tests the image's check of the addon. CI also checks the licenses of what the service installs: `node scripts/licenses.mjs --service services/call-voice`. None of them starts a media service: no packet of a real call passes in them.

## Not here yet

- The voice, how an appointed agent speaks into the call (MA3): `voice.open` and `voice.start` are answered `unsupported`, `node.describe` says the service speaks nothing, `voice.clear` keeps the hold for when there is a voice, and what a stream gives to say is checked and dropped.
- The time a packet spent here, measured from its capture time in the sender's reports (the `receive` stage of the design's latency table), which MA3 records with the others.
- Packet loss concealment: a lost packet is a gap.
- A build for the one-machine installation (`apps/server/build-service.mjs` packages the media service and the recorder so far).
