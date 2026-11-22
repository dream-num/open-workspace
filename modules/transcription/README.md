# Transcription

Transcripts of recordings, through the speech model an administrator chooses, with speakers and revisions ([requirements, section 8](../../docs/requirements-rtc-meet.md#8-transcription-speakers-and-minutes)).

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | R1 (its place), R6, in the [roadmap](../../docs/roadmap.md#calls-meet-and-meeting-records) |
| Requirements | RTC-043 to RTC-045, RTC-048 |
| Depends on | `modules/recording`, `modules/models` |
| Today | Its place and its feature (R1, `wp/r1-calls`): `server/`, listed by the server and not started. Who may do what to its artifacts is settled in the core (`artifactAllows`, `platform/core/src/call.ts`) |

## Owns

- Nothing yet; R6 brings it

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| R1 | Its place, its feature, and the rules of its artifacts in the core | done |
| R6 | the use `transcription.speech` of the models module, the transcription queue, the optional local speech service `services/speech`, revisions and time anchors, diarization | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Creating, reading, editing and exporting a transcript are separate actions: an editor of the recording has it transcribed, a viewer of the transcript reads it. Taking part in the meeting reaches none of it by itself (RTC-027)
- Models are uses of the models module; this module holds no key and names no provider (decision 0018)
