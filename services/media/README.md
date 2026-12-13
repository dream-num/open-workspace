# Media service

The optional service that forwards the audio and video of calls ([requirements](../../docs/requirements-rtc-meet.md), RTC-003, RTC-061; [decision 0016](../../docs/decisions/0016-heavy-work-optional-and-queued.md)). It runs [mediasoup](https://mediasoup.org/) 3.32.2 (ISC): the packets are forwarded by mediasoup's C++ worker subprocesses, one per CPU core, and this process only manages them. The workspace's main install carries none of it. A deployment may use any service that speaks the protocol below instead; which one is the workspace's setting `rtc.mediaUrl`.

The workspace decides who may do what in a call and records it ([modules/rtc](../../modules/rtc/DESIGN.md)). This service keeps what the workspace asked for, refuses what does not belong together, and forwards. A browser never talks to its control endpoint, only to its media ports.

The workspace receives the media node’s local sender key in the signed exit reply. Its receiver uses that key to open the SRTP input before the exit resumes. The [native desktop scenario](../../tests/recording-drive.spec.ts) records separate microphones and a camera through a media node and recorder on different private network addresses.

## Run beside the workspace

The service needs the secret the workspace has, and addresses people's browsers can reach.

```sh
cd services/media
pnpm install --frozen-lockfile
WORKSPACE_RTC_MEDIA_SECRET=… WORKSPACE_RTC_ANNOUNCED_ADDRESS=media.example.com pnpm start
```

`pnpm install` fetches the worker prebuilt for the platform, by mediasoup's own install step, which this package allows (`allowBuilds` in `pnpm-workspace.yaml`). Where upstream publishes no prebuilt worker, that step compiles one, which takes Python, a C++ toolchain and many minutes: use the container image, or a platform upstream builds for.

To install it without the source checkout on the target machine, build the private package with Node 24 from the repository root:

```sh
node apps/server/build-service.mjs media
npm pack ./services/media/dist
```

Copy the resulting tarball to the target. Run `npm install --prefix ./media ./open-workspace-media-service-<version>.tgz`, then launch `./media/node_modules/.bin/open-workspace-media` with the same environment as above. The package installs the pinned mediasoup dependency. An operator with a matching prebuilt worker can set `MEDIASOUP_WORKER_BIN` to its absolute path during installation and when starting the service.

Start the workspace with the same secret and the service's private address:

```sh
WORKSPACE_RTC_MEDIA_URL=http://127.0.0.1:3030 WORKSPACE_RTC_MEDIA_SECRET=… WORKSPACE_RTC_GRANT_KEY=… pnpm serve
```

| Variable | Meaning | Default |
| --- | --- | --- |
| `WORKSPACE_RTC_MEDIA_SECRET` | The secret shared with the workspace, at least 32 bytes. Never printed | Required |
| `HOST`, `PORT` | Where the control endpoint listens. Only the workspace reaches it | `127.0.0.1`, `3030` |
| `WORKSPACE_RTC_LISTEN_IP` | The address the media ports bind | `0.0.0.0` |
| `WORKSPACE_RTC_ANNOUNCED_ADDRESS` | The address browsers reach the media ports at, when it is not the one bound | None |
| `WORKSPACE_RTC_PORTS` | One port, `44000`: each worker listens on it plus its index, UDP and TCP, through a WebRtcServer. Or a range, `40000-40199`: a port per transport | `44000` |
| `WORKSPACE_RTC_WORKERS` | How many mediasoup workers | One per CPU core |
| `WORKSPACE_RTC_CONSUMERS_PER_WORKER` | The most consumers a worker carries before it takes no more: mediasoup's documentation puts a worker at roughly 500 | `500` |
| `WORKSPACE_RTC_SHARED_UDP_RECEIVE_BYTES` | Requested UDP receive queue in bytes per shared worker port. Zero keeps the OS default. Per-transport port ranges and TCP are unchanged. Check OS socket limits and measure queue delay as well as drops before increasing this value. | `0` |
| `WORKSPACE_RTC_SINGLE_ROUTER_RECEIVERS` | Receiving transports a small call keeps on its publishing router before new listeners can use another local worker. The initial 16-person profile is defined in [RTC-032](../../docs/requirements-rtc-meet.md). | `16` |
| `WORKSPACE_RTC_NODE` | The node's name in the workspace's records | The host name |
| `WORKSPACE_RTC_EXIT_ADDRESSES` | Where tracks may be sent to a recorder (R5): IP addresses and IPv4 networks, by commas, such as `127.0.0.1,10.0.4.0/24`, or `none` | `127.0.0.1,::1`, a recorder on this host |

All tracks in a call are published to its first router. Additional receivers are assigned to the least loaded eligible worker. Multiple listeners on the same worker share one loopback forwarding path for each track they request. That path counts against the publishing worker’s consumer budget, including while it is being created, and closes when its last listener leaves. Losing any worker used by a call invalidates its media epoch. Configure enough CPU and measure the actual set of published tracks and subscriptions before raising room capacity.

### Camera continuity

The primary subscription on each WebRTC transport prefers HD. The remaining simulcast cameras prefer thumbnails. For a local two-RID publication with a primary viewer, the controller samples native receive counters every 200 ms after the previous read completes. The poll is shared by all primary viewers of that camera. With no such viewers, polling stops. The worker still owns bandwidth allocation and keyframe requests.

If the high RID stops while thumbnail packets continue over two consecutive intervals, the controller requests the live thumbnail before the native RTP inactivity timeout. Two consecutive intervals with at least four high-layer packets each restore the HD preference early. At 25 fps, a 200 ms interval spans five frames. The fast path allows a boundary frame to slip. Sparse traffic still requires three consecutive intervals of progress. Packet counts cannot establish decoded frame rate. Three missing or incomparable samples return control to the native default. These experimental R9 values are exercised by the [local recovery drill](../../tests/perf/meet-cluster.md#sustained-25-seat-gallery). A preferred layer does not prove that a receiver decoded it. Imported cascade tracks, single-encoding streams and audio keep their existing behavior.

### Scheduled media relay

Use [OWS media placement](../../modules/rtc/README.md#running-meet-on-ows-media-machines) for both nodes. The relay defaults to off. Set these environment variables only on the dedicated SFU processes.

| Variable | Value |
| --- | --- |
| `WORKSPACE_RTC_CASCADE_ROLE` | `origin` on the publisher SFU and `edge` on the receiver SFU |
| `WORKSPACE_RTC_CASCADE_GROUP` | Same nonempty group on both nodes |
| `WORKSPACE_RTC_CASCADE_PEERS` | Comma-separated list of allowed peer IPs or IPv4 networks. Prefer exact private addresses. |
| `WORKSPACE_RTC_LISTEN_IP` | Concrete local IP reachable by the peer, independent of the browser-facing announced address |

The worker opens a separate UDP socket per paired room. Restrict that traffic to the peers on a private network. The first subscription to a track reserves one origin consumer until the source closes. The relay uses SRTP and RTX. Both signed control endpoints must be reachable through their OWS agents. Keep offers and their key material out of logs. Drain both nodes before changing the group or addresses. When no matching edge is available for a new room, the origin can serve the whole room, so size that fallback separately. Existing single-node deployments need no changes.

Local workers also negotiate NACK and RTX on the shared video pipe. This lets a receiving router request a missing packet from the origin before forwarding to viewers. The pipe remains on loopback. Retransmission adds packet history and traffic when loss occurs. A successful negotiation does not establish that every lost packet can be recovered in time.

The [loopback cascade test](../../tests/perf/meet-cluster.md#interactive-and-cascade-comparisons) injects a second SFU engine with a dedicated receiver router and port. A shared controller connects the two native processes with SRTP and RTX. It keeps room ownership, lease checks and authorization on the original registry. The test counts an upstream consumer per shared track until the last listener leaves. This factory accepts only loopback addresses and is absent from the service startup path. The normal multi-worker deployment continues to use internal pipes.

The signed `node.describe` answer reports the actual socket bind IP separately from the announced ICE addresses. A local firewall monitor can verify the serving interface and UDP range before admitting traffic.

The control endpoint belongs on a private network: nothing but the workspace should reach it, and the secret is what holds when something else does. The media ports must be open to the people in calls, UDP first and TCP as the fallback. TURN, for networks that allow neither, is the deployment's own and is not part of this service: the workspace gives devices its addresses with short-lived credentials (`WORKSPACE_RTC_TURN_URLS`, `WORKSPACE_RTC_TURN_SECRET`, coturn's `use-auth-secret` with the same `static-auth-secret`), and Admin › Apps › Calls probes it.

In a container, from the repository root: `docker build -f services/media/Dockerfile -t open-workspace-media .`, then run it with the secret and the announced address, the control port on the private network and `44000-44003` published for UDP and TCP, or with host networking.

### Package media for a one-machine installation

On the build host, install this service's pinned dependencies with `pnpm --dir services/media install --frozen-lockfile`. From the repository root run `node apps/server/build-service.mjs media --standalone` and `npm pack ./services/media/dist`. The private archive contains the JavaScript control process and third-party notices. Bring the worker from the corresponding upstream mediasoup release for the target OS and architecture (`node_modules/mediasoup/worker/out/Release/mediasoup-worker` on Unix, `mediasoup-worker.exe` on Windows). The current pin is in this service's package manifest. The [installed command](../../apps/server/README.md) copies both into the workspace data directory and supervises them. No package manager is needed on the target.

## Protocol

The contract is [`platform/core/src/media-service.ts`](../../platform/core/src/media-service.ts), version 1.

| Request | Answer |
| --- | --- |
| `GET /health/ready` | 200 with `{"ready":true}`. It says nothing else |
| `POST /rpc/<method>` with a JSON object, signed | 200 with the method's answer, signed |
| A request without a valid signature, with a timestamp more than 60 s off, or with a nonce seen before | 401, unsigned, the same for each |
| A refusal | 400, 404, 409, 422 or 503 with `{"error":{"code","message","subject"}}`, signed |

A request is signed with HMAC-SHA-256 over the method, its timestamp, its nonce and the SHA-256 of its body, in the headers `x-workspace-media-timestamp`, `x-workspace-media-nonce` and `x-workspace-media-signature`. The answer is signed the same way over the request's nonce. A body is read up to 512 KiB.

| Rule | How it holds |
| --- | --- |
| A room belongs to one call at one epoch | Every request names both. An older epoch is `stale_epoch`. Making a room at a newer epoch closes the older one with everything in it |
| An object belongs to its call, endpoint and epoch | Every request that uses one names all three. A handle of another endpoint, room or kind is `not_found`, as one that never existed |
| Nothing is made twice | A request that makes something carries an `operationId`. Sent again it answers the first answer; `operation.get` says what became of it |
| Media is made in order | A producer needs a connected sending transport. A consumer is made paused and resumes once its receiving transport is connected |
| Nothing is transcoded | The router speaks Opus, VP8 and H.264 constrained baseline. A receiver without a producer's codec is answered `unsupported_codec` |
| Closing cascades | A transport takes its producers and consumers, a producer its consumers, an endpoint all of its own, a room everything |
| What happens unasked is reported | A transport whose peer ended it and a room whose worker died are events, read with `events.read`, numbered within one start of the service |
| Media goes on only while the workspace says so | A room made with `leaseSeconds` gives each endpoint a lease from its first transport. `lease.renew` extends it for the endpoints named, and answers the rooms it does not hold. Checked every second: an endpoint whose lease ran out loses everything it has, and its transports are reported closed with `lease_expired`, whether or not the workspace is there (R4) |
| An agent's endpoint is never leased for long (MA1) | An endpoint `lease.renew` names under `agents` is leased in every room, with or without `leaseSeconds`, for three seconds at most whatever the renewal asks, and stays so for as long as the room lives: no later renewal makes it longer. An agent that nobody stops any more is gone within three seconds and the check after it (AGH-302) |
| What the deployment checks | `node.describe` says that leases are enforced and where browsers reach the media ports: the announced address, or the one bound, the protocols and the ports |
| A recorder gets media only through an exit (R5) | `exit.create` sends one producer from a plain RTP transport, without comedia, to an address in `WORKSPACE_RTC_EXIT_ADDRESSES`, and a target anywhere else is `forbidden` (403); a target off this host needs SRTP. The exit is made paused, sends once `exit.resume` says the recorder is ready (a video exit asks for a key frame), belongs to the recorder session named as its endpoint, is leased as a device is, and closes with its producer and its room. It counts as a consumer of its worker |

## Tests

```sh
node --experimental-strip-types --test service.test.ts mediasoup.test.ts camera-layers.test.ts
```

`service.test.ts` runs the registry and the signed endpoint with an engine that forwards nothing, and needs no install beyond `@open-workspace/core`. `mediasoup.test.ts` runs the same registry on a real mediasoup worker and is skipped where the worker binary was not fetched. Neither connects a browser: no DTLS handshake happens and no packet is forwarded in them. The workspace's own test of a whole call against this service is [`apps/api/src/__tests__/server.spec.ts`](../../apps/api/src/__tests__/server.spec.ts).

The [single-host Compose profiles](../../docs/guides/installation.md#meet-media-and-recording) start one media worker and optionally a recorder. The [capacity measurements](../../tests/perf/meet-media-room.md) identify the hardware, the sources each listener subscribed to and the measured transport. The [recording qualification](../../tests/perf/meet-media-room.md#recording-and-concurrent-model-requests) also measures each listener while a real recording and a controlled speech request are active.

## Not here yet

- Active-speaker selection and qualification on the operator's target network and hardware (RTC-032, R9).
