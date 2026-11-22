# Meeting minutes

Minutes of a meeting written by a model from its transcript, with evidence for every point and a person's edits kept ([requirements, section 8](../../docs/requirements-rtc-meet.md#8-transcription-speakers-and-minutes)).

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | R1 (its place), R7, in the [roadmap](../../docs/roadmap.md#calls-meet-and-meeting-records) |
| Requirements | RTC-046 to RTC-048 |
| Depends on | `modules/recording`, `modules/models` |
| Today | Its place and its feature (R1, `wp/r1-calls`): `server/`, listed by the server and not started. Who may do what to its artifacts is settled in the core (`artifactAllows`, `platform/core/src/call.ts`) |

## Owns

- Nothing yet; R7 brings it

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| R1 | Its place, its feature, and the rules of its artifacts in the core | done |
| R7 | structured summaries through the use `minutes.summary` of the models module, evidence, Docs and Markdown, a person's edits protected, the minutes queue | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Generating, reading, editing and sharing minutes are separate actions: an editor of the transcript has them generated, their manager shares them. Taking part in the meeting reaches none of it by itself (RTC-027)
- Models are uses of the models module; this module holds no key and names no provider (decision 0018)
