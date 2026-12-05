# Data stability, API evolution and release cutover (BP45)

How Open Workspace protects stored data and programmatic contracts from the first production release (`v1.0`) onward (`STB-001` to `STB-003`, `STB-AT-01`), and how the owner cuts the first release once the release date is set ([#1153](https://github.com/dream-num/open-workspace/issues/1153)).

Until the owner sets the v1.0 release date and runs the cutover below, the compatibility policy in [AGENTS.md](../../AGENTS.md#several-agents-at-once) remains in pre-release mode, and both stability baselines stay in `mode: "pre-release"`.

## 1. What the stability gates check

| Gate | Script & tests | Baseline file | Pre-release mode | Frozen post-release mode |
| --- | --- | --- | --- | --- |
| Migration integrity & cascade safety (`STB-001`) | `scripts/migrations.mjs`, `scripts/migrations.test.mjs` | `platform/database/stability-baseline.json` | Enforces strictly unique ascending migration IDs, paired SQLite/PostgreSQL SQL, and `ON DELETE CASCADE` (or documented allowlist exception) on every `workspace_id` table | Also refuses removed migrations, modified SQLite/PostgreSQL checksums, IDs inserted at or below `lastMigrationId`, and destructive DDL (`DROP TABLE`, `DROP COLUMN`, `TRUNCATE`, `RENAME`) without `removes: { since }` |
| Dual-DB forward migration (`STB-002`) | `platform/database/src/stability.test.ts` | Live `workspaceMigrations` | Runs on SQLite and PostgreSQL: migrates through historical checkpoints (`<= 100` → `<= 250`), seeds workspace/user/Drive/Mail/settings rows, upgrades to HEAD, verifies zero data loss across every row and table, and checks idempotent re-execution | Same dual-DB verification; add the v1.0 release migration watermark as an additional checkpoint when v1.0 ships |
| Public API, MCP, CLI & event contracts (`STB-003`) | `scripts/contract-compat.mjs`, `scripts/contract-compat.test.mjs` (also run inside `scripts/capabilities.mjs --contracts`) | `scripts/contract-baseline.json` | Computes and verifies the deterministic SHA-256 fingerprint across all capabilities, events, and OpenAPI HTTP routes without blocking pre-release iteration | Runs `diffContracts(baseline, current)` and fails `pnpm check` on any breaking change while permitting additive evolution |

Both `scripts/migrations.mjs` and `scripts/capabilities.mjs --parity --contracts` run automatically in `pnpm check`.

## 2. Running the checks manually

```sh
# Migration integrity, cascade safety, and baseline checksums
node --experimental-strip-types scripts/migrations.mjs --check

# Public HTTP / MCP / CLI / event contract compatibility
node --experimental-strip-types scripts/contract-compat.mjs --check

# Unit tests for both gates
node --test scripts/migrations.test.mjs scripts/contract-compat.test.mjs

# Dual-database forward-migration and idempotency verification (SQLite + PostgreSQL)
WORKSPACE_TEST_DATABASE_URL="postgres://workspace:workspace@127.0.0.1:5432/postgres" \
  node --experimental-strip-types --test platform/database/src/stability.test.ts
```

To inspect a full contract snapshot or diff two local branches without modifying the repository baseline:

```sh
node --experimental-strip-types scripts/contract-compat.mjs --write-baseline --out /tmp/contract-snapshot.json
```

## 3. Release cutover playbook (v1.0, tracked in #1153)

When the owner sets the v1.0 release date and approves release acceptance (`G10`), switching from pre-release mode to strict compatibility enforcement is a single cutover commit:

1. **Freeze both baselines** for the release version (for example `1.0.0`):

   ```sh
   pnpm stability:freeze -- --release 1.0.0
   ```

   This runs `scripts/stability-freeze.mjs`, which:
   - updates `platform/database/stability-baseline.json` to `"mode": "frozen"`, records `release`, `frozenAt`, `lastMigrationId`, and normalized SHA-256 checksums for every migration's `sqlite` and `postgres` SQL, while preserving all `cascadeAllowlist` reasons;
   - updates `scripts/contract-baseline.json` to `"mode": "frozen"`, records `release`, `frozenAt`, the canonical contract `fingerprint`, and every capability, event, and HTTP route snapshot.

2. **Flip the compatibility policy in `AGENTS.md`**:
   - Replace the bullet `"Before the first release, nothing is kept for compatibility"` in [AGENTS.md](../../AGENTS.md#several-agents-at-once) with the post-release stability rule naming the release tag and date (referencing `STB-001` to `STB-003` and this guide).

3. **Verify everything**:

   ```sh
   pnpm verify
   ```

   Confirm `pnpm check` prints both:
   - `Migrations verified (frozen release 1.0.0): …`
   - `Contracts verified (frozen release 1.0.0): …`

4. **Commit and tag `v1.0.0`**:
   - Commit the frozen baselines and `AGENTS.md` update together, merge to `main`, and tag the release.

## 4. Evolving schemas safely after v1.0

- **Never edit or remove a shipped migration.** Once a migration ID is in the frozen baseline, always add a new migration with an ID strictly greater than `lastMigrationId`.
- **Keep SQLite and PostgreSQL paired.** Every migration declares both `sqlite` and `postgres` SQL in the same object ([platform/database/README.md](../../platform/database/README.md#rules-here)).
- **Cascade workspace deletion.** Every new table carrying `workspace_id` must reference `workspaces(id) ON DELETE CASCADE` (or cascade transitively via a parent foreign key). Only add an entry to `cascadeAllowlist` in `platform/database/stability-baseline.json` when retention or operational semantics intentionally require explicit cleanup, with a clear reason.
- **Two-release destructive DDL.** Dropping or renaming a column or table requires two releases ([cluster design, section 11](../design/cluster.md#11-upgrades-and-rolling-changes)):
  1. Release `N`: stop reading/writing the old column or table in application code.
  2. Release `N+1`: add the drop migration annotated with `removes: { since: "<N>" }` so PostgreSQL clusters wait until every active node runs release `N` or later before executing the drop.
- **Keep forward-migration coverage current.** After each major release, verify that upgrading seeded data from the previous release watermark to HEAD passes on both SQLite and PostgreSQL in `platform/database/src/stability.test.ts`.

## 5. Evolving HTTP, MCP, CLI and event contracts safely after v1.0

`diffContracts(baseline, current)` enforces contravariant input compatibility and covariant output/event compatibility:

| Change | Allowed after v1.0? | Notes |
| --- | --- | --- |
| Add a new capability, event, HTTP route, or channel | Yes (additive) | Existing callers are unaffected |
| Add a new optional input property | Yes (additive) | Existing callers omitting it remain valid |
| Make a required input property optional | Yes (additive) | Relaxes caller requirements |
| Widen an input type, enum, union (`anyOf`/`oneOf`), or numeric/length bound | Yes (additive) | Accepts a strict superset of prior inputs |
| Add a new output property or event data property | Yes (additive) | Existing consumers ignore unknown fields |
| Narrow an output type (e.g. `["string", "null"]` → `"string"`) | Yes (safe) | Every returned value still satisfies prior schema |
| Remove a capability, event, channel, or HTTP route | **No (breaking)** | Introduce a new capability ID or versioned route instead |
| Make an input property required, remove a declared input property, or disallow `additionalProperties` | **No (breaking)** | Existing callers would be rejected |
| Narrow an input type, enum, or union, or tighten bounds/patterns | **No (breaking)** | Previously valid inputs would fail validation |
| Remove an output/event property, optionalize a required output property, widen an output enum, or change an output type incompatibly | **No (breaking)** | Existing consumers would fail parsing |
| Change capability `kind`, `execution`, weaken `idempotent`, or escalate `effect` | **No (breaking)** | Changes caller retry, async, or approval semantics |

When a genuinely incompatible operation is required after v1.0, introduce a new capability ID (or a versioned route path) alongside the existing one rather than breaking existing callers.
