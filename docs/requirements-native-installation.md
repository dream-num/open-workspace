# Native installation and trusted HTTPS

Version 1.0, proposed on 2026-11-28 from the Business Plus release plan. BP1 extends [the one-machine installation](../apps/server/DESIGN.md). The public npm package and the cluster installation remain N0 and N2 work.

| ID | Priority | Requirement |
| --- | --- | --- |
| BP1-001 | P0 | A Windows installer registers a service, a macOS package a launchd service, and Debian and RPM packages a systemd service. Each contains the supported Node runtime. An upgrade preserves the workspace data, settings and service identity. A failed upgrade leaves the prior version usable. |
| BP1-002 | P0 | An operator can serve trusted HTTPS to local devices at the deployment's explicitly configured DNS names and IP addresses. Its TypeScript-managed certificate authority is restricted to those addresses. An administrator approves OS trust through the native prompt. A phone obtains the public certificate or profile from a QR code and completes trust locally. |
| BP1-003 | P0 | An operator with a domain can obtain and renew a public certificate using an ACME DNS challenge. Installing an internet-facing service identifies the HTTPS port and any media ports it needs. Firewall changes follow the selected services and the configured RTC port range. |
| BP1-004 | P0 | On first run, a browser that requires a secure context for the camera and microphone explains how to open the workspace securely when its current context is insecure. Reading the diagnostic must not prompt for device access. |

## Acceptance

| Scenario | Action and result |
| --- | --- |
| NIT-01 | On clean Windows, macOS, Debian-family and RPM-family systems, install using the native package, start the service, write a workspace file, upgrade and restart. The file and settings remain. Repeat the install and service registration without duplicating the service. Retain the results per OS, architecture and artifact. |
| NIT-02 | Enroll a desktop and a phone. Check the expected server identity before trusting it. Verify the allowed server addresses, refusal of an unrelated name and IP, renewal, and removal of this installation's trust. Reject a target platform if its trust path cannot enforce the address restriction. |
| NIT-03 | With a test domain, complete a DNS challenge against a staging ACME service. Renew, check the served chain and verify failed renewal preserves the working certificate. Inspect the installed firewall rules before and after disabling media. |
| NIT-04 | Visit the real first-run screen over LAN HTTP, trusted HTTPS and local loopback. An insecure context explains why the browser will not offer the camera or microphone and identifies HTTPS as the remedy. A secure context omits that warning. The check never requests a camera or microphone or asserts the person granted access. |

## Private native package qualification

The four packages below use the [same server tarball](https://github.com/dream-num/open-workspace/actions/runs/46188767083). Each disposable system installed the package with its bundled Node 24, claimed its first administrator, wrote a private document and enabled LAN HTTPS through the service configuration. The same HTTPS session read that document after a native upgrade, failed activation and recovery, and removal and reinstallation. The client trusted only the installation’s public CA for these requests. The Windows test additionally exercised an intentionally stopped and disabled service. The Fedora VM used enforcing SELinux.

| Native job | Service manager | Installed package SHA-256 |
| --- | --- | --- |
| [Ubuntu 24.04.5 LTS x64, Debian package](https://github.com/dream-num/open-workspace/actions/runs/46189544349/job/141116969853) | systemd | `c64a179398c8c4f6a447662f33f1b231334c46b758c22024774b54976fd6d1c8` |
| [Fedora Cloud 44 x64, RPM](https://github.com/dream-num/open-workspace/actions/runs/46189544349/job/141116969885) | systemd | `f62c6fe814ce23248f6defcb2222a9f1b5d05a070b99efffff2877e5c9d620f5` |
| [macOS 15.8.2 ARM64, PKG](https://github.com/dream-num/open-workspace/actions/runs/46189544349/job/141116969873) | launchd | `6e0eb177b01442cd9e763f5e359414b9cfe3bc9c3d69489c30a415824baa4b44` |
| [Windows Server 2025 build 26100 x64, MSI](https://github.com/dream-num/open-workspace/actions/runs/46189544349/job/141116969646) | Service Control Manager | `9ee0317e1d237967a10632f78871150a57262eb4dfa51c00065d0e37175697a6` |

## Desktop Chrome on a private IPv4 address

On 2026-11-28 the server package from [PR #592](https://github.com/dream-num/open-workspace/pull/592) was installed locally on macOS ARM64. Chrome 158 opened the production setup page on the Mac's Wi-Fi IPv4 address and port 3443 after its temporary profile trusted the installation's public root. The first administrator created an account. After certificate renewal and a server restart, the leaf fingerprint changed and a fresh browser session signed in as the same administrator under the original root.

Google Chrome for Testing 156 exercised the [documented import steps](guides/installation.md#https-on-a-private-ipv4-address) in Certificate Manager using the native macOS file picker. The test address opened after importing `root.pem`. Removing that root and reloading the same address produced `NET::ERR_CERT_AUTHORITY_INVALID`. A separate Chrome 158 test trusted the same kind of installation root and accepted the permitted IP. With the same issuing key, matching test certificates for another IPv4 address, an IPv6 address and a reserved DNS name were all refused with `NET::ERR_CERT_INVALID`. Both browser checks ran on the server Mac. The following qualification extends this check to a separate desktop. Physical phone enrollment remains open under NIT-02.

## Desktop enrollment on two systems

On 2026-11-29 the private ARM64 server package ran on Debian 12 in a separate virtual machine. Desktop Google Chrome on macOS reached its assigned 192.168 address through a loopback-only SSH SOCKS tunnel for the guest's NAT. TLS terminated on Debian. Its installed command exported the public DER certificate and an Apple profile. The certificate imported into a temporary Chrome profile matched the SHA-256 fingerprint read from the server's installer. The owner created the first account, kept the same signed-in session while the running guest renewed the leaf, and signed in from a fresh profile. Chrome refused the same server before enrollment and after removal. The browser and server used separate OS instances on one physical host.

The [native store qualification](https://github.com/dream-num/open-workspace/actions/runs/46207042668) enrolled the actual public export in the Windows machine store for Chrome, and in the Ubuntu and Fedora system stores for their TLS clients. All three accepted the enrolled private IPv4 address and a renewed certificate, refused matching leaves for unrelated IPv4, IPv6 and DNS identities, and refused the original installation after removal. On macOS the Security framework checked the same address boundaries with a supplied anchor; Apple's property-list tool checked the exported profile contains the original DER root. Windows' built-in Schannel curl client rejected the valid IP SAN; the Windows result applies to Chrome.

On 2026-11-29 an administrator installed the exported system profile in macOS 26.5.1 on Apple silicon. The installed system-keychain root matched the fingerprint of the exported root. Desktop Chrome 158, using a fresh profile and normal certificate validation for each check, refused the private IPv4 address before enrollment, then returned the expected page over HTTPS. After the running gateway renewed its leaf under the same root, Chrome served the same page and reported the new leaf fingerprint. After the administrator removed the test profile, the exact root fingerprint was absent from the system keychain. A new Chrome session refused the same running gateway with `ERR_CERT_AUTHORITY_INVALID`. The test listener was then stopped and the disposable authority removed.

## Open for release

The owner identifies the operating-system versions and architectures to support, signing identities for public packages, and the first DNS provider or existing delegation to qualify. Until an artifact has passed NIT-01 on its target and trust has passed NIT-02, that target remains unqualified. The browser diagnostic can be delivered independently.

The BP1-002/BP1-003 [operator workflow](guides/installation.md#public-https-and-private-device-enrollment) uses sealed DNS credentials and distinct staging/production state. The [listener qualification](../platform/server-core/src/tls/public.test.ts) exercises live TLS, scheduled renewal, recovery from issuance failure and disabling through a controlled issuer. Deployment acceptance uses the UI with the operator’s DNS zone and enrolls a physical device.

On 2026-12-03 the pinned lego 4.32.0 client and Pebble 2.10.3 ran on loopback in a Linux container with external networking disabled. The local CA verified five DNS-01 authorizations through DNS TXT queries. A real TLS 1.3 handshake saw a new fingerprint after renewal. An incorrect TXT response produced an ACME authorization failure; the existing bundle and served fingerprint survived the failure and restart. Advancing the scheduling clock by 13 hours triggered another successful renewal. The local DNS challenge adapter exercises the ACME protocol independently of a customer Cloudflare or AliDNS account.
