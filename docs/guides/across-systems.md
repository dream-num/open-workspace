# Working across systems

People and agents routinely work across business systems — ERP, CRM, ticketing, HR, and external automation platforms — while preparing, taking, and carrying out decisions inside Open Workspace.

> **What runs today vs. planned (`BP77`–`BP80`):** OAuth 2.1 app grants, MCP, outside HTTP/MCP/A2A connections (`X6`, `X8`, `BP66`), Standard Webhooks CloudEvents subscriptions (`X1`), and incoming-webhook flow starters (`BP52`) already run today; see [Working with external automation tools](external-automation.md) for authentication, webhook signature verification, and n8n, Microsoft Power Automate, and Zapier setup recipes. Cross-system `traceparent` propagation (`Y.1`), stage/failure classification (`Y.2`), graded outcomes (`Y.3`), record status references (`Y.4`), declared drivers (`Y.5`), per-connection circuit breakers and stewards (`Y.6`), outside-agent telemetry (`Y.7`), and `OCEL 2.0`/`XES`/`BPMN` exchange (`Y.8`) are specified in [requirements-business-plus.md](../requirements-business-plus.md) (`XSY-BP-001`–`XSY-BP-010`) and implemented in `BP77`–`BP80`.

This guide extends [external-automation.md](external-automation.md) without repeating its setup steps. It defines the boundaries, three driver patterns, declared handover contracts, trace correlation, graded outcomes, and connection-health boundaries that govern work spanning Open Workspace and outside systems (Plan Part Y).

## Core boundary

Open Workspace stops where it can directly observe and is authorized ([decision 0083](../decisions/0083-positioning-system-of-record-for-decisions.md)):

- **No state copies (`Y.4`):** Open Workspace never becomes a second ERP or CRM. An `ExternalRecordReference` stores only the connection, record ID, link, `lastSeenStatus`, and `lastSeenAt` (`"status as of <time>, from <system>"`), re-reading live when current state is needed while `BP68` bitemporal knowledge records what was seen when.
- **No guessing outside agent internals (`Y.7`):** Outside agents are evaluated on what Open Workspace observes — grants, calls, states, outcomes, and feedback — plus optional usage reported via OpenTelemetry GenAI semantic conventions (in A2A task metadata, MCP `_meta`, or headers). When absent, dashboards state `"no internal telemetry"`.
- **No repairing outside systems (`Y.6`):** Open Workspace detects, isolates, and notifies when an outside path degrades; it never attempts to repair an external system or request administrative rights inside it.

---

## Three driver patterns (`Y.5`)

Every flow, sub-flow, and decision action declares its **driver**: either `workspace` (Open Workspace) or a named outside system. Mixing drivers silently causes duplicate retries, conflicting timeouts, and phantom failures.

### Pattern 1: Open Workspace drives

Use this pattern when an organizational decision or workspace event owns the end-to-end process (for example, a customer discount decision in Open Workspace that writes the approved rate to a CRM and awaits confirmation).

- **Responsibility:** Open Workspace owns waiting, retrying, timing out, compensating, and closing the run.
- **Mechanism:** Flows (`modules/automation`) call registered outside connections (`automation.connection.call`, `automation.connection.wait`) carrying `Idempotency-Key` (`X6`), W3C `traceparent`, and `X-Open-Workspace-Correlation` (`Y.1`).
- **Handover:**
  - *Start:* Workspace capability, decision event (`decisions.decision.decided`), or schedule.
  - *Outbound call:* Sends correlation headers and optional single-use callback URL (`POST /workspace-api/automation/callbacks/<token>`).
  - *Completion:* Outside system returns a receipt or posts a signed CloudEvents/Standard Webhooks callback confirming the business outcome (`Y.3`).

### Pattern 2: An outside system drives

Use this pattern when an ERP, CRM, or ITSM owns the business transaction and delegates one bounded stage — such as a cross-functional decision, review meeting, or contract document — to Open Workspace (for example, an ERP purchase workflow asking Open Workspace to hold a supplier decision and return the chosen supplier).

- **Responsibility:** The outside system owns the overall workflow, retries, and business-level timeout. Open Workspace executes only its declared part, reports completion back once, and **never retries or times out the outside system's process**.
- **Mechanism:** The outside system initiates work via an incoming-webhook flow starter (`BP52` Step C, accepting native structured or binary CloudEvents 1.0 in `BP80`), HTTP capability, or MCP call carrying its own `traceparent` / correlation header.
- **Handover:**
  - *Start:* Inbound event or capability call declaring `driver: "<outside-system>"`, inbound trace context, and callback or subscribed completion event.
  - *Workspace work:* Open Workspace runs its decision, approval, meeting, or document step under workspace rights and records a correlated trace segment.
  - *Completion:* Open Workspace emits the declared completion event (signed CloudEvents via `workspace.subscription.create`) or delivers the declared callback payload (decision ID, chosen option, rationale summary, document reference, and correlation ID) and ends its part cleanly.

### Pattern 3: An outside automation platform drives (n8n, Power Automate, Zapier, Make)

Use this pattern when an organization already runs a dedicated iPaaS or external workflow orchestrator bridging multiple SaaS tools alongside Open Workspace.

- **Responsibility:** The external automation platform owns orchestration across the connected tools; Open Workspace participates through standard capabilities and subscriptions exactly as documented in [external-automation.md](external-automation.md) (no custom vendor nodes or embedded third-party runtimes).
- **Handover:**
  - *Auth & event wiring:* Follow [external-automation.md](external-automation.md#1-granting-access-to-an-external-automation-tool) for OAuth 2.1 / MCP and [Standard Webhooks CloudEvents](external-automation.md#2-subscribing-to-open-workspace-events-webhooks).
  - *Correlation:* Pass `traceparent` (or `X-Open-Workspace-Correlation`) from the external orchestrator into every Open Workspace HTTP/MCP/incoming-webhook call, and read the matching CloudEvents `traceparent` extension on outbound deliveries so both sides link to one timeline.
  - *Attribution:* External platform calls automatically carry `actedBy: "agent"` (`delegated_app`) in audit logs and outbound attribution headers (`BP66`).

### Declared handover contract

Every cross-system boundary declares three explicit fields:

| Handover field | What it specifies |
| --- | --- |
| **Starting event or call** | The exact capability ID, incoming webhook/CloudEvents type, or outbound connection operation that begins the delegated part. |
| **Ending callback or event** | The callback token/endpoint or CloudEvents type that terminates the workspace's responsibility. |
| **Returned payload** | The schema of the receipt, status, record reference, or decision result handed back across the boundary. |

---

## One trace across systems (`Y.1`, `Y.2`)

Open Workspace propagates one distributed trace across every hop:

- **Outbound headers:** Every outbound HTTP connection call, MCP connector request, A2A agent dispatch, and outside webhook subscription carries:
  - `traceparent`: W3C Trace Context header derived deterministically from the workspace's `correlationId` ([decision 0021](../decisions/0021-tasks-events-and-audit.md));
  - `X-Open-Workspace-Correlation`: the workspace's correlation ID for systems that do not parse W3C Trace Context;
  - CloudEvents `traceparent` distributed-tracing extension on event deliveries.
- **Inbound capture:** Incoming webhooks (including structured/binary CloudEvents 1.0), callbacks, HTTP API requests, and MCP calls preserve any incoming `traceparent` or `X-Open-Workspace-Correlation` and link the workspace work to that external trace.
- **Stage and failure separation (`Y.2`):** The unified trace timeline (opened from a flow run, incident, process instance, or decision under caller rights) breaks duration into six time classes — **model processing**, **outside call**, **waiting for a person**, **waiting for an approval**, **waiting for an outside system**, and **queued** — and classifies failures into **model output invalid**, **outside error**, **refused by policy**, **declined by a person**, **expired waiting**, and **unknown**. Only AI-attributable failures count against LLMOps quality; outside errors route to AIOps; waiting for people feeds attention and decision lead-time measures.

---

## Graded outcomes (`Y.3`, `Y.9`)

A `202 Accepted` HTTP response does not mean a business transaction succeeded. Each connection operation declares which outcome level it can confirm and how:

| Level | Meaning | Counts in success/failure rates & learning? |
| --- | --- | --- |
| `sent` | Request left Open Workspace; no remote acceptance confirmed yet. | No (in flight) |
| `accepted` | Remote endpoint acknowledged the request (e.g. HTTP 202), without a storage receipt. | No until confirmed |
| `stored` | Confirmed persisted by read-back or explicit system receipt. | Yes (technical completion) |
| `completed in business terms` | Confirmed by a callback or event from the system of record (e.g. customer accepted quote, invoice paid). | Yes — **highest label weight (`Y.9`)**, above human confirmation, reaching linked decisions and AI outputs via correlation even weeks later |
| `unknown` | Unconfirmed or timed out without receipt from the remote system. | **Never** — displayed separately; excluded from success/failure rates, learning samples, and evaluation sets |

---

## Stewards, health, and circuit breakers (`Y.6`)

Outside paths fail independently of Open Workspace. Each connection tracks rolling error rate, latency, consecutive failures, credential issues (refused sign-ins, OAuth refresh errors, aging keys), overdue callbacks, and sync lag:

- **Circuit breaker per connection:** Crossing the configured consecutive-failure threshold (published industry default, configurable by administrators) opens the breaker. New calls stop immediately and affected runs **wait in the queue** rather than failing; the breaker periodically probes and closes automatically once the remote system recovers, resuming queued runs cleanly.
- **One correlated incident (`ops-outside-connections`):** Related signals on a connection group into one AIOps incident (`BP63`). The `ops-outside-connections` runbook diagnoses, isolates (opening the breaker or pausing affected flows), and notifies — never attempting to alter or repair the outside system.
- **Steward and outside contact:** Every connection names an internal **steward** (a person or group) and an optional **outside contact** (name and address). Incidents route to the steward and holders of `automation.connections.manage`; the outside contact is shown to them for manual escalation and is **never contacted automatically**.

For process-log and workflow interchange standards (`CloudEvents 1.0`, `OCEL 2.0`, `XES`, `BPMN 2.0`, `W3C Trace Context`, `OpenTelemetry GenAI`), see [docs/standards.md](../standards.md).
