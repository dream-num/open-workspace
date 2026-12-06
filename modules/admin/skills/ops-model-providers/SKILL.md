---
name: ops-model-providers
description: Diagnosing and remediating AI model provider outages, elevated latency, error spikes, and monthly budget exhaustion. Required privilege is models.connections.manage. Read when a model provider fails or spend nears organization budgets.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Operations runbook: Model providers and budgets

Open Workspace {{version}}. Use this operations runbook when model provider availability drops, error rates spike, or monthly AI spend approaches budget caps. **Required privilege:** `models.connections.manage` (and `models.budget.manage` for budget limits).

## Rules

1. **Never ask for a secret, and never repeat one.** Never ask an administrator to paste OpenAI, Anthropic, Google, or private LLM API keys in chat; direct them to Admin › Apps › AI models › Connections.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Updating model connections, switching fallback bindings, or changing budgets must always be proposed via `ask_for_plan` with an effect preview and run only after human confirmation.
3. **Say what you could not verify.** Note any external AI vendor status page outage or upstream billing hold that cannot be confirmed from the workspace.
4. **Run read-only diagnostics without asking.** Inspect provider connections, usage, and patrol predictions before proposing changes.

## Check first

- `capability:admin.incident.list` and `capability:admin.incident.get`: inspect open model provider incidents.
- `capability:admin.incident.diagnose`: run read-only `ops-model-providers` checks without asking.
- `capability:models.connection.list`: inspect configured model connections and health status.
- `capability:models.usage.list`: inspect recent usage and spend across model uses.
- `capability:admin.patrol.list`: inspect budget exhaustion predictions.

**Likely root causes:** upstream provider API outage or rate limit; revoked or expired provider API key; monthly organization budget ceiling reached; misconfigured private LLM endpoint.

## Steps

1. Run read-only checks (`capability:admin.incident.diagnose`, `capability:models.connection.list`, `capability:models.usage.list`).
2. Acknowledge the incident with `capability:admin.incident.acknowledge`.
3. Propose a remediation plan via `ask_for_plan` showing the effect preview (testing the connection with `capability:models.connection.test` and routing affected roles to their fallback model).
4. After human confirmation, execute `capability:admin.incident.remediate` (`confirmed: true`, `stepId: "models.switch-fallback"`).
5. Once provider health is confirmed, resolve the incident with `capability:admin.incident.resolve`.

## Outside the workspace

External AI vendor status pages, upstream billing accounts, API key issuance, and self-hosted GPU server hardware (`services/llm`) are managed outside Open Workspace.

## Verify

- Run `capability:models.connection.test` on the active connection and verify it responds cleanly.
- Call `capability:admin.patrol.run` and verify `patrol.models_budget` reports `ok`.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| All configured providers fail | Workspace automatically degrades to rules-only mode. Fallback: notify users once and rotate keys or inspect private LLM server health in Admin › Apps › AI models. |
| Emergency Stop active (`conflict`) | Remediation is blocked until Emergency Stop is lifted (`capability:admin.emergencystop.get`). |

## Undo

- Restore the original primary model binding in Admin › Apps › AI models › Roles once the primary provider recovers.
