# Security Vulnerability and Incident Response Runbook (EU CRA)

This runbook defines who does what when Open Workspace receives a security vulnerability report, detects an actively exploited vulnerability, or experiences a severe security incident. It implements the security reporting obligations of the **EU Cyber Resilience Act (CRA)** (Regulation (EU) 2024/2847), whose Article 14 reporting duties took effect on **2026-09-11**, and prepares for full CRA applicability on **2027-12-11**.

Public reporting instructions live in [SECURITY.md](../../SECURITY.md).

## 1. EU CRA Mandatory Reporting Timelines (In Force Since 2026-09-11)

When the project becomes aware of **(a) an actively exploited vulnerability** in Open Workspace or **(b) a severe incident** impacting the security of Open Workspace, the statutory reporting clock starts immediately upon awareness (`T0`, recorded in UTC):

| Deadline | Trigger | Recipients | Required contents |
| --- | --- | --- | --- |
| **Within 24 hours** (`T0 + 24h`) — **Early warning** | Actively exploited vulnerability OR severe incident | Designated CSIRT and ENISA (simultaneously via the EU Single Reporting Platform) | Product identity and affected versions; whether exploitation or the incident is suspected to stem from unlawful or malicious acts; whether it could have cross-border impact; EU Member States known to be affected. |
| **Within 72 hours** (`T0 + 72h`) — **Vulnerability / incident notification** | Actively exploited vulnerability OR severe incident | Designated CSIRT and ENISA | General product information; nature of the exploit or incident; initial assessment of severity and impact; indicators of compromise (IoCs) where available; corrective or mitigating measures already taken or available to users. |
| **Within 14 days of fix availability** — **Final report (vulnerability)** | Actively exploited vulnerability | Designated CSIRT and ENISA | Detailed description of the vulnerability, root cause, severity, and impact; information about the malicious actor if known; details of the corrective or mitigating measure applied and shipped. |
| **Within 1 month of 72h report** — **Final report (severe incident)** | Severe incident | Designated CSIRT and ENISA | Detailed description of the incident, severity, and impact; type of threat or root cause; applied and ongoing mitigation measures. |
| **Without undue delay** — **User notification** | Actively exploited vulnerability OR severe incident | Affected deployers and users (GitHub Security Advisory and release notes) | Plain description of the risk and concrete mitigating or upgrade steps. |

> Never include secrets, credentials, private user data, or unpatched exploit details in public issues, pull requests, logs, or status updates (see [AGENTS.md](../../AGENTS.md)).

## 2. Roles and Responsibilities

| Role | Responsibilities |
| --- | --- |
| **Repository Owner** | Final decision authority on severity classification, CRA reportability, official submissions to the designated CSIRT and ENISA Single Reporting Platform, CVE/advisory publication timing, and deployer notifications. |
| **Security Triage Lead** | Monitors GitHub Private Vulnerability Reporting, acknowledges reports within 48 hours, reproduces issues privately, checks affected dependency versions via `pnpm sbom` and `pnpm audit`, starts the UTC incident timeline log, and escalates immediately to the Repository Owner whenever active exploitation or a severe incident is suspected. |
| **Module / Engineering Owner** | Develops the minimal fix and regression tests in a private GitHub Security Advisory fork (never in a public branch or public PR before coordinated release). Keeps commit messages and release-bound PR descriptions minimal until the fix ships. |
| **Release Maintainer** | Cuts the patched release tag, verifies that [.github/workflows/release.yml](../../.github/workflows/release.yml) publishes the CycloneDX 1.5 SBOM (`open-workspace.sbom.cdx.json`), `SHA256SUMS`, Sigstore signatures, and GitHub attestations, and coordinates publishing the GitHub Security Advisory immediately after artifacts are verified. |

## 3. Incident and Vulnerability Response Procedure

### Phase 1: Intake and Immediate Escalation (`T0` to `T0 + 4h`)

1. Receive the report via GitHub Private Vulnerability Reporting (`https://github.com/dream-num/open-workspace/security/advisories/new`). If a vulnerability is accidentally filed as a public issue, immediately notify the Repository Owner to hide or delete the sensitive details and move coordination to a private advisory.
2. Open a private incident log (outside the public repository) recording `T0` (UTC timestamp of first awareness), reporter contact, affected component, and initial evidence.
3. Escalate immediately to the **Repository Owner** if any of the following hold:
   - Evidence of exploitation in the wild (actively exploited vulnerability).
   - Compromise of release infrastructure, signing keys, build pipeline, or hosted trial instances (severe incident).
   - Critical-severity authentication, authorization, cross-organization isolation, or remote code execution flaw.

### Phase 2: Triage, Impact Analysis, and 24-Hour Early Warning (`T0 + 4h` to `T0 + 24h`)

1. Reproduce the issue in an isolated environment and confirm affected versions and configurations (SQLite, PostgreSQL, HTTP, MCP, CLI, optional services).
2. If a third-party dependency is involved, inspect the release CycloneDX SBOM (`pnpm sbom` via [scripts/sbom.mjs](../../scripts/sbom.mjs)) and run `pnpm audit` to identify all affected packages and transitive consumers.
3. Determine CRA reportability with the **Repository Owner**:
   - If actively exploited or a severe incident, the **Repository Owner** files the **24-hour early warning** via the ENISA Single Reporting Platform / designated CSIRT before `T0 + 24h`, and logs the submission reference and UTC timestamp.
4. Draft temporary mitigations or configuration workarounds (for example, disabling an affected connector or module via `WORKSPACE_MODULES`) if a patch cannot ship immediately.

### Phase 3: Private Remediation and 72-Hour Notification (`T0 + 24h` to `T0 + 72h`)

1. Create a private temporary fork from the GitHub Security Advisory to develop the patch and regression tests.
2. Verify the fix across unit tests (`pnpm test:unit`), static checks (`pnpm check`), and relevant end-to-end tests on both SQLite and PostgreSQL without revealing vulnerability mechanics publicly.
3. If the issue is CRA-reportable, the **Repository Owner** submits the **72-hour notification** with initial severity, impact assessment, IoCs, and available mitigations before `T0 + 72h`.

### Phase 4: Signed Release and Advisory Coordination

1. Merge the private fix and tag the patched release (`v*`), triggering [.github/workflows/release.yml](../../.github/workflows/release.yml) to generate and sign:
   - Release bundle and typed client artifacts
   - CycloneDX 1.5 JSON SBOM (`open-workspace.sbom.cdx.json`)
   - `SHA256SUMS`
   - Sigstore keyless OIDC `.sigstore.json` bundles and GitHub provenance/SBOM attestations
2. Verify the published artifacts using the commands in [SECURITY.md](../../SECURITY.md).
3. Publish the GitHub Security Advisory (and request/publish a CVE identifier if not yet assigned), crediting the reporter where consented, and notify affected users without undue delay.

### Phase 5: Final Report and Post-Mortem

1. For CRA-reportable events, the **Repository Owner** submits the **Final Report**:
   - Within **14 days** of making the corrective or mitigating measure available (for actively exploited vulnerabilities); or
   - Within **1 month** of the 72-hour notification (for severe incidents).
2. Record root cause, detection gaps, and preventive guardrails (regression tests, static checks, or security review items) in a post-incident review after public disclosure.

## 4. 2027-12-11 Full CRA Applicability Checklist

The remaining obligations of Regulation (EU) 2024/2847 apply from **2027-12-11**. Track readiness against this checklist before general commercial availability:

- [x] **Coordinated vulnerability disclosure policy:** Public [SECURITY.md](../../SECURITY.md) with private reporting channel, supported versions, and disclosure policy.
- [x] **Active exploitation and severe-incident runbook:** This document, covering 24h / 72h / 14d / 1m reporting roles and escalation.
- [x] **Machine-readable SBOM:** Deterministic CycloneDX 1.5 JSON SBOM generated in CI from lockfile and workspace manifests ([scripts/sbom.mjs](../../scripts/sbom.mjs)).
- [x] **Signed release artifacts and provenance:** Sigstore keyless OIDC signing and GitHub build provenance / SBOM attestations ([.github/workflows/release.yml](../../.github/workflows/release.yml)).
- [x] **License compliance and third-party notices:** Apache-2.0 root [LICENSE](../../LICENSE), [NOTICE](../../NOTICE), dependency license policy ([decision 0019](../decisions/0019-licenses.md)), and third-party license inventory ([docs/licenses.md](../licenses.md)).
- [ ] **External security review closure:** Close all high and critical findings from the external security review before `v1.0.0`.
- [ ] **Security support period notice:** Publish the concrete end-of-support dates for the `v1.x` release line in release notes upon `v1.0.0` tagging (commercial distribution terms remain with the Repository Owner).
- [ ] **Annex I & Annex VII technical documentation:** Finalize product threat model, secure-by-default verification record, and user security configuration guidance before 2027-12-11.
- [ ] **Conformity assessment & EU Declaration of Conformity (where commercially applicable):** Complete conformity assessment and retain technical documentation for the statutory period prior to any regulated commercial placement on the EU market.
