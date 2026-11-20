# 0014 The requirements are in English

Date: 2026-11-21. Status: accepted. Replaces the words of [0003](0003-requirements-baseline.md) that kept the requirements in their original Chinese (item 1) and made them the exception to English documentation (item 6).

## Context

[Decision 0003](0003-requirements-baseline.md) made the requirements the document that governs, and kept them in the Chinese they were written in, unedited, so that their ids would keep meaning what their authors wrote. Two supplements followed in Chinese, on Copilot and Sites and on globalization. Everything else in the repository is English, and the agents and people who work on it read English first.

On 2026-11-21 the owner of the project brought a fourth document, on calls in Chat, Meet, recording, transcription and minutes, in Chinese, and asked that it and the three before it be in English.

## Decision

1. **All requirement documents are English**, under names without a language suffix:

   | Document | Was | Version |
   | --- | --- | --- |
   | [requirements.md](../requirements.md) | `requirements.zh-CN.md` | 1.2 |
   | [requirements-copilot-sites.md](../requirements-copilot-sites.md) | `requirements-copilot-sites.zh-CN.md` | 1.0 |
   | [requirements-globalization.md](../requirements-globalization.md) | `requirements-globalization.zh-CN.md` | 1.0 |
   | [requirements-rtc-meet.md](../requirements-rtc-meet.md) | The owner's draft 1.0, never in the repository | 1.1 |

2. **A translation changes no requirement.** Every id, priority, acceptance scenario, table, default and figure is kept, with its meaning. Where a sentence could be read two ways, the translation keeps the reading the rest of the document supports. The fourth document is the exception, by the owner's request: it was revised as it was translated, it says what changed and why, and [decision 0015](0015-calls-meetings-and-minutes.md) records the choices.
3. **The Chinese originals are not kept beside the translations.** They stay in the history of the repository, in the commit that replaced them.
4. **The requirements are still the owner's.** A change of content is a new version from the owner, as before; a correction of the English that changes no meaning is an ordinary commit.

## Consequences

- [docs/README.md](../README.md) loses its one exception to English, and every link to the old names is changed.
- The adjustments that [decision 0009](0009-globalization-baseline.md) made to the globalization requirements still hold; the translation does not fold them in.
- Requirement ids are quoted as before: `ARC-01`, `AT-01`, `SAT-01`, `GLB-001`, `GAT-01`, and now `RTC-001` and `RAT-01`.
