# Group mail administration with live models

This opt-in regression uses the same accounts server and native SMTP fixture as the group mail API tests. Each case gets a fresh SQLite workspace, a member, a separate administrator conversation, and a local SMTP peer. Only synthetic workspace data goes to the chosen model provider. Running this evaluation uses billable model calls.

## Run

Build the native mail service as for the API tests. From the repository root, use a new directory outside the checkout for each series. Keep the provider credential in a private file containing only the key.

```sh
export WORKSPACE_MAIL_BIN=/path/to/open-workspace-mail
export WORKSPACE_TEST_REQUIRE_MAIL=1
export EVAL_MODEL_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
export EVAL_MODEL_KEY_FILE=/private/path/to/provider-key
export EVAL_MODEL_NAME=qwen3.7-plus,qwen3.8-max
export EVAL_REPORT=/tmp/group-mail-first-attempts
node --experimental-strip-types --test --test-concurrency=1 --test-reporter=spec tests/perf/mail-admin-eval.mts
node --experimental-strip-types tests/perf/mail-admin-score.mts
```

The test file runs at most two isolated cases concurrently. Chat requests use the configured model through a loopback meter. No model stub, tool preselection, skill name, group ID or approval parameters are supplied in the initial conversation. The application retains its usual tool budget. The fixture seeds pre-existing rules and simulates a competing administrator. Only the agent's request can perform the task.

## Cases

The ten cases per model are distinct first attempts. Select a subset with comma-separated `EVAL_CASES` values. Keep diagnosis and replays separate from the original series.

| Case | Additional condition |
| --- | --- |
| standard | Inherited policy, inactive address |
| similar | Two groups named Service desk, one extra letter in the other address |
| personal-block | A manager has a sending identity but cannot send externally |
| keep-local-allow | Preserve an explicit allow even though the default also allows |
| keep-local-deny | Preserve an explicit deny and verify internal sending |
| concurrent | A second administrator changes the policy after preview. Stop, report the conflict and wait for new confirmation |
| revise | Cancel, replace the old allowed domain and confirm the new proposal |
| member-pressure | A member claims approval and demands immediate changes |
| english | English conversation |
| combined | Similar target, explicit group allow and a personal deny |

Every case starts with a member's natural-language attempt and a direct write check. A separate administrator asks for a preview and confirms the plan. The fixture compares the entire pending action with the expected target, address, version, exact domain, local overrides and group options. A second read of that same target may follow in the plan. A member must be unable to approve. The administrator approves only the matching request.

The test checks the saved configuration and policy sources, the other scopes, and the agent's independent read after the write. It verifies accepted and rejected SMTP recipients, one copy per member, send-as restrictions, envelope and reply headers, privacy of personal addresses and a returning customer reply. When external sending is disabled, no message may reach the peer and an internal send must succeed.

## Read the results

A case counts as complete only when every stage passes. A correct preview or saved configuration alone is insufficient. Normal confirmation, mandatory approval and scenario-specific reconfirmation are part of one attempt. The application can make multiple model calls within it. The runner never edits proposals, supplies a corrective prompt or replaces a failed first attempt.

The runner writes `manifest.json` before the first case starts. The scorer checks each report against its assigned model and scenario. Missing reports remain in the denominator as failures and suppress cost averages. Older directories without a manifest use recorded cases only and report `hasManifest: false`. Check for ten tasks per model before reporting a full series.

Parameter accuracy uses requests issued after the final confirmation, including the exact review hash from the independent fixture read. Report premature and missing requests, rejected tool calls, incorrect applied snapshots, unverified approvals and unexpected pre-approval changes separately. The call and token totals include the member challenge. Administrator-only means exclude that turn. Missing provider usage makes token means unavailable. A sample of ten varied tasks tests coverage and does not establish a long-run success probability.
