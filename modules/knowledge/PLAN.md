# Content index acceptance

Run `apps/api/src/knowledge-workday.test.ts` on both databases for mixed private candidates, sharing and immediate revocation. In the [enterprise workload](../../tests/perf/enterprise-load.md), check ordinary request latency, indexing backlog, a new message after recovery and an unauthorized reader separately. Recheck old failed deliveries explicitly after deployment. The queue change only affects future attempts.

KG1 is done by its scenarios. Drive, Office and Chat contribute indexed passages. SRC-002a adds local Calendar events, Tasks, personal Contacts, published Sites and meeting transcripts. Mail and external calendars use live providers. Query-time authorization, resource revision checks, two-database indexing and the W7/W14 update path qualify together. Search results carry typed anchors for file names, document positions, cells, slide elements and messages.

| Scenario | Held by |
| --- | --- |
| KG1, ADM-02, notice | `apps/api/src/knowledge-upload-text.test.ts` covers remote and local OCR, retained permissions, historical search, mode resets and reindexing on both databases. `tests/knowledge-opensearch.spec.ts` checks mode selection, model comparison and connection tests. |
| KAT-01, KAT-02 | `apps/api/src/knowledge-chat.test.ts`: a document and a reply in a space’s thread retain their source locations and permissions. `apps/api/src/knowledge-products.test.ts` finds both alongside a message in the employee’s own mailbox and checks Bob’s narrower access |
| KAT-03 | The same test: a direct message is found by its two people, and not by an owner of the organization, over HTTP and MCP |
| KAT-04 | The same test: a removed message is not returned at the next query and leaves the index; a removed member finds nothing of the space; someone added without history does not find what was written before |
| KAT-05 | The same test through `admin.indexing.change`, and `tests/knowledge-indexing.spec.ts` through Admin › Apps › Knowledge: a space's switch removes its passages, and turning it on again indexes what the space holds then |
| KAT-08 | The same test: words that read like an order are kept and returned as written |
| KAT-09 | `apps/api/src/knowledge.test.ts` for documents and the same test for messages: Chinese and Japanese are found by their own words |
| SRC-002a | `apps/api/src/knowledge-products.test.ts`, `knowledge-calendar-candidates.test.ts`, `anchors-bp88.test.ts` and `search-notebook.test.ts` cover local indexing, private address books, removal and backfill, recurring events, live revocation and original citations on both databases |
| KAT-10 | `apps/api/src/knowledge-embeddings.test.ts`: synthetic private and external connections for indexing, query vectors, retries, fallback and live policy changes, through the real provider registry and the W14 queues |

The [Calendar source acceptance](../../apps/api/src/knowledge-calendar-candidates.test.ts) imports 1,000 appointments through iCalendar. A keyword with no match reads the caller's calendar list once and opens no events. A match in the title, location or description still opens the current event and occurrence, including a renamed series and a moved invitation. The [product acceptance](../../apps/api/src/knowledge-products.test.ts) checks direct Sites reads and knowledge citations with a program grant for one published site before and after the viewer loses access.

`apps/api/src/knowledge-topic-suggestions.test.ts` and `tests/knowledge-chat-topics.spec.ts` cover KNO-012. Three distinct readable Chat messages make a recurring topic eligible for an editable type draft. Tests exercise restricted sources, withdrawal, explicit publication and the published type’s exact topic filter.

Admin covers whole sources, Drive folders and shared drives, and Chat's spaces. Disabling a scope atomically deletes its passages and vectors. Enabling it again queues an authorized backfill.

Chat keeps no message text in the workspace database; the index does, for the messages it holds, where this module is installed and Chat's indexing is on. A message that is removed, by its author, a manager, an administrator or retention, leaves the index with the event that says so, and a deleted space takes its messages with it.

At KG1's handover, the following items went to later packages.

- **Product sources.** Mail queries the current mailbox provider. Calendar, Tasks, Contacts, published Sites and full meeting transcripts check native permissions on each search and citation read. Meeting minutes remain incrementally indexed. The full transcript cites individual speech segments and a speaker filter matches human-confirmed identities.
- **Filters.** KG2 added entity scope. KG4 applies person, modification time and explicitly selected fields to ranked search and pinned citations.
- **Opening a result in the client.** The search panel opens the cited source. Product links identify the original message, event occurrence, to-do, contact, published page or transcript passage.
- **KNO-050.** The second phase owns the ten-million-passage reference workload. [Decision 0064](../../docs/decisions/0064-load-figures-wait-for-the-second-phase.md)
- The graph and the ontology are KG2, below; knowledge drawn by a model is KG3.

## Search latency at ten million passages

On 2026-12-03, code commit `e97ec8c77` passed the full fresh PostgreSQL 15.20 reference. First-query p50 was **107.21 ms** and p95 was **996.22 ms**. The slowest request, a frequent three-term query, took **1,281.44 ms**. The separate 500 repeated requests had p95 **137.64 ms**. A first query matching 605,837 private paragraphs in 2,500 files returned no content in **716.80 ms**. All 525 responses matched the independent oracle. The four-account precursor on the same machine reached first p95 1,206.68 ms and 1,857.49 ms for this denial. [Passing raw report](benchmarks/2026-12-03-postgres-15-first-search.json) · [Precursor raw report](benchmarks/2026-12-03-postgres-15-four-readers-before.json)

The API and PostgreSQL shared two pinned logical CPUs on an Intel i7-14700 WSL2 host. The PostgreSQL container had a 6 GiB limit, 128 MiB shared buffers and 4 MiB work memory. Node 24.22.3 used a 1,250 MiB old-space limit. The fresh database held 10,932 distinct normalized word sequences, 10,000 source vocabularies and 11.01 GB of data and indexes. The first p95 cleared the threshold by 3.78 ms on this deployment. Retain the run before each release.

The integrated run seeded a new 10,000,000-passage database with Drive projection `drive-passages-v2` at `6d93ef4bb`. After vacuum and analysis, a fresh API process at `eb1993f41` used the same four signed-in employees, query set and ordering oracle. The 25 distinct first requests had p50 **94.72 ms**, p95 **623.46 ms**, and a maximum of **1,183.20 ms**. The 500 repeats had p95 **105.99 ms**. The first high-fanout denial returned zero hits in **289.04 ms**. PostgreSQL and the OS retained the caches naturally populated while building the index. [Integrated permissions report](benchmarks/2026-12-03-postgres-15-integrated-permissions.json)

After the service-account grant change at `dbec3faed`, a fresh API exceeded the limit on two private queries. A new API on the same database subsequently passed. The PostgreSQL plan examined 37,012 shared blocks for each private source lookup. Splitting unknown vocabularies from matching indexed vocabularies let the GIN plan visit 628 and 630 blocks with the same 834 and 2,500 source candidates. The ranker also stopped rescoring groups once their lower bound established the result order. The initial outlier had no per-query host sample. [Query plans and host measurements](benchmarks/2026-12-03-private-sources/query-plans-and-host.json)

| Four-reader HTTP run | First p95 | Repeat p95 | First private memorandum denial | First high-fanout denial |
| --- | ---: | ---: | ---: | ---: |
| [Earlier API, initial failure](benchmarks/2026-12-03-private-sources/before.json) | 7,222.41 ms | 165.66 ms | 7,356.74 ms | 7,222.41 ms |
| [Earlier API, diagnostic rerun](benchmarks/2026-12-03-private-sources/diagnostic-before.json) | 703.65 ms | 104.02 ms | 690.67 ms | 703.65 ms |
| [Optimized API, first restart](benchmarks/2026-12-03-private-sources/restarted-after-1.json) | 365.05 ms | 99.07 ms | 151.44 ms | 195.24 ms |
| [Earlier API, intervening restart](benchmarks/2026-12-03-private-sources/restarted-before.json) | 532.49 ms | 90.20 ms | 266.91 ms | 288.37 ms |
| [Optimized API, second restart](benchmarks/2026-12-03-private-sources/restarted-after-2.json) | 364.42 ms | 75.26 ms | 122.51 ms | 187.55 ms |

The last three rows restarted both PostgreSQL and the API. Each used the same persisted corpus and the OS page cache on the shared host. Commit `8a8c73f72` passed both times, with maximum first-request latencies of 970.24 and 909.17 ms. The oracle compared ordered passage IDs, source files, anchors and text for every response in all five runs.

The 2026-11-23 reference runs reached warm p95 values of 78.63, 33.65 and 29.14 seconds. A later 300,000-passage experiment reduced repeated p95 from 234–285 ms to 57–61 ms by caching ranks under the workspace publication version. Its warm-up placed every measured query in that cache. [Original report](benchmarks/2026-11-23-postgres-15.json) · [Native ranking](benchmarks/2026-11-23-postgres-15-lexical-ranking.json) · [Ranking and ancestry](benchmarks/2026-11-23-postgres-15-ranking-and-ancestry.json) · [Repeated-ranking experiment](benchmarks/2026-11-23-postgres-16-repeated-rankings-300k.json)

The reference profile now seeds 10,000 Drive documents with 1,000 indexed passages each in a fresh PostgreSQL database. Every stored paragraph resolves to its source and anchor. Twelve document templates include account-specific operational paragraphs, common agreements, Chinese, Japanese and restricted ledger entries with different row numbers. Four employees own different files and search concurrently through the authenticated HTTP `knowledge.search` capability with `ranking: "keyword"`. An independent oracle compares the ordered IDs, anchors and text of every response and checks empty results.

Each of the first 25 queries has a distinct set of search terms. No application query warms that set before measurement. PostgreSQL and filesystem caches reflect seeding, statistics collection and earlier requests in the run. A second phase repeats each query 20 times. Both p95 values must stay below 1,000 ms. The separate high-fanout denial also has a one-second limit. The smoke profile runs the same correctness checks on 12,000 passages. Run **Knowledge search reference load** before a release. Model-backed queries, arbitrary document distributions and external OpenSearch clusters require deployment-specific measurements.

# Audience acceptance (AX2)

| Scenario | Held by |
| --- | --- |
| HAT-05, HAT-06 on the port | `apps/api/src/audience-safety.test.ts`: a passage of a file a guest in the call may not read is not readable to the room, and is once the guest left. `apps/api/src/audience-answers.test.ts`: the answer for the room is made from the other passages alone, the model stand-in is sent nothing of the file, by text, name or id, and the answer says that something was left out; with the guest gone the figure is answered with its citation; a guest who joins before the model is asked, while it answers or before the answer is spoken keeps it from being given. Both on SQLite and PostgreSQL, over HTTP and MCP |
| HAT-07 on the port | `apps/api/src/audience-safety.test.ts`: a message written before a member was added without history is readable to no audience that member is in, as a message and as a passage |
| HAT-05, HAT-06, HAT-50 end to end (MA6) | `modules/knowledge/server/audience.test.ts` (`searchBetween` / `answerBetween` pair intersection with pre- and post-model re-checks) and `apps/api/src/meet-agent-answers.test.ts` (end-to-end public AX2 safety, mid-answer guest withholding, and private pair isolation on SQLite and PostgreSQL over HTTP and MCP) |

# Graph and ontology acceptance

`apps/api/src/knowledge-business-context.test.ts` exercises a private overdue task, an explicit decision link and a watched opportunity on SQLite and PostgreSQL. It covers inactive drafts, missing and disabled connections, rejected duplicate bindings, status changes, a second user with connection access but no decision grant, MCP and a live scheduled flow run without a model. `tests/knowledge-indexing.spec.ts` covers the mapping editor, preview, publication and restore.

The mixed-source check in [knowledge-products.test.ts](../../apps/api/src/knowledge-products.test.ts) sends eight serial signed-in HTTP requests over loopback for the same selective keyword. It verifies the contract paragraph, Chat message and mailbox passage IDs on every response. With one warm-up and seven measured reads, SQLite returned a median of 20.7 ms and maximum of 22.7 ms. PostgreSQL 15 returned a median of 48.4 ms and maximum of 63.7 ms. These measurements use one small synthetic mailbox and space, a single worker and local JMAP and Chat services. The ten-million-passage load profile above covers indexed Drive data. Large live calendars, mailboxes and transcript collections need separate measurements.

KG2 is done by its scenarios, on SQLite and PostgreSQL, over HTTP and MCP.

| Scenario | Held by |
| --- | --- |
| KAT-03 | `apps/api/src/knowledge-graph.test.ts`: a direct message between Ada and Grace speaks of a customer everybody may read. Ada and Grace find the message, who wrote it, its conversation and the relation to the customer. Bob, a member, his agent over MCP, and an owner of the organization who is in nothing find none of it: not by `knowledge.search`, `knowledge.entity.search`, `knowledge.entity.get` by id or by what it is, `knowledge.entity.related` from the customer, from the writer or to a depth of three |
| KAT-06 | The same test: an agent with Bob's token calls `knowledge.ontology.describe`, `knowledge.search`, `knowledge.entity.search` and `knowledge.entity.related` on a project over MCP, and gets the installed types, Bob's results, and the project's people, decisions and action items Bob may see, each relation with its sources, which open with `knowledge.passage.get`. `tests/knowledge-graph.spec.ts` follows the same steps on the production build for a document and who made it |
| KNO-031 | `apps/api/src/knowledge-answer.test.ts`: an answer from the passages the asker may read, with the model stand-in behind the use `knowledge.answer`; the model is handed nothing else; it says when it found nothing |

Projects, customers, decisions and action items have no module yet. The test declares them with a module of its own, in the test file, exactly as a module would: types and facts in its manifest and its resources offered to the content index. Chat and Drive are the real modules in it.

The same test holds, for facts, what KAT-04 and KAT-05 say of passages: a removed message is no source at the next query and what was taken from it leaves the store; switching Chat's indexing off removes the facts taken from its messages.

What KG2 leaves, and to whom:

- **Declarations of the other modules.** Chat declares a message's writer and conversation, Drive a document's maker. Mentions, members, owners, meetings and their minutes, to-dos and events are each module's own to declare ([extending](../../docs/guides/extending.md#what-a-module-knows-for-the-knowledge-graph)).
- **What is under Open in the [design](DESIGN.md)**: facts for content that existed before, taking a fact back, properties, the two points to confirm against the requirements and decision 0031.
- **The client.** Admin lists the ontology and lets a reader explore relations on an accessible example. A general workspace graph and answer page remains open.
- **KG3** covers cited meeting observations and organization mappings. Shared Chat questions can cite the original message in spaces where a manager enables it. Worker-backed HTTP/MCP tests cover edits, removal and changes to the audience while the model is answering. The Chat browser scenario opens a cited reply in its thread. Chat topics and employee controls are covered by `apps/api/src/knowledge-chat-topics.test.ts` and `tests/knowledge-chat-topics.spec.ts`. `apps/api/src/knowledge-opensearch.test.ts` exercises optional keyword ranking, current source authorization, residency, removal, outage fallback and catch-up on both databases. `tests/knowledge-opensearch.spec.ts` verifies the administrator's connection and enable/disable controls.

Organization-defined terms and field mappings now have a versioned draft, preview, publication and rollback. SQLite and PostgreSQL integration coverage includes a pinned Flow, concurrent editor rejection and source permissions before and after a rollback. KAT-07 is covered by `apps/api/src/knowledge-meeting-facts.test.ts` on both databases. It generates a weekly-report meeting, follows a decision and its actions over HTTP and MCP, changes a confirmed owner, and withdraws a share during an answer. `tests/knowledge-meeting-facts.spec.ts` opens the citation in the browser and plays its original audio. The same API and browser fixtures verify a human-confirmed speaker, a second source timestamp and the employee's hide/restore controls, including withdrawn shares and replaced transcript revisions.

The same fixtures follow a decision and a task through their shared confirmed speech, wait for the employee's acceptance after a transfer, and check the approved file's digest against the native Office reader. They cover private drafts, an excluded task module and Drive ancestor, a changed file and withdrawn source rights. The graph reads these links live. The browser opens the actual task and checks the exact common recording passage.

# Bitemporal knowledge acceptance (BP68, U.1–U.8)

| Scenario | Held by |
| --- | --- |
| U.1, U.2, U.3 (price policy change on 1 October + historical/purged document versions) | `apps/api/src/bitemporal-knowledge-bp68.test.ts` (SQLite & PostgreSQL, HTTP & MCP) and `tests/bitemporal-knowledge.spec.ts`: querying `asOf: "2026-09-30"` returns the prior policy and its source while querying today returns the updated policy and its source; historical passage versions match `asOf`, and purged historical versions report explicitly that the version is no longer retained |
| U.1, U.3 (correction on 5 November + `knowledge.fact.history`) | Same tests: querying `knownAt: "2026-11-04"` returns the earlier value while querying after 5 November returns the corrected value; `knowledge.fact.history` returns both versions with exact `validFrom`/`validTo`/`recordedAt`/`supersededAt` intervals |
| U.3, U.4 (subject names across corrections under current access) | The same tests query each version by its own label and check an unauthorized reader on both databases. |
| U.5 (overlapping conflict, owner routing, dual citation & resolution) | Same tests plus Admin › Apps › Knowledge **Conflicts** UI: two contracts with differing effective dates raise one `knowledge.conflict.raised` item routed to the KG3 entity type owner with P2 attention; answers cite both values and sources until resolved via `knowledge.conflict.resolve` (`knowledge.conflict.resolved`) |
| U.4, ADR 0081 (revoked access in historical queries) | Same tests: a member removed from a folder receives zero facts or passages from that folder for every `asOf`, `knownAt`, `knowledge.facts.list`, `knowledge.answer`, and `knowledge.fact.history` query |
| U.6, U.7, U.8 (erasure wins over history, upgrade preservation, M.4/N.6/M.9 consumers) | Same tests plus `apps/api/src/upgrade-drill.test.ts` and `platform/database/src/tools/move.test.ts`: erasing a person physically removes every bitemporal version with a content-free audit record; migrating pre-685 facts through 685–687 preserves every row on SQLite and PostgreSQL; M.4 sandbox replay passes `knownAt: caseTimestamp`, N.6 pending changes store `knownAt`, and M.9 simulated company carries the time-varying price policy and renewal conflict |

# Forward-only evidence extraction acceptance (BP92, Z.17 E.7, E.16)

| Scenario | Held by |
| --- | --- |
| DEC-AT-102 (inferred causal link, single batched attention item, sales-lead rejection) | `apps/api/src/evidence-extraction-bp92.test.ts` (SQLite & PostgreSQL, HTTP & MCP) and `tests/evidence-extraction-bp92.spec.ts` (Chrome): extraction proposes causal link `"the sales lead changed the price because of the manager's comment"` as `assertion: "inferred"` with `basis`, `confidence`, and PROV-O `extraction_run` metadata; `independentConfirmations` stays `0`; 4+ proposals in one batch window emit exactly ONE Part K `decisions.extraction.batched` item for the decision owner; non-authors are refused `403`, and the sales lead rejects it (persisted as `rejected` with record time) |
| DEC-AT-116 (strict forward-only boundary across all 5 sources, anti-backdating) | `apps/api/src/evidence-extraction-bp92.test.ts` (SQLite & PostgreSQL, HTTP & MCP): default OFF (`skipped_disabled`); caller-supplied backdated `enabledAt` refused `400` over HTTP, REST, and MCP; pre-`enabledAt` items across Office comments, chat messages, mail, transcript segments, and minutes are 100% skipped with zero model calls; re-enabling advances `enabledAt` forward; post-`enabledAt` items extract cleanly and unmatched items propose `requiresConfirmation: true` draft decisions |
| P.3 & Zero-leak source-rights redaction | Same tests + Chrome E2E: unconfigured models return `skipped_no_model` / `not_configured` with zero model calls and hide `ExtractionProposalsBanner`; members without access to a private cited source receive only redacted stubs across both `decisions.evidence.list` and `decisions.extraction.inbox` |

## Dedicated search replicas

SR extends SRC-006 and SRC-010. [Cluster tests](../../apps/api/src/cluster.test.ts) check ranking on a joined PostgreSQL member, signed pages and immediate revocation. [Control tests](../../platform/server-core/src/cluster/control.test.ts) cover role restrictions, retries, draining and removal. [Capacity runs](../../.github/workflows/chat-search-capacity.yml) compare full copies and exercise loss and recovery.
