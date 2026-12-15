# Forms: technical design

How `modules/forms` is built (BP56, Part C of the 2026-12-06 supplementary requirements).

## Shape

- `modules/forms/contracts`: pure TypeScript types, JSON schemas, all 19 question validators with ReDoS-safe pattern checks, conditional section branching path simulator, quiz auto-grader, prefilled link allowlist parser/builder, starter template gallery, and the 9 declared event definitions.
- `modules/forms/server`: Fastify routes (including unauthenticated public form routes with trusted-proxy rate limiting and local challenge verification), 23 capabilities, repository interface + memory implementation + dual-DB contract suite, AI model uses (`forms.draft`, `forms.suggest`, `forms.summarize`), notifications, authorization resolver, and `forms.policy.manage` administrative privilege.
- `modules/forms/client`: GM3 Forms workspace app (`#/forms`, Drive kind `form`), unauthenticated public form runner (`#/public-forms/:token`), template gallery, form builder, branching respondent runner, responses summary/individual viewer, quiz grading panel, and publish dialog.

## 1:1 Smart Table Binding & Security Model

1. **Form editors** are authorized strictly by `edit` permission on the bound smart table (`baseFileId`).
2. **Response readers** are authorized strictly by `read` permission on `baseFileId` (honoring Drive sharing, BP30 sensitivity labels, and department rules).
3. **Respondents** are authorized strictly by the form's publishing settings (`status === "published"` and audience membership: users, groups, `organization.role`, departments with `includeDescendants`, organization, or public when allowed). Respondents never gain read permission on `baseFileId`; submission writes a single validated record via `OFFICE_FORMS_PORT.writeRecordScoped`.
4. **Respondent of one response** can view their own non-anonymous response, edit it when `allowEditAfterSubmit` is enabled and the record is not locked, and see their quiz grade once released.
5. The publish dialog, publish capability and prefilled links use the workspace respondent route for sign-in-required forms. The token route is only for public forms that accept signed-out responses. **Mandatory sign-in** is enforced whenever `limitOneResponse`, `allowEditAfterSubmit`, `collectIdentity: "verified"`, `anonymousInternal`, or any `file_upload`, `person` or `department` question is present.
6. **Anonymous internal forms** require sign-in, store `respondent_user_id = NULL`, and enforce one-response-per-person via a per-form sealed HMAC-SHA256 key (`forms_dedup_keys`).
7. **Record-level edit locking** invokes Univer Bases record permissions (`record.getPermission().setReadOnly()`) and persists lock state on graded quizzes and closed forms (restricting editing only, never reading).
