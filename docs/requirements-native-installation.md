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

## Desktop Chrome on a private IPv4 address

On 2026-11-28 the server package from [PR #592](https://github.com/dream-num/open-workspace/pull/592) was installed locally on macOS ARM64. Chrome 158 opened the production setup page on the Mac's Wi-Fi IPv4 address and port 3443 after its temporary profile trusted the installation's public root. The first administrator created an account. After certificate renewal and a server restart, the leaf fingerprint changed and a fresh browser session signed in as the same administrator under the original root.

Google Chrome for Testing 156 exercised the [documented import steps](guides/installation.md#https-on-a-private-ipv4-address) in Certificate Manager using the native macOS file picker. The test address opened after importing `root.pem`. Removing that root and reloading the same address produced `NET::ERR_CERT_AUTHORITY_INVALID`. A separate Chrome 158 test trusted the same kind of installation root and accepted the permitted IP. With the same issuing key, matching test certificates for another IPv4 address, an IPv6 address and a reserved DNS name were all refused with `NET::ERR_CERT_INVALID`. Both browser checks ran on the server Mac. Enrollment on a separate desktop and on a physical phone remains open under NIT-02.

## Open for release

The owner identifies the operating-system versions and architectures to support, signing identities for public packages, and the first DNS provider or existing delegation to qualify. Until an artifact has passed NIT-01 on its target and trust has passed NIT-02, that target remains unqualified. The browser diagnostic can be delivered independently.
