# 0116 Navigate threads through the reader's Chat search

Date 2026-12-14. [CA11](https://github.com/dream-num/open-workspace/issues/1435) covers CHAT-012, CHAT-020 to CHAT-022, CHAT-044, CHAT-070 and AGH-242.

## Decision

Use the existing follow to display a star on a thread. A message star remains independent. A room's preview lists unresolved topics with followed ones first. The full list includes resolved topics and permits filtering by resolution, following and unread replies.

Use the existing Chat provider and [search replicas](0106-search-replicas.md) for keyword candidates. Group current readable matches by root within each page and keep a matching reply as the link destination. Bind filters to the existing signed cursor. The client merges later pages by root ID. Check both the root and the matching reply after hydration. A removed root keeps a redacted placeholder for surviving replies.

## Alternatives and consequences

A separate thread index would duplicate message bodies and require independent recall, expiry and membership handling. Filtering a bounded set of recent messages would omit old roots with recent replies. The list therefore groups visible replies in Chat's repository, while keyword search reuses Chat's existing authorization and ranking. No stored data changes.
