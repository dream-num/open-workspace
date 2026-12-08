# 0085 Open Workspace source license: Apache-2.0

Date: 2026-12-08. Status: accepted (BP71, Plan 2026-12-08 Part RD.1). Extends [decision 0007](0007-development-license.md) and [decision 0019](0019-licenses.md).

## Context

[Decision 0019](0019-licenses.md) deliberately kept the repository's own source license open while enforcing permissive, commercially usable dependency rules (`MIT`, `Apache-2.0`, `BSD`, `ISC`; no GPL, AGPL, LGPL, or source-available restrictions in workspace code, Univer apart) so the owner could choose the project's license before public release.

On 2026-12-08, as part of Phase 1 release readiness (`RD.1`), the owner settled the repository's source license.

## Decision

1. **Apache-2.0 for Open Workspace source code.**
   - Open Workspace is licensed under the **Apache License, Version 2.0** (`Apache-2.0`).
   - `BP72` adds the canonical `LICENSE` file (Apache License 2.0 text), a root `NOTICE` file, and `"license": "Apache-2.0"` in every workspace package's `package.json`.
   - Every third-party dependency must remain compatible with `Apache-2.0`, which [decision 0019](0019-licenses.md) and `scripts/licenses.mjs` (`pnpm check`) already enforce.

2. **Univer SDK keeps its own separate license.**
   - All `@univerjs/*`, `@univerjs-pro/*`, and `@univer-cli/*` packages remain licensed separately under Univer's own terms, as recorded in [decision 0007](0007-development-license.md).
   - The localhost development runtime license committed in `platform/core/src/license.ts` and `platform/server-core/src/license.ts` (via `pnpm license:sync`) is a development runtime entitlement only, not the source license of Open Workspace.
   - The repository `README.md` states both the `Apache-2.0` license of Open Workspace and that Univer's packages are licensed separately.

3. **Explicitly deferred to the owner (not decided in code).**
   - Commercial licensing terms for hosted or enterprise offerings;
   - How production deployments obtain and manage Univer's production license;
   - Contribution acceptance terms (such as CLA or DCO policy).

   These wait for explicit owner decisions (`needs-owner` issues) and nothing about them is encoded in software or build tooling.

## Alternatives

- **MIT License (refused).** Lacks Apache-2.0's explicit patent grant and patent retaliation clause, which enterprise self-hosters and corporate adopters expect.
- **Copyleft (AGPL-3.0 / GPL-3.0) or source-available (BSL / Elastic License) (refused).** Contradicts the owner's decision for a permissive open-source platform and conflicts with [decision 0019](0019-licenses.md)'s no-copyleft stance.
- **Leaving the repository unlicensed until v1.0 (refused).** Blocks external evaluation, security researchers, SBOM license generation (`RD.2`), and Phase 1 exit (`PB.5`).

## Consequences

- `README.md` states the `Apache-2.0` license and Univer's separate license terms.
- `BP72` commits `LICENSE`, `NOTICE`, and `"license": "Apache-2.0"` across all workspace manifests, and includes accurate SPDX license identifiers in generated CycloneDX SBOMs (`RD.2`).
- `docs/architecture.md` section 21 marks the project license parameter as settled (`Apache-2.0`).
