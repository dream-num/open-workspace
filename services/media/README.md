# The media service

The optional media service of calls ([requirements, RTC-003 and RTC-061](../../docs/requirements-rtc-meet.md), [decision 0016](../../docs/decisions/0016-heavy-work-optional-and-queued.md)). It runs mediasoup's workers, one Router per running call, and the WebRTC transports, producers and consumers of the people in it. The workspace's API reaches it by URL through a signed internal RPC; browsers send their media to it directly, or through TURN. The main `pnpm install` never installs it.

| | |
| --- | --- |
| Package | Its own `package.json` and `pnpm-lock.yaml`, outside the workspace's packages |
| Engine | [mediasoup](https://mediasoup.org/) 3.32.2 from npm (ISC), whose install script fetches its prebuilt C++ worker for the platform it runs on: Linux x64 and arm64, macOS on Apple silicon and Windows x64 have one; elsewhere it builds the worker, which needs Python and a C++ toolchain |
| Client in the workspace | `modules/rtc/server/media.ts`, the `RtcProvider` |
| Today | Rooms by call and media epoch, every object owned by its endpoint, leases, operations looked up after a lost answer, the signed RPC, health. Tested against mediasoup (`pnpm test` here) and end to end in `tests/calls.spec.ts` |

## Running it

```sh
cd services/media
pnpm install --ignore-workspace
WORKSPACE_RTC_MEDIA_SECRET=<at least 16 characters> pnpm start
```

Then give the workspace the same secret and the service's address: `WORKSPACE_RTC_MEDIA_URL=http://127.0.0.1:3020` and `WORKSPACE_RTC_MEDIA_SECRET`. With Docker, `docker compose --profile media up -d` starts it beside the workspace ([compose.yaml](../../compose.yaml)).

| Variable | Meaning | Default |
| --- | --- | --- |
| `WORKSPACE_RTC_MEDIA_SECRET` | The secret the workspace signs its requests with; the same on both sides | required |
| `WORKSPACE_RTC_MEDIA_HOST`, `WORKSPACE_RTC_MEDIA_PORT` | Where the control endpoint listens: a private address | `127.0.0.1`, `3020` |
| `WORKSPACE_RTC_LISTEN_IP` | The address mediasoup binds for media | `127.0.0.1` |
| `WORKSPACE_RTC_ANNOUNCED_ADDRESS` | The address browsers are told to send media to: the public one, behind NAT | the listening address |
| `WORKSPACE_RTC_PORTS` | A range of ports, one per transport, such as `40000-40199`; with a WebRtcServer, its first port | `40000-40199` |
| `WORKSPACE_RTC_WEBRTC_SERVER` | `true` listens through one UDP and one TCP port per worker, from the first port, which firewalls and containers need | `false` |
| `WORKSPACE_RTC_WORKERS` | How many workers, each one CPU core | one per core |

Open the media ports, UDP and TCP, in the firewall: `rtc.deployment.check` in the workspace says which and whether the service answers. A room fits about 500 consumers on one worker by mediasoup's own figure; the workspace limits a call to 16 people (`rtc.participants`).

## The RPC

`POST /rpc` with `{ method, operationId?, call, epoch, endpoint?, payload }`, the headers `x-media-timestamp` (milliseconds) and `x-media-signature` (hex HMAC-SHA256 of `<timestamp>.<body>` with the secret); answered `{ ok: true, result }` or `{ ok: false, error: { code, message } }`. A request older than five minutes, or signed with another secret, is refused. `GET /health` answers the node, the version, the workers, the rooms, the announced address and the ports.

| Method | Does |
| --- | --- |
| `room.ensure` | Places the call's room at an epoch, or answers it; an older epoch is refused (`stale_epoch`) and a newer one replaces the room |
| `room.inspect`, `room.close` | What the room holds; closes it and everything in it |
| `endpoint.renew` | Extends the lease of the endpoints still entitled to media; one not renewed is closed when its lease ends |
| `endpoint.close` | Closes an endpoint's transports, producers and consumers at once |
| `transport.create`, `transport.connect`, `transport.restartIce` | A send or receive WebRTC transport of the endpoint; its DTLS; new ICE parameters |
| `producer.create`, `producer.pause`, `producer.resume`, `producer.close` | The endpoint's tracks |
| `consumer.create`, `consumer.resume`, `consumer.pause`, `consumer.close` | Another endpoint's track in this room, made paused and resumed when the client is ready; a codec the device cannot receive is refused (`unsupported`) |
| `operation.get` | What an operation made, when its answer was lost |

An object is reached only by the endpoint that made it, in its room and epoch: anything else is `not_found` or `forbidden`.
