# Selected Mail conversation with a private model

The desktop test opens a real Stalwart shared mailbox with read-only membership. A signed-in recipient approves the selected conversation read. Private Qwen must include the original cargo and the rescheduled pickup, while a separate email stays outside every model request. It also sends a warehouse manifest too long for one input. The long case requires the rendered answer to identify the cargo from the first message and the new pickup day and location from the second. The observer checks both source passes and the final reduction. The long answer presents chronological excerpts, including the opening and closing passage of every part. Each ends at a complete grapheme when the 256-unit excerpt limit applies. Lowering the organization’s turn limit must refuse the whole request before either part is disclosed. Withdrawing membership during the first pass must suppress the second pass and the answer. The fixture checks that the original and shared mailboxes have no additional sends or drafts.

Use a production web build in `dist/`, the supported native Stalwart archive for the host, and the installed optional [private model service](../../../services/llm/README.md) with its Qwen2.5 0.5B Instruct model. Set `WORKSPACE_TEST_STALWART=1`, `WORKSPACE_TEST_STALWART_ARCHIVE` and `WORKSPACE_LLM_DIRECTORY` to the appropriate local values. The fixture creates a disposable workspace, mailbox, model credential and loopback services. The full short- and long-thread case took 47.8 seconds on SQLite at `18b6bd83` and 52.4 seconds on PostgreSQL with the shared Chat/Mail runtime at `60553c86`. Both used the privately installed 0.5B model, production desktop Chrome and one browser worker without retries. The two-part answer contained the original cobalt blankets and the later Thursday pickup at Juniper Wharf on both engines. It creates a separate database when `WORKSPACE_DATABASE=postgres` and `WORKSPACE_TEST_DATABASE_URL` identifies the test PostgreSQL service.

Run each database separately from the repository root:

```sh
WORKSPACE_DATABASE=sqlite pnpm exec playwright test --config=tests/verification/mail/playwright.config.ts --output=test-results/mail-summary-sqlite
WORKSPACE_DATABASE=postgres pnpm exec playwright test --config=tests/verification/mail/playwright.config.ts --output=test-results/mail-summary-postgres
```

Each run saves the rendered panel and the two synthetic summary receipts in the chosen output directory. The observer checks known fixture phrases, completion status and token counts. It does not record source messages or model requests.

## Retained mailbox on a private mail server

Set `WORKSPACE_TEST_STALWART=1` and optionally `WORKSPACE_TEST_STALWART_ARCHIVE` to a locally cached official archive. Run `pnpm build` and `pnpm exec playwright test --config=tests/verification/mail/retained.config.ts`. Repeat with `WORKSPACE_DATABASE=postgres` and a private test database connection as described in [the database testing guide](../../../platform/database/README.md). The test provisions its own users and server and runs one desktop worker. It checks the native account ID, folder rights, original message and attachment bytes, audit entry, and read-only controls. The result attaches screenshots of the administrator's form and successor's mailbox menu. This qualification runs on demand.
