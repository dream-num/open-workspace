# Translation implementation

| A3 acceptance | Evidence |
| --- | --- |
| Document and message contracts | The [public definitions](../../platform/core/src/translation.ts) describe the queued Office copy and the private message response. |
| Formatted Office content | The [snapshot tests](server/snapshots.test.ts) cover document ranges, slide text, workbook formulas and cached array results. An invalid translation batch fails before any copy is published. |
| Organization glossary and provider selection | The [provider tests](../models/server/providers/translation.test.ts) exercise a language model and the DeepL HTTP protocol, including region tags, overlapping terms, long input and invalid provider output. |
| Current permissions, cancellation and repeat requests | The [Office task tests](../../apps/api/src/translation.test.ts) run on SQLite and PostgreSQL. The [Chat integration test](../../tests/verification/translation/chat.test.ts) runs with M1 installed and checks membership, history, withdrawal, organization isolation and repeated requests. |
| Meeting captions | [Meeting tests](../../apps/api/src/meet-live-translation.test.ts) check a separate model selection, disabled features, provider failure and recovery. |
| Office dialog | A production browser opened the new copy on both databases. The [editor guide](../../docs/ui/editor.md#translate) records the desktop and phone measurements. |
| Chat action | The [combined qualification](https://github.com/dream-num/open-workspace/actions/runs/45089173140) ran the M1 client with the A3 server. All three browser cases passed on each database, including the real translation action at both sizes. See the [measured Open Workspace controls](../../docs/ui/chat-translation.md). |

The AI-07 provider runs use local HTTP stand-ins with synthetic accounts and keys. The signed-in Google Docs dialog ([editor guide](../../docs/ui/editor.md#translate)) and Google Chat's translation ([chat guide](../../docs/ui/chat.md)) are measured at the desktop width; neither product has a page for a phone browser, so the phone width follows [decision 0062](../../docs/decisions/0062-phone-layouts-follow-the-design-standard.md).

## A5: automatic translation

Built in part, from [decision 0053](../../docs/decisions/0053-automatic-translation-and-dedicated-services.md). Each step is one pull request.

| Step | Delivers | State |
| --- | --- | --- |
| A5.1 | Contracts in `platform/core`: `translation.automatic`, `messages` on `translation.message.translate` with the language found, `translation.status.get`, the dedicated-service declaration in a manifest | done, without the dedicated-service declaration, which goes with A5.2: the [definitions](../../platform/core/src/translation.ts) and their [test](../../platform/core/src/translation.test.ts) |
| A5.2 | Dedicated services in `modules/models`; the machine translation presets moved; Admin › Apps › Translation (AI-09) | planned |
| A5.3 | The setting at three levels, kept translations and their removal, on SQLite and PostgreSQL (CAT-45) | done: [server tests](server/messages.test.ts), and [over HTTP and MCP](../../apps/api/src/chat-translation.test.ts) on both databases; migration 182 |
| A5.4 | Chat's client: the switch in its settings, the translated message with its original, the action on one message kept, and both hidden where no translator is configured; compared with Google Chat at both sizes (CAT-44, CAT-46) | built, with the [browser cases](../../tests/chat.spec.ts) written and not yet run; built from the measures in [ui/chat.md](../../docs/ui/chat.md#with-a-second-person-measured-on-2026-11-23), not compared on screen |
