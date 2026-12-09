# Standards

Open Workspace keeps **one internal data model** and meets outside standards at its edges ([decision 0084](decisions/0084-phase-1-boundary.md), [decision 0089](decisions/0089-decision-evidence-anchors-provenance-stances.md), Plan Part Y.8 and Z.17 `E.10`–`E.13`).

Standards fall into two categories:

- **Aligned:** internal workspace concepts and pure mapping functions match the standard's semantics without storing RDF triples or replacing editor-native structures.
- **Exchanged:** wire protocols, import formats, and export formats read and written directly at the workspace's boundaries.

## Rules for standards

1. **One primary standard per job.** Secondary formats (for example XES derived from OCEL 2.0) are derived from the primary standard and are never kept as a second internal model.
2. **Every new standard requires a decision record** that names who will consume it ([decision 0084](decisions/0084-phase-1-boundary.md)).
3. **Plain interface wording.** People in the workspace see plain task names — `"Export for process analysis tools"` and `"Export a training dataset"` — with specific format identifiers tucked into advanced options.

Writers and readers for process standards are written in TypeScript directly from published specifications (per [decision 0001](decisions/0001-stack.md) and [decision 0019](decisions/0019-licenses.md); `pm4py` is not used because it is Python/GPL). No outside ERP or CRM is assumed to export OCEL or XES natively: process logs come from process-mining tools, extractors, or Open Workspace's own conversion of events received through connections.

---

## Aligned standards

Semantic models whose field names, structures, or pure mapping functions Open Workspace aligns with internally.

| Job | Standard | Pinned version | Category / Direction | Owning module | Notes |
| --- | --- | --- | --- | --- | --- |
| Evidence and citation provenance | W3C PROV-O | W3C Recommendation 2013-04-30 | Aligned (internal semantics; JSON-LD exchange only when a consumer is named) | `platform/core`, `modules/decisions` | Relational/JSON storage (no RDF store). Exact field mapping below. |
| Passage and evidence locations | W3C Web Annotation Data Model | W3C Recommendation 2017-02-23 | Aligned (pure mapping functions in `platform/core`; JSON-LD exchange only when a consumer is named) | `platform/core`, `modules/knowledge`, `modules/decisions` | `PassageAnchor` stays the single internal format; borrows RFC 8118, W3C Media Fragments 1.0, and RFC 7111 syntax (mapping below). |
| Decision and stance action semantics | schema.org | Current vocabulary (`AgreeAction`, `DisagreeAction`, `ChooseAction`) | Aligned (ontology & future JSON-LD exchange) | `platform/core`, `modules/knowledge`, `modules/decisions` | Core ontology aligns with `schema.org` ([decision 0031](decisions/0031-knowledge.md)); stances and decisions map to action types. |
| Deliberation structure (issue, options, positions, arguments) | IBIS (Issue-Based Information System) | Kunz & Rittel 1970 | Aligned (conceptual model) | `modules/decisions` | A decision's question, option versions, positions/stances, and arguments follow IBIS. |
| Policy decision rules | OMG DMN (Decision Model and Notation) | DMN 1.5 (reference only) | Aligned (reference only) | `modules/decisions` | Reference for policy condition/rule framing; policies remain labelled versioned Drive documents ([decision 0087](decisions/0087-policies-in-force.md)). |

### W3C PROV-O field mapping (`Z.17 E.11`)

Evidence items and migrated provenance shapes carry PROV-O semantics as ordinary TypeScript/SQL fields (never stored as RDF triples):

| Workspace field | PROV-O term | Meaning in Open Workspace |
| --- | --- | --- |
| `author` | `prov:wasAttributedTo` | The person or agent whose words or act the evidence represents. |
| `generatedBy` | `prov:wasGeneratedBy` | The activity that produced the item: the author's own act, an extraction run (with `modelUse` and AI release ID), or an outside agent's call. |
| `derivedFrom` | `prov:wasDerivedFrom` | Other evidence items this item restates, quotes, or summarizes (for example, minutes derived from transcript segments). |
| `recordedAt` | `prov:generatedAtTime` | Record time when the workspace recorded the item (`BP68` bitemporal model). |
| `confidence` | *(workspace extension)* | Numeric confidence score for `inferred` items; explicitly named as a workspace extension. |
| `assertion` | *(workspace extension)* | Assertion state (`stated`, `inferred`, or `confirmed`); explicitly named as a workspace extension. |

### W3C Web Annotation mapping for all 19 `PassageAnchor` kinds (`Z.17 E.10`)

Every `PassageAnchor` kind has a pure mapping function in `platform/core` (`E.9`) expressing it as a W3C Web Annotation target and selector (`E.10`):

| `PassageAnchor` kind(s) | W3C Web Annotation target / selector | Borrowed standard / note |
| --- | --- | --- |
| `paragraph` | `TextPositionSelector`, plus `TextQuoteSelector` when a `quote` exists | Exact quote with up to 32 characters before and after (`E.8`). |
| `page` (PDF) | `FragmentSelector` (`page=`) | Conforms to **RFC 8118** (`application/pdf` fragment identifiers). |
| `minutes`, `transcriptSegment` | `FragmentSelector` (`t=start,end`) | Conforms to **W3C Media Fragments URI 1.0** on the recording or transcript resource. |
| `cell`, `range` | `FragmentSelector` borrowing row, column, and cell syntax | Borrows **RFC 7111** (`text/csv` fragment identifiers). Spreadsheets have no W3C Web Annotation selector; the mapping states this explicitly. |
| `comment`, `message`, `mailPart`, `baseRecord`, `slide`, `boardElement`, `chart`, `calendarEvent`, `task`, `outsideRecord`, `decision` | `SpecificResource` carrying the item's own stable identifier | Adds a `TextPositionSelector` / `TextQuoteSelector` only when referencing an offset inside text-bearing items (`comment`, `message`, `mailPart`). |
| `file`, `source` | The target resource IRI itself | No sub-resource selector required. |

> **Semantic JSON-LD exchange (`Z.17 E.13`):** Exporting a single decision with its evidence as JSON-LD combining the Web Annotation (`where`), PROV-O (`who` and `how`), and `schema.org` (`what`: `AgreeAction`, `DisagreeAction`, `ChooseAction`) contexts is deferred until a concrete consuming system (an organization's enterprise knowledge graph or data catalog) is named. Because `E.9` and `E.11` already maintain the pure mappings, enabling that export later adds only an entry point.

---

## Exchanged standards

Wire protocols, import formats, and export formats read and written at Open Workspace's boundaries.

| Job | Standard | Pinned version | Category / Direction | Owning module | Notes |
| --- | --- | --- | --- | --- | --- |
| Events between systems | CloudEvents | 1.0 | Exchanged (Out & In — implemented) | `platform/server-core`, `modules/automation` | Outbound signed Standard Webhooks (exists, `X1`); inbound structured (`application/cloudevents+json`) & binary (`ce-*` headers) CloudEvents 1.0 on incoming webhooks preserving `id`, `source`, `type`, `time`, and W3C `traceparent` extension (`BP80`, `Y.8`). |
| Process logs (object-centric) | OCEL (Object-Centric Event Log) | 2.0 (JSON & SQLite) | Exchanged (Export & Import — implemented) | `modules/models`, `modules/decisions` | Primary process-log standard (pure TypeScript + `node:sqlite`, `BP80`, `Y.8`, `Z.17 E.13`). Exports workspace events, rights-filtered decisions, evidence items, and payload-free `ExternalRecordReference`s by correlation; imports OCEL 2.0 JSON and SQLite into the `M.2` process catalog and `process_imported_cases` mapped to the ontology. |
| Process logs (case-centric) | XES | IEEE 1849-2023 | Exchanged (Export & Import — implemented) | `modules/models` | Derived directly from OCEL 2.0 / correlation data via pure-TypeScript XXE-safe XML writer/parser (`BP80`, `Y.8`); never stored as a second internal model. |
| Process definitions | BPMN | 2.0.2 | Exchanged (Import & stated-partial Export — implemented) | `modules/models`, `modules/automation` | Imports BPMN 2.0 `<process>` diagrams as declared `M.2` processes via XXE-safe parser; stated-partial export of Open Workflow DSL 1.0 flows and catalogued processes listing `omittedFeatures` (`BP80`, `Y.8`). Flows remain Open Workflow DSL 1.0 ([decision 0036](decisions/0036-flows-in-open-workflow.md)). |
| Workflow definitions | Open Workflow DSL (CNCF) | 1.0 | Exchanged (Import & Export) | `modules/automation` | Native YAML/JSON flow definition format (exists, `F1`, `BP36`, [decision 0036](decisions/0036-flows-in-open-workflow.md)). |
| Training datasets (supervised & preference) | Hugging Face TRL JSONL | Current TRL format (`messages`; `prompt`/`chosen`/`rejected`) | Exchanged (Export) | `modules/models` | Exists (`BP54`); extended with decision traces carrying `assertion` and `lineage` (`Z.17 E.13`; inferred-only evidence never used as targets). |
| Preference training datasets | OpenAI DPO JSONL | Current DPO schema (`input`, `preferred_output`, `non_preferred_output`) | Exchanged (Export) | `modules/models` | Lossless preference-pair conversion from TRL (exists, `BP54`). |
| ML dataset metadata | MLCommons Croissant with RAI | 1.0 (JSON-LD) | Exchanged (Export) | `modules/models` | Responsible-AI dataset metadata accompanying every `BP54` export (exists, `BP54`). |
| Distributed trace propagation | W3C Trace Context | W3C Recommendation 2021-11-23 (`traceparent`) | Exchanged (Out & In) | `platform/server-core`, `modules/automation` | Outbound on HTTP connections, MCP connectors, A2A agents, and CloudEvents subscriptions; inbound on webhooks, callbacks, MCP, and HTTP (`BP78`, `Y.1`). |
| AI agent & model telemetry | OpenTelemetry GenAI Semantic Conventions | v1.30+ (GenAI attributes) | Exchanged (In & Out) | `modules/copilot`, `modules/models` | Outside agents report optional token/cost/latency usage via A2A task metadata, MCP `_meta`, or headers (`BP79`, `Y.7`). |
| Tools and agent capabilities | MCP (Model Context Protocol) | 2025-03-26 (negotiated by `@modelcontextprotocol/sdk`) | Exchanged (Server & Client) | `protocols/mcp`, `modules/automation` | Global workspace MCP server (`W9`, `X7`) and outside MCP connectors (`X8`, `BP66`). |
| Agent-to-agent tasks | A2A (Agent2Agent Protocol) | 1.0 (JSON-RPC) | Exchanged (Server & Client) | `protocols/a2a`, `modules/automation` | Exposes manual flows as A2A skills (`F4`) and dispatches to admitted external A2A agents (`AP6`). |
| Content provenance | C2PA (Coalition for Content Provenance and Authenticity) | 2.1 (JUMBF) | Exchanged (Write & Read) | `modules/models`, `modules/office`, `modules/drive` | Pure-TypeScript JUMBF Content Credentials and inspection (exists, `BP65`, [decision 0079](decisions/0079-ai-content-disclosure.md)). |

> **Core platform standards already in use:** OpenID Connect 1.0, OAuth 2.1 (RFC 8628, RFC 7591, RFC 7009, RFC 8693, RFC 9728), SAML 2.0 SP, SCIM 2.0 (RFC 7643/7644), CardDAV (RFC 6352), CalDAV (RFC 4791, `BP81`), iCalendar (RFC 5545 / RFC 5546), JMAP (RFC 8620/8621), IMAP/SMTP, OpenAPI 3.1, Standard Webhooks, AG-UI 1.0, and China GB 45438-2025 `AIGC` metadata are documented in [architecture.md](architecture.md#19-coverage) and [compliance/ai-disclosure.md](compliance/ai-disclosure.md).
