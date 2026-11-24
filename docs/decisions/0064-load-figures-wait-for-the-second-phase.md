# 0064 The load figures of Chat and of Knowledge wait for the second phase

Date: 2026-11-24. Status: accepted, by the owner's answer of that day.

## Context

Two packages were complete except for one figure each, and each figure is a load test on a reference deployment.

**Chat, CAT-27.** CHAT-122 asks for an organization of 1,000 people, spaces of 500 members, 100 messages a second and a conversation of 100,000 messages; CHAT-120 for a message on the open pages within 1 second at the 95th percentile and a notification within 5 seconds; CHAT-121 for read positions within 2 seconds and a removed member cut off within 5. The measurements are kept in [tests/perf/chat-deployment.md](../../tests/perf/chat-deployment.md) and on [#32](https://github.com/dream-num/open-workspace/issues/32). On one hosted runner of 2 vCPUs (AMD EPYC 7763) and 7.7 GiB that ran PostgreSQL 15, the released Tuwunel 2.0.0, the workspace server with its worker and three browser pages together:

- The 100,000 messages paged through the API at 56 to 68 ms at the 95th percentile. That part holds.
- Of 1,000 sends offered at 100 a second across two spaces of 500, 416 to 459 were confirmed before the deadline, at about 17 a second; every one of the 1,000 was in the homeserver and in the database afterwards, once each. Nothing was lost.
- The open page showed the messages at 39 to 43 seconds at the 95th percentile, none within one second. One notification of ten sampled came within 5 seconds. The read badge took 5 to 9 seconds and the removed member's page 24 to 30.
- Where the time went, for the confirmed sends: the homeserver took 13.9 seconds at the 95th percentile from the request on the wire to its answer; the workspace's own steps before it took about 1 second; after it, the connection pool 150 ms, the one advisory lock every transaction of a database takes 291 ms with up to eight waiting, the writes 65 ms.
- The requirements name people, rooms, history, rate and deadlines, and no machine. On another, shared host with the homeserver's x86-64-v3 build the same run confirmed all 1,000 and showed 230 of 500 within one second.

So the figure is missed mostly by what one small machine can carry when the homeserver, the database, the server and the browsers share it, and then by the one lock. Neither is a change of an afternoon: the lock is what lets a module read and then write without another transaction in between, on both databases alike, and replacing it is package N6.

**Knowledge, KNO-050.** Search within one second at the 95th percentile with ten million passages. On PostgreSQL 15 with 2 vCPUs, 7.75 GiB and ten million passages in a database of 8.1 GB, every answer was correct and the 95th percentile was 78.6 seconds, then 33.6 and 29.1 seconds after two changes to the ranking ([benchmarks](../../modules/knowledge/benchmarks/)). At 300,000 passages a first search takes about 0.2 seconds. Reaching one second at ten million needs a different ranking path, or the outside search service KNO-052 allows, and a reference deployment that is named; the requirements leave its sizes open.

Asked, the owner answered: what is easy is done now; what is hard, or needs another machine, is left out this time, written down, and supported in the second phase.

## Decision

1. **Chat's first release ships without CAT-27.** CHAT-128 already says that a release that misses a figure says so: the part's README and the roadmap say it, with the measurements. Every other scenario of M1 passes, and M1 is done.
2. **CAT-27 belongs to the second phase**, with what it needs: a reference deployment named for CHAT-122, with the homeserver, the database and the workspace server each on a machine of its own; the locks per resource of N6 in place of the one advisory lock; then the load test of `tests/perf` again, with its report kept.
3. **KNO-050 belongs to the second phase** as well: the reference deployment and its sizes, a ranking path that does not read every matching passage, or an outside search service behind the same capabilities (KNO-052), then the reference load run again. KG1 is judged by its scenarios; its plan keeps the measurements.
4. **Nothing is hidden meanwhile.** The load tests stay in the repository and run on demand, and the parts' documents say what was measured.

## Alternatives

- Narrowing the one lock now. Not chosen: every repository's read-then-write relies on it, the tests of the transaction rules have to be kept on both databases, and the measurements say the lock is not where most of the time goes.
- Declaring a larger machine the reference and measuring again now. Not chosen by the owner's answer: no other machine this time.
- Keeping M1 and KG1 open until the figures hold. Not chosen: the packages would stay open for work that is not theirs, N6 and a deployment.

## Consequences

- M1 is done; [#32](https://github.com/dream-num/open-workspace/issues/32) closes with this record. KG1 closes when its scenarios pass.
- The roadmap lists both figures under the phase that follows, and N6's issue names CAT-27 as a scenario that waits for it.
- A deployment that needs these sizes before then runs the homeserver apart on its own machine, which is how Chat is deployed anyway, and measures with `tests/perf`.
