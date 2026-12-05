# Optional TURN relay service

Relays WebRTC call media for participants behind symmetric NATs, UDP-blocking corporate firewalls, and proxies that allow only TLS on TCP port 443 ([BP43](../../docs/requirements-business-plus.md#meetings-through-company-networks-bp43), `TRN-001` to `TRN-003`).

Like [`services/media`](../media/README.md), TURN is an optional service outside the main install ([decision 0016](../../docs/decisions/0016-heavy-work-optional-and-queued.md)). Meetings on a local network or an open internet connection work without it; adding TURN lets people join audio and video calls from restrictive company networks.

## How credentials work

The workspace never sends the shared TURN secret to browsers. When a device joins a call (`rtc.call.join`), restarts ICE (`transport.restartIce`), or runs the in-page network check (`rtc.network.check`), the workspace mints a short-lived HMAC-SHA1 credential in the `coturn` `use-auth-secret` REST format (`draft-uberti-behave-turn-rest-00`, RFC 8489/8656):

- `username = "<expiryUnix>:<deviceId>"` (the endpoint or ephemeral diagnostic id, never the person's id or email)
- `credential = base64(HMAC-SHA1(WORKSPACE_RTC_TURN_SECRET, username))`

`coturn` verifies the expiry and signature locally using the same `static-auth-secret`.

## Starting with Docker Compose

1. Create a persistent shared secret of at least 32 bytes (for example `openssl rand -hex 32`).
2. Mount a valid TLS certificate and private key for your TURN hostname (for example `turn.example.com`) at `./certs/turn/fullchain.pem` and `./certs/turn/privkey.pem` so `turns:turn.example.com:443?transport=tcp` works through 443-only corporate proxies.
3. Put these variables in your private Compose `.env` file (mode `0600`):

```dotenv
WORKSPACE_TURN_REALM=turn.example.com
WORKSPACE_TURN_EXTERNAL_IP=203.0.113.20
WORKSPACE_TURN_ALLOWED_PEER_IP=203.0.113.10
WORKSPACE_TURN_CERTS_DIR=./certs/turn
WORKSPACE_RTC_TURN_SECRET=<your-32+-byte-random-secret>
WORKSPACE_RTC_TURN_URLS=stun:turn.example.com:3478,turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp,turns:turn.example.com:443?transport=tcp
WORKSPACE_RTC_TURN_CREDENTIAL_SECONDS=43200
```

4. Start the stack alongside the media service:

```sh
docker compose -f compose.yaml -f compose.turn.yaml --profile media --profile turn up -d
```

Alternatively, configure the URLs, lifetime, and write-only secret live in **Admin › Apps › Calls › Call relays** (`rtc.relay.update`), which seals the secret on the installation and applies immediately to new joins, ICE restarts, and network checks.

## Required firewall ports

| Port | Protocol | Purpose |
| --- | --- | --- |
| `3478` | UDP | STUN and primary TURN relay (lowest latency) |
| `3478` | TCP | TURN fallback when UDP is blocked |
| `443` | TCP | `turns:` TLS relay for strict corporate firewalls and 443-only proxies (requires a dedicated IP or SNI passthrough separate from HTTPS) |
| `49152-65535` (or `WORKSPACE_TURN_MIN_PORT`-`WORKSPACE_TURN_MAX_PORT`) | UDP | Relay peer ports between `coturn` and `services/media` |

## Security defaults

`turnserver.conf.template` blocks relaying to private, loopback, link-local, and cloud-metadata IP ranges (`denied-peer-ip`) so the relay cannot be abused as an SSRF proxy into internal infrastructure. Set `WORKSPACE_TURN_ALLOWED_PEER_IP` to the announced IP address of `services/media` so allocations can only reach your media server.

## Verification

1. **Admin probe**: Open **Admin › Apps › Calls** and click **Test TURN relays** (or run `rtc.turn.test` / `rtc.deployment.check` over HTTP, CLI, or MCP with administration enabled). Every configured UDP, TCP, and TLS 443 address is probed with a fresh HMAC-SHA1 credential and released immediately.
2. **In-page network check**: Open a Meet lobby and click **Check network** (`rtc.network.check`) to verify media readiness, NAT traversal, and TLS 443 relay reachability from the browser, or enable **Use relay only (strict firewall / port 443)** (`iceTransportPolicy: "relay"`).
3. **Real browser relay drill**: Run `node --test tests/verification/meet/relay-browser.mts` against your TURN deployment to verify two Chromium peers exchange audio RTP using relay candidates only.
4. **External restricted-network acceptance**: A final live call from behind a real UDP-blocking corporate firewall / 443-only proxy is accepted by the deployment owner.
