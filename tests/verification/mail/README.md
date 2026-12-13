# Private desktop Mail verification

## Selected conversation with a private model

The desktop test opens a native `open-workspace-mail` shared mailbox with read-only membership. A signed-in recipient approves the selected conversation read. Private Qwen must include the original cargo and the rescheduled pickup, while a separate email stays outside every model request. It also sends a warehouse manifest too long for one input. The long case requires the rendered answer to identify the cargo from the first message and the new pickup day and location from the second. The observer checks both source passes and the final reduction. The long answer presents chronological excerpts, including the opening and closing passage of every part. Each ends at a complete grapheme when the 256-unit excerpt limit applies. Lowering the organization’s turn limit must refuse the whole request before either part is disclosed. Withdrawing membership during the first pass must suppress the second pass and the answer. The fixture checks that the original and shared mailboxes have no additional sends or drafts.

Use a production web build in `dist/`, the built `open-workspace-mail` service (`services/mail`), and the installed optional [private model service](../../../services/llm/README.md) with its Qwen2.5 0.5B Instruct model. Set `WORKSPACE_LLM_DIRECTORY` to the appropriate local value. The fixture creates a disposable workspace, mailbox, model credential and loopback services. The full short- and long-thread case took 47.8 seconds on SQLite at `18b6bd83` and 52.4 seconds on PostgreSQL with the shared Chat/Mail runtime at `60553c86`. Both used the privately installed 0.5B model, production desktop Chrome and one browser worker without retries. The two-part answer contained the original cobalt blankets and the later Thursday pickup at Juniper Wharf on both engines. It creates a separate database when `WORKSPACE_DATABASE=postgres` and `WORKSPACE_TEST_DATABASE_URL` identifies the test PostgreSQL service.

Run each database separately from the repository root:

```sh
WORKSPACE_DATABASE=sqlite pnpm exec playwright test --config=tests/verification/mail/playwright.config.ts --output=test-results/mail-summary-sqlite
WORKSPACE_DATABASE=postgres pnpm exec playwright test --config=tests/verification/mail/playwright.config.ts --output=test-results/mail-summary-postgres
```

Each run saves the rendered panel and the two synthetic summary receipts in the chosen output directory. The observer checks known fixture phrases, completion status and token counts. It does not record source messages or model requests.

## Large inbox timing

[MAIL-090](../../../docs/requirements-mail.md) gives opening an inbox and switching to another inbox one second each. The [desktop test](large-inbox.pw.ts) fills two disposable `open-workspace-mail` inboxes, verifies that each holds 10,000 messages, and opens the production Mail app in a signed-in desktop Chrome session. Each new browser context opens the first inbox, chooses the second in the mailbox menu and returns to the first. The timer starts at navigation or at the actual selection click. It ends after all 50 first-page rows show the selected mailbox's synthetic subjects, the first row is in view and two animation frames have elapsed.

Run from the repository root after `pnpm build`. The PostgreSQL run uses `WORKSPACE_TEST_DATABASE_URL` for a local service that can create a disposable database. The native test mailboxes use SQLite in both runs. Before timing, the fixture checks that each import returned a new UID without reporting a duplicate and that each inbox contains exactly 10,000 messages. Each run uses a single browser worker, prints its three samples, and attaches the timings as JSON. This configuration is separate from routine CI.

```sh
cargo build --manifest-path services/mail/Cargo.toml --release --locked --bin open-workspace-mail
WORKSPACE_TEST_NATIVE_MAIL=1 WORKSPACE_DATABASE=sqlite pnpm exec playwright test --config=tests/verification/mail/large-inbox.config.ts
WORKSPACE_TEST_NATIVE_MAIL=1 WORKSPACE_DATABASE=postgres pnpm exec playwright test --config=tests/verification/mail/large-inbox.config.ts
```

Baseline measurements on an Apple M3 Pro with 36 GB of memory running macOS 26.5.1, Chrome 158.0.8127.89 and local loopback mail. The workspace used SQLite or PostgreSQL 16.13. Each row shows the three independent samples in milliseconds, rounded to one decimal for display. The test applies its threshold to the full browser measurement. Mailboxes contained synthetic plain-text messages.

| Workspace database | Fresh navigation | Switch to Bob | Switch back to Alice |
| --- | --- | --- | --- |
| SQLite | 594.5, 455.7, 428.6 | 94.7, 65.9, 66.6 | 82.0, 73.5, 81.0 |
| PostgreSQL | 468.7, 354.2, 480.2 | 80.9, 99.3, 78.9 | 78.8, 78.9, 82.9 |

## Retained mailbox on a private mail server

Run `pnpm build` and `pnpm exec playwright test --config=tests/verification/mail/retained.config.ts`. Repeat with `WORKSPACE_DATABASE=postgres` and a private test database connection as described in [the database testing guide](../../../platform/database/README.md). The test provisions its own users and `open-workspace-mail` server and runs one desktop worker. It checks the native mailbox ID, folder rights, original message and attachment bytes, audit entry, and read-only controls. The result attaches screenshots of the administrator's form and successor's mailbox menu. This qualification runs on demand.
