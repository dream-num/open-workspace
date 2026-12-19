# Forms

Surveys, questionnaires, data collection forms, and quizzes bound 1:1 to Univer Bases smart tables (`BP56`).

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | BP56 |
| Requirements | Part C (C.1–C.5), Part F (Forms acceptance scenarios) |
| Depends on | `platform/core`, `platform/intl`, `platform/server-core`, `platform/client-core` |
| Today | `contracts/`, `server/`, `client/`, and migrations `630`–`634` in `platform/database`. |

## Owns

- Form definitions, sections, conditional branching rules, themes, quiz answer keys, publishing audiences, and post-submit settings (`forms_definitions`).
- Formatted titles and descriptions, typography by text role, question and option images, ordered media cards and Drive attachments in the [builder and respondent view](../../docs/ui/forms.md).
- Response index, anonymous internal keyed HMAC-SHA256 deduplication (`forms_dedup_keys`, `forms_responses`), manual quiz grades, and respondent own-response access.
- Public unauthenticated link tokens, trusted-proxy rate limits, and single-use local challenges (`forms_public_rate_limits`, `forms_public_challenges`).
- Form file-upload tracking (`forms_response_uploads`) and linked spreadsheet synchronization state (`forms_sheet_sync_state`).
- Form thumbnails drawn with native Canvas and served through the shared revision-keyed cover store to Forms and Drive.
- Twenty illustrated starters across six categories, available through the gallery and `forms.templates.list`. Each starter includes questions, a palette and a header that can be changed independently. A live preview shows the banner and thumbnail together. Authors can position a custom image and adjust it again later.
- AI drafting/suggestion/summarization uses (`forms.draft`, `forms.suggest`, `forms.summarize`), 23 capabilities, 9 declared events, and the GM3 Forms client UI.
- Authors can choose existing fields from Forms, from the open smart table or while editing a form. `forms.form.fields` lists the editable source's tables and field definitions without returning records.

## Offers to others

- Capabilities (`forms.form.*`, `forms.response.*`, `forms.quiz.*`, `forms.templates.list`, `forms.ai.*`, `forms.policy.get`) over HTTP, MCP, CLI, and Flows.
- Declared events (`forms.form.*`, `forms.response.*`, `forms.quiz.graded`) published via the outbox in each write transaction.
- Scoped smart-table record writes that trigger BP52 smart-table flow starters without granting respondents read access to the bound table.
