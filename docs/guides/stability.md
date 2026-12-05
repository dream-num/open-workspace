# Data stability, upgrade CI guards, and v1.0 release cutover (BP45)

How Open Workspace guarantees that **stored data survives every upgrade from the first trial version onward** (`STAB-BP-001` to `STAB-BP-004`, `STB-001` to `STB-003`; [decision 0075](../decisions/0075-trial-internet-stored-data-imports-data-nodes.md)), and how the owner freezes programmatic interfaces (HTTP API, events, capabilities) on the v1.0 release date ([#1153](https://github.com/dream-num/open-workspace/issues/1153)).

Per [AGENTS.md](../../AGENTS.md#several-agents-at-once) (updated 2026-12-06):

> Before the first release the HTTP API, events and capabilities may still change without being kept; stored data never loses what people saved, and CI checks it.

- **Stored data (`platform/database/stability-baseline.json`, schema snapshots, upgrade drill, Univer fixtures):** protected **live now** in `mode: "trial"`, enforced on every pull request in CI. Complete organization export/import is **not** the upgrade path.
- **Programmatic contracts (`scripts/contract-baseline.json`):** remain in `mode: "pre-release"` until the owner sets the v1.0 release date and runs `pnpm stability:freeze`.

## 1. The four live CI checks (every pull request)

| Check | Script / Test | Committed artifacts | What it catches |
| --- | --- | --- | --- |
| **Check 1 — Dual-DB schema snapshots & `migration` PR label gate** (`STAB-BP-001`, `STB-001`) | `scripts/schema-snapshot.mjs`, `scripts/schema-snapshot.test.mjs`, `scripts/migrations.mjs`, `scripts/migrations.test.mjs` | `platform/database/schema-snapshot.sqlite.json`, `platform/database/schema-snapshot.postgres.json`, `platform/database/stability-baseline.json` | Fails `pnpm check` and CI on unmigrated schema drift, edited or removed baselined migrations (`id <= lastMigrationId`), back-inserted IDs, un-allowlisted `workspace_id` tables lacking `ON DELETE CASCADE`, or any destructive schema change (table/column drop or rename, column type narrowing, `NOT NULL` column without a default, nullable tightened to `NOT NULL`, `TRUNCATE`, or `DROP+CREATE`) without a data-preserving forward migration carrying existing rows over **and** the `migration` pull request label in CI. |
| **Check 2 — Realistic multi-module upgrade drill (SQLite & PostgreSQL)** (`STAB-BP-002`, `STB-002`) | `apps/api/src/upgrade-drill.test.ts`, `platform/database/src/stability.test.ts` | `platform/database/fixtures/upgrade-baseline/` (`baseline.sqlite`, `baseline.postgres.sql`, `baseline.matrix.{sqlite,postgres}.json`, `expected-baseline.json`, `manifest.json`) | On every PR, loads the committed SQLite and PostgreSQL trial baseline databases holding realistic data across Organization, Departments, Members, Groups (BP25), Settings, Retention, Drive/Office (doc, sheet, slide), Chat, Calendar, Contacts, Mail, Flows, Sites, and Models; applies all current migrations; starts the real API server; opens every saved item via authenticated HTTP/capability calls; and compares every field against `expected-baseline.json`. |
| **Check 3 — Old Univer documents compatibility suite** (`STAB-BP-003`) | `apps/api/src/univer-compat.test.ts` | `platform/database/fixtures/univer-compat/` (`sample-doc.json`, `sample-sheet.json`, `sample-slide.json`, `sample-table.json`, `manifest.json`) | On every PR and every Univer SDK upgrade, opens committed real Univer snapshots (Document, multi-sheet Workbook with formulas & styles, Slides with layouts & speaker notes, Smart Table / Base with typed fields & records) through the real Office API and `@univer-cli/headless-univer`, verifying read fidelity, live formula recalculation, and post-upgrade edits. |
| **Check 4 — Moving the baseline forward** (`STAB-BP-004`) | `scripts/stability-baseline.mjs` (`pnpm stability:baseline`) | All schema snapshots, upgrade-baseline fixtures, and `platform/database/stability-baseline.json` | Rebuilds and commits the new trial baseline in one reproducible command whenever a new version is given to the internal trial. |

Additionally, `scripts/contract-compat.mjs` runs inside `pnpm check` (`scripts/capabilities.mjs --parity --contracts`), computing the deterministic contract fingerprint in `pre-release` mode today and enforcing strict backward-compatible evolution once frozen at v1.0 (`STB-003`).

## 2. Running the checks locally

```sh
# 1. Migration integrity, cascade safety, and trial/release checksums
node --experimental-strip-types scripts/migrations.mjs --check

# 2. Schema snapshots (SQLite live + PostgreSQL live when WORKSPACE_TEST_DATABASE_URL is set)
WORKSPACE_TEST_DATABASE_URL="postgres://workspace:workspace@127.0.0.1:5432/postgres" \
  node --experimental-strip-types scripts/schema-snapshot.mjs --check --require-postgres

# 3. Unit tests for all three static gates
WORKSPACE_TEST_DATABASE_URL="postgres://workspace:workspace@127.0.0.1:5432/postgres" \
  node --experimental-strip-types --test \
  scripts/migrations.test.mjs scripts/schema-snapshot.test.mjs scripts/contract-compat.test.mjs

# 4. Multi-module upgrade drill (SQLite & PostgreSQL) + historical checkpoint drill + Univer compat suite
WORKSPACE_TEST_DATABASE_URL="postgres://workspace:workspace@127.0.0.1:5432/postgres" \
  node --experimental-strip-types --test \
  platform/database/src/stability.test.ts \
  apps/api/src/upgrade-drill.test.ts \
  apps/api/src/univer-compat.test.ts
```

## 3. Changing stored data in a pull request

### Clean additive changes (no `migration` label needed)

Adding a new table, adding a nullable column, adding a `NOT NULL` column **with a `DEFAULT`**, widening a column type (for example `INTEGER` → `BIGINT` or `VARCHAR(50)` → `TEXT`), relaxing `NOT NULL` to nullable, or adding an index:

1. Add a new paired migration in `platform/database/src/schema/` with an `id` strictly greater than `lastMigrationId` in `platform/database/stability-baseline.json`. **Never edit or remove an already-baselined migration.**
2. Ensure every new table carrying `workspace_id` cascades deletion via `REFERENCES workspaces(id) ON DELETE CASCADE` (or transitively through a cascading parent).
3. Update the committed schema snapshots for **both** SQLite and PostgreSQL:

   ```sh
   WORKSPACE_TEST_DATABASE_URL="postgres://workspace:workspace@127.0.0.1:5432/postgres" \
     node --experimental-strip-types scripts/schema-snapshot.mjs --write
   ```

4. Run `pnpm check` and `apps/api/src/upgrade-drill.test.ts` on both SQLite and PostgreSQL. No `migration` PR label is required.

### Destructive schema changes (requires data-preserving migration + `migration` PR label)

Any change that **drops or renames a table or column, narrows a column type, adds a `NOT NULL` column without a default, tightens a nullable column to `NOT NULL`, changes a primary key, or runs `TRUNCATE` / drop-and-recreate** is flagged as destructive by `scripts/schema-snapshot.mjs`:

1. Write a new forward migration (`id > lastMigrationId`) paired on both SQLite and PostgreSQL that **carries existing stored rows over** (for example copying rows via `INSERT INTO ... SELECT`, backfilling via `UPDATE ... SET`, or preserving data via `RENAME`).
2. Declare `dataMigration` on the migration object in `platform/database/src/schema/`:

   ```ts
   dataMigration: {
     strategy: "copy-table", // "backfill" | "copy-table" | "rename" | "owner-approved-delete"
     description: "Copies existing rows into the new table preserving every user record before swapping.",
   }
   ```

   *(After the v1.0 release freeze, destructive drops/renames also require the two-release deprecation marker `removes: { since: "<release>" }` per [cluster design, section 11](../design/cluster.md#11-upgrades-and-rolling-changes).)*
3. Regenerate both schema snapshots (`scripts/schema-snapshot.mjs --write`).
4. Add the **`migration`** label to the pull request and describe in the PR body how stored data moves on both SQLite and PostgreSQL.
5. **Review rules ([decision 0075](../decisions/0075-trial-internet-stored-data-imports-data-nodes.md)):**
   - **The lead reviews every `migration` pull request.**
   - **The owner must explicitly approve any change that would delete people's stored data** (`strategy: "owner-approved-delete"`).
6. Keep `apps/api/src/upgrade-drill.test.ts` green on both SQLite and PostgreSQL.

## 4. Advancing the trial baseline (`pnpm stability:baseline`)

Whenever a new version is prepared for the internal trial (so the new trial release becomes the protected floor for every subsequent PR):

```sh
# Uses WORKSPACE_TEST_DATABASE_URL if set, otherwise starts embedded PostgreSQL automatically
WORKSPACE_TEST_DATABASE_URL="postgres://workspace:workspace@127.0.0.1:5432/postgres" \
  pnpm stability:baseline -- --release 0.1.0-trial.2
```

`scripts/stability-baseline.mjs` executes four deterministic steps:

1. Regenerates `platform/database/schema-snapshot.sqlite.json` and `platform/database/schema-snapshot.postgres.json`.
2. Rebuilds `platform/database/fixtures/upgrade-baseline/baseline.sqlite`, `baseline.postgres.sql`, `baseline.matrix.{sqlite,postgres}.json`, `expected-baseline.json`, and `manifest.json` from the live codebase, asserting SQLite and PostgreSQL readbacks are identical and smoke-loading `baseline.postgres.sql` into a fresh empty PostgreSQL database.
3. Updates `platform/database/stability-baseline.json` with the new `lastMigrationId` and normalized SHA-256 checksums for every migration while preserving all `cascadeAllowlist` entries (refusing any un-allowlisted cascade violation).
4. Leaves `scripts/contract-baseline.json` in `mode: "pre-release"` until v1.0 cutover.

Verify immediately after advancing:

```sh
pnpm check
WORKSPACE_TEST_DATABASE_URL="postgres://workspace:workspace@127.0.0.1:5432/postgres" \
  node --experimental-strip-types --test \
  scripts/migrations.test.mjs scripts/schema-snapshot.test.mjs \
  platform/database/src/stability.test.ts apps/api/src/upgrade-drill.test.ts apps/api/src/univer-compat.test.ts
```

## 5. Release cutover playbook (v1.0, tracked in #1153)

When the owner sets the v1.0 release date and approves release acceptance (`G10`), switching programmatic contracts from `pre-release` to strict frozen compatibility is one cutover commit:

1. **Advance the upgrade baseline and freeze both baselines** for the release version (for example `1.0.0`):

   ```sh
   WORKSPACE_TEST_DATABASE_URL="postgres://workspace:workspace@127.0.0.1:5432/postgres" \
     pnpm stability:baseline -- --release 1.0.0
   pnpm stability:freeze -- --release 1.0.0
   ```

   `scripts/stability-freeze.mjs` updates `platform/database/stability-baseline.json` to `"mode": "frozen"` (enforcing two-release `removes: { since }` on destructive DDL) and `scripts/contract-baseline.json` to `"mode": "frozen"` (freezing the canonical fingerprint across all capabilities, events, and HTTP routes).

2. **Flip the programmatic compatibility policy in `AGENTS.md`**:
   - Update the rule in [AGENTS.md](../../AGENTS.md#several-agents-at-once) to record that from the v1.0 release tag onward, HTTP APIs, events, and capabilities are kept backward-compatible alongside stored data (`STB-001` to `STB-003`, `STAB-BP-001` to `STAB-BP-004`).

3. **Verify everything (`pnpm verify`)**, commit, merge to `main`, and tag `v1.0.0`.

## 6. Evolving HTTP, MCP, CLI and event contracts safely after v1.0

Once `scripts/contract-baseline.json` is frozen at v1.0, `diffContracts(baseline, current)` enforces contravariant input compatibility and covariant output/event compatibility:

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
