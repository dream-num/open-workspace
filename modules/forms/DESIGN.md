# Forms: technical design

How `modules/forms` is built (BP56, Part C of the 2026-12-06 supplementary requirements).

## Shape

For response summaries, each question keeps its own scrubbed answers. The service assigns page-local ids to distinct answers and counts identical responses. A standalone numeric case reference following a complete sentence stays with its original quote and does not split identical feedback into separate topics. The model assigns ids to themes. The service computes counts and retrieves examples from the source, counts each id once, and retries missing ids in isolation once. An incomplete second answer fails the summary. Later pages receive a bounded list of existing labels. Paged and weighted summaries use the merged labels as the overview.

- `modules/forms/contracts`: pure TypeScript types, JSON schemas, all 19 question validators with ReDoS-safe pattern checks, conditional section branching path simulator, quiz auto-grader, prefilled link allowlist parser/builder, starter template gallery, and the 9 declared event definitions.
- `modules/forms/server`: Fastify routes (including unauthenticated public form routes with trusted-proxy rate limiting and local challenge verification), 23 capabilities, repository interface + memory implementation + dual-DB contract suite, AI model uses (`forms.draft`, `forms.suggest`, `forms.summarize`), notifications, authorization resolver, and `forms.policy.manage` administrative privilege.
- `modules/forms/client`: GM3 Forms workspace app (`#/forms`, Drive kind `form`), unauthenticated public form runner (`#/public-forms/:token`), template gallery, form builder, branching respondent runner, responses summary/individual viewer, quiz grading panel, and publish dialog.

## Starter artwork (FRM-BP-003)

The server copies the localized starter into a new form. The theme stores an optional `headerArtwork` key taken from the starter IDs in `forms.templates.list`. The client and cover service resolve the key against the same packaged WebP files. A custom `headerImageData` holds a static raster copy in the existing theme JSON on both databases. Device, Drive and URL imports use the same browser conversion and size limits as question images. The optional `headerPosition` stores `x` and `y` as integer percentages of the image overflow, matching CSS object-position. The default is 50 on each axis. A null position resets the crop. The native renderer applies those percentages to its own crop. Applying a new header clears the other sources and resets the position. To remove it through a partial theme update, set `headerArtwork`, `headerImageData` and `headerPosition` to `null` and `headerImageUrl` to an empty string.

Existing `headerImageUrl` values take precedence in the editor, response and confirmation. The renderer never receives or fetches these addresses. An author can preview and apply a legacy URL as a static copy if the image host permits browser access. The gallery and saved thumbnails share the [cover projection and drawing](contracts/cover.ts). The projection includes the first two ordered questions in the first section, up to two visible choices per question and no answer keys or responses.

## 1:1 Smart Table Binding & Security Model

1. **Form editors** are authorized strictly by `edit` permission on the bound smart table (`baseFileId`).
2. **Response readers** are authorized strictly by `read` permission on `baseFileId` (honoring Drive sharing, BP30 sensitivity labels, and department rules).
3. **Respondents** are authorized strictly by the form's publishing settings (`status === "published"` and audience membership: users, groups, `organization.role`, departments with `includeDescendants`, organization, or public when allowed). Respondents never gain read permission on `baseFileId`; submission writes a single validated record via `OFFICE_FORMS_PORT.writeRecordScoped`.
4. **Respondent of one response** can view their own non-anonymous response, edit it when `allowEditAfterSubmit` is enabled and the record is not locked, and see their quiz grade once released.
5. **Mandatory sign-in** is enforced whenever `limitOneResponse`, `allowEditAfterSubmit`, `collectIdentity: "verified"`, `anonymousInternal`, or any `file_upload` question is present.
6. **Anonymous internal forms** require sign-in, store `respondent_user_id = NULL`, and enforce one-response-per-person via a per-form sealed HMAC-SHA256 key (`forms_dedup_keys`).
7. **Record-level edit locking** invokes Univer Bases record permissions (`record.getPermission().setReadOnly()`) and persists lock state on graded quizzes and closed forms (restricting editing only, never reading).

## Existing fields (FRM-BP-001, FRM-BP-004, FRM-BP-008)

An editor reads `forms.form.fields` with `baseFileId` and optionally `tableId`. The response contains table names and IDs, the selected table's columns and their choice labels. Creation and updates use the existing capabilities and events. A question with `linkedField: true` names its original column by `baseFieldId`. The flag lives in the existing question JSON on both databases and is omitted from respondent views. A new file without a saved snapshot gets a stable primary field ID during selection. Only a successful binding saves its initial snapshot.

The server sets `publishing.mappedFieldsOnly` in the existing publishing JSON the first time an author selects a field. Removing the last linked question keeps this setting. A manual question gets its own column even if its title matches an existing column, and submission leaves an unmapped primary column empty. Consecutive saves recover a column assigned during an earlier save by the question ID. Forms that never selected fields keep their original synchronization behavior.

An author can edit the prompt independently. Text accepts a short answer or paragraph, single select accepts multiple choice or a dropdown, and multi-select accepts checkboxes. Number, currency, rating, date, phone and email keep their types. Options are copied when selected. The Office port checks the exact table, field, type and choice labels on save and response writes. An incompatible change requires the author to select the field again. Removing a question leaves its column and records intact. Duplicating or importing a question clears the source binding.

## Authoring and display (FRM-BP-001 to FRM-BP-003)

Forms extends the shared question model in its own contracts. Plain titles and descriptions remain the source for field names, exports, accessible labels and validation. Optional formatting stores one array of runs per line, with exclusive UTF-16 end offsets and an optional list type on description lines. The theme JSON holds form-level header formatting and attachments, plus font and size by text role. Section, layout and question JSON hold their own presentation. Older documents need no migration.

The client renders a fixed vocabulary of marks. Links accept HTTP(S) only. Uploaded or selected images are rasterized in the browser for display without granting Drive access to respondents. The longest edge is at most 1440 pixels and each encoded copy is bounded to 512 KiB to limit repeated autosave payloads. Drive attachments are file IDs and display names. Following a link uses Drive access checks and publishing does not change sharing. None of these presentation fields adds answer columns.
