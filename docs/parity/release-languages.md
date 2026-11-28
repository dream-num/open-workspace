# Private release language qualification

GAT-03 covers the first ten interface languages, module by module. Its release decision also requires human review, font and layout checks, and real operating states. This report measures which message entries and editor packs are shipped. The numbers are from the private qualification of main `b373abf4`. No package, language pack or container was published.

| Requested language | Registered English-source messages | Messages with no local translation | Installed SDK locale exports | Locale paths referenced by the editor | Locale selected by Office |
| --- | ---: | ---: | ---: | ---: | --- |
| en-US | 5,274 | 0 | 64/64 | 64/64 | en-US |
| zh-CN | 5,274 | 0 | 64/64 | 64/64 | zh-CN |
| zh-TW | 5,274 | 5,274 | 64/64 | 0/64 | en-US |
| ja-JP | 5,274 | 5,274 | 64/64 | 0/64 | en-US |
| ko-KR | 5,274 | 5,274 | 64/64 | 0/64 | en-US |
| de-DE | 5,274 | 5,274 | 63/64 | 0/64 | en-US |
| fr-FR | 5,274 | 5,274 | 64/64 | 0/64 | en-US |
| es-ES | 5,274 | 5,274 | 64/64 | 0/64 | en-US |
| pt-BR | 5,274 | 5,274 | 63/64 | 0/64 | en-US |
| ar-SA | 5,274 | 5,274 | 63/64 | 0/64 | en-US |

The Office languages with 63 installed exports lack the `@univerjs-pro/docs-sdt-ui` locale entry. An installed export alone establishes neither that the editor loads it nor that its strings are translated. The other eight languages still need their workspace translations, an editor integration, review of the rendered states and applicable font and direction evidence. Arabic requires testing with genuine Arabic content, including shaping and plural forms. See [the globalization requirements](../requirements-globalization.md) and [language baseline decision](../decisions/0009-globalization-baseline.md).

## Reproduce the inventory

Run `pnpm exec playwright test tests/release-languages.spec.ts` in the checked-out release. The test attaches a JSON breakdown by language and module, including ICU argument errors, direction, and missing upstream SDK exports. It compares the application's own language declaration with the exact local catalogs, the pinned package exports, and Office's normal choice of locale. It runs without a signed-in account, organization overrides, or external service credentials.

At the measured revision those source dictionaries cover workspace (634), Admin (697), Flows (575), Calendar (209), Chat (353), Copilot (381), Drive (308), Identity (677), Localization (82), Mail (313), Meet (183), Models (246), Notifications (48), Office (104), Organization (133) and Sites (331). Contacts registers an empty source dictionary. This scope counts each ID once per module and omits English embedded in menus and manifest entries, server notifications and the command line. The existing [Chinese browser sweep](../../tests/languages.spec.ts) checks rendered labels including the Office menus. The [language-pack tests](../../tests/language-packs.spec.ts) cover organization-managed packs separately.

The release team's linguistic review, offline font evidence, state-by-state layouts, and the other G10 release scenarios continue under [issue 26](https://github.com/dream-num/open-workspace/issues/26). Only English and Simplified Chinese are currently offered as complete interface languages.
