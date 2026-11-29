# Repeat the M1.0 provider probes

These probes reproduce the observations in the [verification report](../../../modules/chat/VERIFICATION.md) using synthetic data and an isolated Tuwunel process. They run from a scratch directory outside the Workspace build.

Use Node 24 and the [Tuwunel 2.0.0 release](https://github.com/matrix-construct/tuwunel/releases/tag/v2.0.0-assets). The measured binary was the Linux x86-64 v1 `.zst` asset. Match its SHA-256 against the release entry before decompressing it with `zstd -d`. The probes use the Apache-2.0 Matrix SDK for live Chat behavior. Vite and Playwright use the versions already pinned in the Workspace lockfile and exercise the browser loading boundary. `loglevel` suppresses SDK transport output during the probes. Google Chrome is required only for that browser check.

## Prepare

Run this from the repository root. The setup prints the scratch path and writes a loopback-only server configuration and matching synthetic credentials there.

```sh
scratch="$(node tests/verification/chat/prepare.mts)"
npm install --prefix "$scratch" --no-save --package-lock=false matrix-js-sdk@45.1.0 loglevel@1.9.2 vite@7.3.8 @playwright/test@1.58.2
```

On Windows, use the same commands in WSL2 to run the probes there. To run Node and Chrome on the Windows host, prepare the scratch directory in PowerShell using `$scratch = node tests/verification/chat/prepare.mts` and use `npm.cmd` for installation. Use the mapped Linux path of that same scratch directory in the server terminal. The Windows probes reach WSL2 with localhost forwarding.

## Start the server

In a Linux or WSL2 terminal, set `scratch` to the scratch directory's Linux path and use a fresh directory on the Linux filesystem for Tuwunel data. Replace `/path/to/tuwunel` with the path to the released executable. Keep the terminal open while running the probes.

```sh
server_dir="$(mktemp -d)"
cd "$server_dir"
SSL_CERT_FILE="$scratch/ca.pem" /path/to/tuwunel --config "$scratch/tuwunel.toml"
```

Use a fresh server database with each new scratch directory. Run the policy probe first so that its first registration bootstraps the test administrator.

## Run the SDK, policy, search and replay probes

In a second terminal, set `scratch` to the scratch directory path used by Node. Each command also works in PowerShell with the same variable.

```sh
node "$scratch/probe-policy.mts"
node "$scratch/probe-sdk.mts"
node "$scratch/probe-controlled-search.mts"
node "$scratch/probe-search-stream.mts" search
node "$scratch/probe-search-stream.mts" prepare
node "$scratch/probe-search-stream.mts" stage
node "$scratch/probe-search-stream.mts" resume
```

- The policy probe seeds 25 earlier messages and checks the timeline and the 0, 20 and 25 message grants. The pinned version reports `directPreJoin: 0`, `directSearchResults: 0` and `directSearchCount: 25` on the `late_history` line. This is the failed acceptance condition. The other lines report guest permissions, native suspension and room and device revocation.
- The SDK probe checks live thread order, receipts on another device, reactions, editing, redaction, mentions and exactly-once delivery after explicit retries.
- The controlled-search probe starts and closes a separate loopback ingress. Its Chat endpoint returns 0, 20 or 25 earlier messages according to the fixture's Workspace grant, includes the two later messages, and returns an opaque next-page cursor when there are more authorized hits. An exactly full page followed only by hidden matches returns no cursor. It exercises the real Tuwunel HTTP search API, checks room membership before returning results, and denies raw Matrix search at the ingress, unauthenticated requests, other rooms, and cursor reuse after a room kick. The default setup checks the route boundary. Use the private-origin setup below to exercise origin isolation as well.
- Search should return 1,050 distinct messages across three private rooms. The replay commands must run in separate processes. `stage` persists the synthetic effects without advancing the cursor, then `resume` checks that replay leaves one audit record and one notification.

## Repeat controlled search with a private origin

Run this separate setup on Linux or inside WSL2. Stop any default probe server first so port 18008 is free. Prepare the scratch directory with Linux Node. With the homeserver running, use a second Linux terminal and set `scratch` and `server_dir` to the same paths.

```sh
scratch="$(node tests/verification/chat/prepare.mts --private-origin)"
server_dir="$(mktemp -d)"
cd "$server_dir"
SSL_CERT_FILE="$scratch/ca.pem" /path/to/tuwunel --config "$scratch/tuwunel.toml"
```

```sh
M1_PROBE_SOCKET="$server_dir/tuwunel.sock" node "$scratch/probe-controlled-search.mts"
```

The origin speaks HTTP through the Unix socket in the private server directory. The probe checks that the usual homeserver TCP endpoint refuses the connection and runs the same search authorization tests through its separate TCP ingress. The expected output includes `originTransport: "unix-socket"` and `originTcpRefused: true`. This setup exercises a local private origin. A deployment with a separate or existing homeserver still needs to verify its network boundary.

## Restore the cold backup

Run `node "$scratch/probe-restore.mts" --before` to add media to the policy fixture and verify the baseline. Stop Tuwunel with Ctrl-C and run the following in the same Linux server directory before restarting. The archive contains the stopped database, its media and the matching grant fixture.

```sh
cp "$scratch/restore-fixture.json" .
tar -czf trial.tar.gz data restore-fixture.json
mkdir restore
tar -xzf trial.tar.gz -C restore
cmp restore/restore-fixture.json "$scratch/restore-fixture.json"
cd restore
SSL_CERT_FILE="$scratch/ca.pem" /path/to/tuwunel --config "$scratch/tuwunel.toml"
```

Run `node "$scratch/probe-restore.mts"` in the second terminal. It verifies that the restored server returns the event and that the downloaded media matches the fixture. Stop the restored server when finished.

## Measure browser loading

Run from `lazy/` in the scratch directory, using the installed Google Chrome. Playwright starts a temporary loopback server and closes it at the end.

```sh
cd "$scratch/lazy"
node ../node_modules/vite/bin/vite.js build --manifest
node measure.mts
```

The browser should fetch a single entry script initially and a separate SDK chunk when Chat opens. The probe prints gzip byte counts. It measures the isolated fixture. The production Workspace entry-size measurement remains a separate integration check.

The scratch directory holds generated keys, session state and build output. Keep those files local.

## Summarize the current conversation with a private model

Build the desktop client with `WORKSPACE_FEATURES=chat,mail,models,copilot pnpm build`. Use the [private inference service](../../../services/llm/README.md) with the pinned models installed locally. Set `WORKSPACE_LLM_DIRECTORY` to their directory and run `pnpm exec playwright test --config=tests/verification/chat/private-summary.config.ts`. Repeat with `WORKSPACE_DATABASE=postgres` and `WORKSPACE_DATABASE_URL` pointing at a PostgreSQL instance where the fixture may create a disposable database. The default uses SQLite. The receipt records the store that served the workspace.

The check starts its own loopback model service, Matrix protocol fixture and workspace. In desktop Chrome, an invited member chooses to approve reads. Synthetic delivery details reach the model only after approval, the final visible summary includes the revised date and destination, and a marker in a different private room never reaches the model. The receipt and panel capture stay in the local Playwright output.

## Recover a limited room timeline

From the repository root, start the pinned Tuwunel in a disposable test directory using `WORKSPACE_TEST_MATRIX=tuwunel MATRIX_DATA=<temporary-directory> node tests/support/matrix.mjs`. Then run `node --experimental-strip-types tests/verification/chat/probe-provider-gap.mts` against that process. Set the same `PORT` and `MATRIX_JWT_KEY` in both terminals if overriding the fixture defaults. The production provider creates a private room, records a sync checkpoint, sends 425 messages and an edit without consuming updates, and verifies the next sync returns every event in order. Stop the fixture and remove its temporary data after the run.

The same disposable fixture also supports `node --experimental-strip-types tests/verification/chat/probe-provider-retention.mts`. This probe reads 103 edits across pages, verifies an accepted edit transaction survives a fresh login on the same device, and replays a delayed edit after retention has redacted it. All three provider instances use synthetic identities in a new workspace.

## Cold restore of the workspace and homeserver together

Use a disposable local deployment with the released Tuwunel, a fresh workspace directory and a synthetic organization. Set `PORT` and `WORKSPACE_CHAT_MATRIX_URL` to the same loopback port and address in the fixture and probe. Start the fixture with `WORKSPACE_TEST_MATRIX=tuwunel MATRIX_DATA="$original/matrix" node tests/support/matrix.mjs`. For PostgreSQL, set `CHAT_PROBE_POSTGRES_URL` to a dedicated disposable loopback database. The default uses SQLite in `$original/workspace`.

1. Run `node --experimental-strip-types tests/verification/chat/probe-workspace-restore.mts prepare "$original"`. The probe creates synthetic users, a space and a message through the HTTP capabilities, waits for the consumer and records the final checkpoint after shutting down the application. Keep its generated fixture receipt private.
2. Stop the fixture and, for a PostgreSQL physical backup, cleanly stop the dedicated PostgreSQL server. Archive the complete workspace, homeserver data and receipt together with the dedicated PostgreSQL data directory if used. Extract the archive into a new directory and start the restored services from that directory. For a physical PostgreSQL restore, use the same PostgreSQL version.
3. Run `node --experimental-strip-types tests/verification/chat/probe-workspace-restore.mts restore "$restored"`. It checks the exact saved checkpoint before the workspace starts, reads the original message and its text through the restored member session, checks that another organization member is refused, and sends a new message the original author can read.

## Start the optional container service

From the repository root, set the normal `POSTGRES_PASSWORD` and generate a deployment-specific `WORKSPACE_CHAT_MATRIX_JWT_KEY` using a cryptographically random secret. Keep both with the deployment's private configuration.

```sh
docker compose -f compose.yaml -f compose.chat.yaml --profile chat up -d
```

The profile uses the released Tuwunel v2.0.0 image, a private network shared with the workspace and a persistent `chat-data` volume. Only the workspace exposes its existing port. Keep the initial `WORKSPACE_CHAT_SERVER_NAME` (default `chat.internal`) and the JWT key with the other deployment configuration when restoring its data. Back up the workspace, PostgreSQL and Chat volumes at the same stopped point. A deployment using its existing homeserver can instead set its private URL and shared JWT configuration in Admin.
