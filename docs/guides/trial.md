# Running a local-network trial

How to run Open Workspace on one machine on a private network (for example `192.168.1.20`) with no public domain, trusted HTTPS on desktops and phones, internal team mail, local-network Meet calls, push notifications, and AI features — and how to move the same installation to a public domain later.

This guide covers [OPS-001 to OPS-006](../requirements-business-plus.md#install-and-first-run-bp41) and [decision 0075](../decisions/0075-trial-internet-stored-data-imports-data-nodes.md). For full production deployment options (PostgreSQL, S3, clustering, native packages), see [installation.md](installation.md).

## What works LAN-only, with outbound internet, or with a public domain

The local-network trial server has **no public inbound domain**, but its private network **reaches the internet outbound** ([decision 0075](../decisions/0075-trial-internet-stored-data-imports-data-nodes.md)). That means browser push notifications and external AI model providers work right away during the trial, while features that require an inbound public domain wait until you move to a public domain later.

| Capability | LAN-only (no internet) | Local-network trial (LAN + outbound internet) | Public domain (later) |
| --- | --- | --- | --- |
| Drive, Docs, Sheets, Slides, Base, Board, PDF | Works out of the box | Works out of the box | Same |
| Chat, Calendar, Contacts, Departments, Groups, Flows, Sites | Works out of the box | Works out of the box | Same |
| Local-network Meet audio & video calls | Works directly on the LAN (no TURN relay needed) | Works directly on the LAN | Add a TURN relay for remote/restricted networks (`BP43`) |
| Internal team mail | Works on an internal mail domain chosen at setup | Works on an internal mail domain chosen at setup | Add DNS records (MX, SPF, DKIM, DMARC, MTA-STS, rDNS) for internet mail (`BP42`) |
| Browser camera, microphone & passkeys | Works once devices trust the local CA root | Works once devices trust the local CA root | Automatic via Let's Encrypt ACME |
| **Push notifications (phones & desktops)** | Unavailable (needs browser push services) | **Works** via browsers' push services once HTTPS is trusted (**on iPhone / iOS, add the workspace page to the Home Screen first**) | Same |
| **AI features (Copilot, Docs/Sheets/Slides/Mail/Calendar/Meet AI)** | Works only with a LAN self-hosted model server | **Works** via configured external or self-hosted model providers (`Admin › Apps › AI models`) | Same |
| External internet mail (sending to/from outside domains) | Waits for a public domain | Waits for a public domain | Works once domain DNS & deliverability (`BP42`) are configured |
| External mail deliverability checks (`BP42`) | Waits for a public domain | Waits for a public domain | Works on your public mail domain |
| TURN relay for remote/NAT/443-only corporate networks (`BP43`) | Waits for a public domain | Waits for a public domain | Works with public `coturn` + TLS hostname |
| Managed public ACME HTTPS (Let's Encrypt) | Waits for a public domain | Waits for a public domain | Automatic via DNS-01 challenge |

### Enabling push notifications and AI during the trial

- **Push notifications:** Once devices trust the local HTTPS root CA (Step 4), desktop browsers (Chrome, Edge, Firefox, Safari) and Android browsers can subscribe to Web Push immediately because the trial network reaches browser push services (FCM, Apple Push, Mozilla autopush) outbound. **On an iPhone (iOS / iPadOS Safari), Web Push works only after opening the trusted HTTPS workspace URL in Safari and choosing Share › Add to Home Screen, then opening the app from the Home Screen icon.**
- **AI features:** In **Admin › Apps › AI models › Connections**, configure any reachable external model provider (OpenAI, Anthropic, Google, OpenAI-compatible) or LAN self-hosted model server, test the connection, and switch on the features you want under **Features** ([installation.md](installation.md#connect-an-existing-model-for-ai-features)).

## 1. Prepare the host and initialize local HTTPS

Choose the static or DHCP-reserved private IPv4 address of the server on your LAN (such as `192.168.1.20`) and a data directory (such as `./workspace-data` or `/var/lib/open-workspace`).

### Option A: Using `openworkspace` directly (Node 24)

Initialize the local certificate authority and generate the service file and firewall plan in one command:

```sh
openworkspace install --ip 192.168.1.20 --port 3443 --data ./workspace-data
```

Or initialize local HTTPS directly (optionally including `127.0.0.1` or a local hostname in the certificate SAN):

```sh
openworkspace https init --ip 192.168.1.20 --extra-ip 127.0.0.1 --data ./workspace-data
```

Start the server with its private-IP HTTPS listener enabled:

```sh
openworkspace start --lan-https --port 3443 --data ./workspace-data
```

The terminal prints the one-time setup link (`Set up the workspace: https://192.168.1.20:3443/#/setup/…`) and the local root CA's **SHA-256 fingerprint**. Keep that fingerprint visible so every device can verify it before granting trust.

The local root CA's private key is discarded immediately after signing the IP-restricted intermediate issuer (`NameConstraints` limited to `192.168.1.20/32` and any explicit `--extra-ip`/`--hostname` entries). The server renews its 90-day leaf certificate automatically without requiring devices to re-trust anything.

### Option B: Using the container image

If you prefer Docker or Podman, initialize the local CA in your host volume first and mount it into `/data`, or run the container behind a LAN reverse proxy. See [Running it in a container](installation.md#running-it-in-a-container) for the `Dockerfile` and `compose.yaml` commands.

### Store a deployment Univer license (optional)

By default the repository's development license works on `localhost` and `127.0.0.1` for one machine ([decision 0007](../decisions/0007-development-license.md)). To store a deployment license pair (Univer's `.zip` archive containing `license.txt` and `licenseKey.txt`, or a `.json` file) without placing secrets on the command line or in logs:

```sh
openworkspace license set --data ./workspace-data --file ./license-univer.zip
```

The command writes `<data>/license.json` with mode `0600` and never echoes its contents. You can also upload the same `.zip` archive in **Admin › Apps › Office import and export** for zero-downtime hot reload, or run `pnpm license:set ./license-univer.zip` (`pnpm license:status` / `pnpm license:clear`) in a source checkout. Signed-in browsers receive the active browser license token from the server at runtime (never `licenseKey`), so editors on your `192.168.x.x` LAN address run licensed without rebuilding the web bundle.

## 2. Open the host firewall for HTTPS and Meet media

Generate the exact rules for your host's firewall (`ufw`, `firewalld`, Windows Firewall, or macOS `pf`) covering the HTTPS TCP port and Meet media UDP port range:

```sh
openworkspace firewall rules --backend auto --https-port 3443 --media-ports 44000-44099 --ip 192.168.1.20 --subnet 192.168.1.0/24
```

Apply the printed rules (or, on a host with the native server package, run `sudo openworkspace firewall watch --data ./workspace-data --port 3443` to keep scoped runtime leases synchronized automatically — see [LAN firewall operation](installation.md#allow-lan-traffic-through-linux-firewalld)).

## 3. Complete first-run setup

1. Open the one-time setup link printed by the server on the host or a LAN browser.
2. If you open the setup page over plain HTTP on a LAN address (not `localhost` and not HTTPS), the setup page shows a banner warning that the browser blocks camera and microphone access (`getUserMedia`) and links straight to **Admin › Account › HTTPS and device trust** (`#/admin/p/console.https`).
3. Create the first administrator account and your organization, then configure an AI model if desired (or skip for later).

## 4. Trust the local CA on desktops and phones

Open **Admin › Account › HTTPS and device trust** (`#/admin/p/console.https`) as the deployment administrator, or use the CLI on the server machine. Always compare the **SHA-256 fingerprint** shown on the receiving device with the fingerprint printed by the server.

### macOS

- **One-click Apple profile (recommended):** Click **macOS / iOS profile (`.mobileconfig`)** in Admin (or run `openworkspace https export --data ./workspace-data --out workspace.mobileconfig`). Double-click the file, open **System Settings › General › Device Management**, verify the SHA-256 fingerprint, and approve installation.
- **One-click Keychain script:** Click **macOS Keychain script (`.command`)** in Admin (or run `openworkspace https trust --os macos --data ./workspace-data --out trust-macos.command`), then run `bash trust-macos.command`. Run `bash trust-macos.command --remove` later to withdraw trust.

### Windows

- **One-click PowerShell script (recommended):** Click **Windows script (`.ps1`)** in Admin (or run `openworkspace https trust --os windows --data ./workspace-data --out trust-windows.ps1`). From an elevated PowerShell window, run:

  ```powershell
  powershell -ExecutionPolicy Bypass -File .\trust-windows.ps1
  ```

  The script verifies the embedded certificate's SHA-256 hash before calling `certutil -addstore -f Root`. Pass `-Uninstall` to remove trust later.
- **Certificate file:** Click **Windows certificate (`.cer`)**, verify its details, and choose **Install Certificate › Local Machine › Trusted Root Certification Authorities**.

### Linux

- **One-click shell script (recommended):** Click **Linux script (`.sh`)** in Admin (or run `openworkspace https trust --os linux --data ./workspace-data --out trust-linux.sh`), then run:

  ```sh
  sh ./trust-linux.sh
  ```

  The script verifies the SHA-256 fingerprint and installs the certificate via `update-ca-certificates` (Debian/Ubuntu) or `update-ca-trust extract` (Fedora/RHEL/Arch). Pass `--remove` to withdraw trust later.
- **Certificate file:** Download `.crt` and install it manually as described in [installation.md](installation.md#https-on-a-private-ipv4-address).

### iOS and Android phones (QR code)

1. In **Admin › Account › HTTPS and device trust**, under **Phone enrollment QR code**, choose:
   - **Apple configuration profile** (`.mobileconfig`) for **iPhone / iPad**
   - **Public certificate** (`.cer`) for **Android**
2. Click **Create enrollment QR code** (or run `openworkspace https enroll --data ./workspace-data --format mobileconfig --out enroll.svg` on the server).
3. Scan the QR code with the phone's camera while connected to the same Wi-Fi/LAN. The one-time link expires after 5 minutes or one download.
4. Complete the OS trust flow:
   - **iOS / iPadOS:** Install the downloaded profile in **Settings › General › VPN & Device Management**, then enable full root trust in **Settings › General › About › Certificate Trust Settings**.
   - **Android:** Open **Settings › Security & privacy › More security settings › Encryption & credentials › Install a certificate › CA certificate**, pick the downloaded `open-workspace.cer`, and confirm after comparing the SHA-256 fingerprint.

Once trusted, open `https://192.168.1.20:3443` on each desktop and phone. The browser address bar shows a valid HTTPS lock, passkeys work, and Meet camera/microphone prompts succeed.

## 5. Enable internal team mail and local Meet calls

### Internal mail domain

For a self-contained local trial with internal mailboxes between members:

```sh
openworkspace add mail --test --data ./workspace-data
```

Restart `openworkspace start --lan-https --port 3443 --data ./workspace-data` so the local Stalwart test server starts alongside the workspace, or connect your own internal Stalwart instance in **Admin › Apps › Mail** ([workspace-mail.md](workspace-mail.md)).

### Local-network Meet calls

Install the optional local media service beside the workspace so calls carry audio and video across the LAN without a TURN relay:

```sh
openworkspace add media --package ./open-workspace-media-service-0.1.0.tgz --worker /path/to/mediasoup-worker --data ./workspace-data
```

Set `WORKSPACE_RTC_ANNOUNCED_ADDRESS=192.168.1.20` (matching your LAN IP) and ensure the UDP media port range from Step 2 is open in the host firewall. Join a meeting from two trusted HTTPS browsers on the LAN to verify camera, microphone, and screen sharing.

## 6. Safe pre-upgrade checks

Before upgrading your trial machine to a newer build:

```sh
openworkspace upgrade --check --data ./workspace-data
openworkspace backup --to ./backup-pre-upgrade
```

`upgrade --check` verifies the data directory, database configuration, local HTTPS certificate validity, and deployment license file before you replace the binary or container image.

## 7. Moving later to a public domain

When you are ready to expose the trial to the internet with a real domain (for example `work.example.com`):

1. Point your domain's DNS record at the server and open the public HTTPS TCP port (default `443` or `8443`) in your router/firewall.
2. Open **Admin › Account › HTTPS and device trust**, enter your **Public domain**, **ACME account email**, **DNS provider** (Cloudflare or AliDNS), and zone-scoped credential, then click **Save settings**.
3. Run **Test DNS challenge** (Let's Encrypt staging) first, then click **Issue or renew certificate** (production).
4. Restart the workspace service once Admin indicates a restart is needed so sign-in, OAuth callbacks, and MCP switch to `https://work.example.com`.
5. Remove the temporary local CA root from trial devices using each OS script's `--remove` / `-Uninstall` option or Device Management settings.
6. Next steps once on a public domain: configure external mail DNS records (MX, SPF, DKIM, DMARC, MTA-STS) and add a TURN relay for meetings across restricted corporate networks.
