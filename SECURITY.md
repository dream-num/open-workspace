# Security Policy

Open Workspace treats security vulnerabilities with high priority and coordinates disclosure responsibly.

## Reporting a Vulnerability

**Do not report security vulnerabilities in public GitHub issues, pull requests, or discussions.**

Report vulnerabilities privately through GitHub's Private Vulnerability Reporting:

- https://github.com/dream-num/open-workspace/security/advisories/new

Include as much of the following as you can so we can reproduce and assess the report quickly:

- Affected version, commit SHA, or deployment configuration (SQLite or PostgreSQL, modules enabled, optional services).
- Step-by-step reproduction instructions or a minimal proof of concept.
- Expected security boundary versus observed behavior, and potential impact.
- Any suggested remediation or workaround, if known.

### Response Timelines

- **Acknowledgement:** within 48 hours of submission.
- **Initial triage and severity assessment:** within 5 business days.
- **Status updates:** at least once every 7 days while remediation is in progress, or sooner for critical and actively exploited issues.

## Supported Versions and Maintenance Window

| Release line | Status | Security support policy |
| --- | --- | --- |
| Phase 1 / trial series (`0.x`, `main`) | Active | Security fixes land on `main` and the latest tagged pre-release. Stored data is preserved across upgrades. |
| `v1.x` (starting at `v1.0.0`) | Planned | The latest minor release (`1.x`) receives all security patches. The previous minor release (`1.(x-1)`) receives critical and high security fixes during the transition window. Each active major line carries a minimum 12-month security maintenance window; exact end-of-support dates are announced in release notes. |
| Older releases | Unsupported | Upgrade to the latest supported release. |

## Security Advisories and Coordinated Disclosure

- **Minimal pre-release disclosure:** Fixes for unreported or embargoed vulnerabilities are developed privately (for example, in a private GitHub Security Advisory fork). Commits, pull requests, and public communications say no more than they must until the patched release is published (see [AGENTS.md](AGENTS.md)).
- **Advisory publication:** Once a fix ships in a release, we publish a GitHub Security Advisory documenting affected versions, patched versions, CVSS severity, upgrade or mitigation steps, and a CVE identifier where applicable.
- **EU Cyber Resilience Act (CRA) response:** For actively exploited vulnerabilities and severe security incidents, our maintainers follow the 24-hour early warning, 72-hour notification, and final reporting runbook in [docs/guides/security-response.md](docs/guides/security-response.md).

## Release Provenance, SBOM, and Signature Verification

Every release produced by [.github/workflows/release.yml](.github/workflows/release.yml) includes:

- A deterministic, machine-readable **CycloneDX 1.5 JSON SBOM** (`open-workspace.sbom.cdx.json`) generated from `package.json`, workspace manifests, and `pnpm-lock.yaml` via `pnpm sbom` ([scripts/sbom.mjs](scripts/sbom.mjs)).
- Third-party license notices (`third-party-licenses.txt`; see [NOTICE](NOTICE) and [docs/licenses.md](docs/licenses.md)).
- A SHA-256 digest manifest (`SHA256SUMS`).
- **Sigstore keyless OIDC signatures** (`.sigstore.json` bundles produced with `cosign sign-blob`) and **GitHub build provenance and SBOM attestations** (`actions/attest-build-provenance` and `actions/attest-sbom`).

### Verifying Release Checksums

```sh
sha256sum --check SHA256SUMS
```

### Verifying GitHub Build Provenance and SBOM Attestations

```sh
# Verify SLSA build provenance for a downloaded release artifact
gh attestation verify open-workspace-v1.0.0.tar.gz \
  --repo dream-num/open-workspace

# Verify the CycloneDX SBOM attestation
gh attestation verify open-workspace-v1.0.0.tar.gz \
  --repo dream-num/open-workspace \
  --predicate-type https://cyclonedx.org/bom
```

### Verifying Sigstore Blob Signatures

Release `.sigstore.json` bundles use the standard Sigstore bundle format (`--new-bundle-format` in Cosign v2; default in Cosign v3):

```sh
cosign verify-blob \
  --new-bundle-format \
  --bundle open-workspace.sbom.cdx.json.sigstore.json \
  --certificate-identity-regexp '^https://github\.com/dream-num/open-workspace/\.github/workflows/release\.yml@' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  open-workspace.sbom.cdx.json
```

### Verifying Published Container Images (`v1.0+`)

Container images are published to GitHub Container Registry only from stable `v1.0.0+` releases (or when explicitly triggered by a maintainer). Verify any published image by immutable digest:

```sh
cosign verify \
  --new-bundle-format \
  --certificate-identity-regexp '^https://github\.com/dream-num/open-workspace/\.github/workflows/release\.yml@' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  ghcr.io/dream-num/open-workspace@sha256:<digest>
```
