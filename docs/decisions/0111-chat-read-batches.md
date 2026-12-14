# 0111 Share a Chat read batch up to the start of its primary query

Date: 2026-12-13. Status: proposed for [RT1](https://github.com/dream-num/open-workspace/issues/1359), discuss stage. Covers CHAT-031, CHAT-120, CHAT-121, CHAT-174 and AUTH-09.

## Context

Opening a room and refreshing its entry can ask for overlapping provider events. A burst of readers can also ask for the same page with different history floors, read marks, follows and stars. A retained result risks disclosing an edit, a recalled body or a previous membership after an API misses a broker publication. A fixed wait reduced database calls in the [company probe](../../tests/perf/chat-live.md#grouped-reads-and-foreground-catch-up-rt1-chat-031-chat-120-chat-174) but delayed delivery.

## Decision

Collect simultaneous primary lookups in the existing database adapter. Close the group before issuing SQL. Partition by workspace and keep each caller's visibility parameters. Share a timeline seek only at equal effective bounds, and filter each result at that reader's time. Check room and event together for each provider result. Preserve transaction-local reads. Keep counts exact using the unread suffix, mention rules and followed threads, without a write per recipient.

The [Chat service](../../modules/chat/DESIGN.md#live-delivery-at-scale) may attach a short, rechecked page to one focused device. One cursor can receive one private page. Recheck the resource before sending. Never put private pages into a shared event or a replay. Keep the client's id index, coalesced activity queue and rendered high water mark in memory for the open account. A manual unread action waits for an outstanding mark.

Outside subscription selection can share a candidate scan within one workspace and one dispatch of committed events. The handler and delivery task still check current state and access.

## Consequences

Single-process deployments keep the existing stores. A cluster needs no cache invalidation protocol or second broker. A later read after a commit goes back to the primary even after a missed Redis notice. Earlier clients fetch gaps normally. A newer client can fall back to the full list during an API rollout. Long gaps, dense rooms and lengthy unread histories remain work for the ordinary page and count queries. Neither the database call reduction nor an eventual complete drain establishes a sustained capacity.
