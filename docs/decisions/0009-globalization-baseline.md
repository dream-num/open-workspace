# 0009 Globalization joins the requirements, with the languages Univer has

Date: 2026-11-20. Status: accepted. Adds to [0003](0003-requirements-baseline.md).

## Context

The owner of the project added a third requirements document, [requirements-globalization.zh-CN.md](../requirements-globalization.zh-CN.md): 60 requirements (`GLB-001` to `GLB-060`) and 32 acceptance scenarios (`GAT-01` to `GAT-32`) on interface languages, format conventions, time zones and calendars, currencies and units, document settings, input and typesetting, search, notifications, Copilot, Sites, Admin and the environment, deployment regions and data residency. With it the owner asked for three things: the languages are those of the Univer SDK, the time zone is kept once for the whole workspace and handed to the SDKs (meetings above all), and administrators configure all of it.

The document was checked against the code and against Univer 1.5.2, the current release, before it was taken in. Most of it fits the architecture as it stands: it builds on the configuration service, the capability registry, the execution context, events and module manifests. Four points needed a decision, and two abilities have to come from the SDK.

## Decision

1. **The document is a requirement of the project**, on the same footing as the main requirements and the supplement on Copilot and Sites, and kept as written. What follows are the owner's adjustments to it; where they differ from its text, they win.
2. **The interface languages are Univer's.** The supported list is Univer's `LocaleType`, 19 languages in 1.5.2: en-US, zh-CN, zh-TW, zh-HK, ja-JP, ko-KR, fr-FR, de-DE, es-ES, ca-ES, it-IT, pt-BR, ru-RU, pl-PL, sk-SK, id-ID, vi-VN, ar-SA and fa-IR, of which ar-SA and fa-IR are written right to left. When Univer adds a language, this list follows. This replaces the list of ten in GLB-004. English and Simplified Chinese come first and complete. The other 17 have their place from the start: they are in the list with their direction, every module's catalogs have room for them, and they fall back to English, marked `fallback`. They are not offered in the language menus until their texts are finalized, which happens for all 17 at once, reviewed by people as GLB-024 requires. The owner's request spoke of 21; Univer has 19 today, and the owner chose to follow Univer.
3. **Format conventions go to Univer as its `region`.** Univer takes a `region` (a `LocaleType`) when it is created, apart from its `locale`, and uses it for currency, accounting, number grouping and comment times. The workspace's resolved format locale is handed over there, and the interface language as `locale`; a document's own stored locale stays in force, as Univer and GLB-015 both require.
4. **The time zone is one setting, resolved for the whole workspace.** Deployment default, then the organization's default, which its administrator may lock, then the person's own, field by field as GLB-013 says. Resources keep their own: a meeting or an event keeps its time zone and local time, and each participant sees it in their own zone with the original named (GLB-025, GLB-028, GLB-050). The resolved value travels in the execution context to every module and SDK that takes one.
5. **Settings use the `WORKSPACE_` prefix** of decision 0003. The document's `UVW_` names become `WORKSPACE_I18N_…`, `WORKSPACE_TIME_DEFAULT_ZONE`, `WORKSPACE_FONTS_PROVIDER` and `WORKSPACE_REGION_ID`, and lists are written as the other list settings are.
6. **The document's work packages W01 to W10 are G1 to G10 in the roadmap**, because W1 to W13 are taken there.

## What comes from Univer

Two requirements need abilities that Univer 1.5.2 does not have. The owner confirmed that Univer will add both, so they are not gaps to work around here: the workspace is built for them and moves to the Univer release that has them.

- **A calculation time zone and a clock that can be injected** (GLB-036, GAT-19). In 1.5.2 `NOW()` and `TODAY()` follow the time zone of the browser or the Node process, `region` is explicitly not a time zone, and only the calendar view of a smart table takes a `timeZone`. A workbook's `calculationTimeZone` is stored from the start, so that nothing has to be migrated.
- **Right-to-left text in the rendering layer** (GLB-044, GAT-23). In 1.5.2 `direction: 'rtl'` turns Univer's interface around and its documentation says the rendering layer does not follow.

## Consequences

- A design, [design/globalization.md](../design/globalization.md), places every requirement in a part and a package. Two parts are new: `platform/intl`, the runtime for messages, formats, time and text on both sides, and `modules/localization`, which resolves settings and manages language packs. Deployment regions and residency are a third, `modules/region`.
- The texts of the client move from English sentences as keys to semantic ids with ICU messages (GLB-019, GLB-020). It touches every file with a visible text and is planned so that it does not collide with other packages.
- Settings, locks and language packs are administered through the configuration service and Admin of W6, so G2 waits for W6, and the organization layer for W4.
- Fonts for Chinese, Japanese, Korean and Arabic ship with the deployment (GLB-043); nothing is fetched from a public font service.
