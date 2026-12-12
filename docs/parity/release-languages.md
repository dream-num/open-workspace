# Private release language qualification

GAT-03 covers the first ten interface languages in GLB-004, module by module. Decision 0009 sets the full release target at nineteen languages. Its release decision also requires human review, font and layout checks, and real operating states. This report measures which message entries and editor packs are shipped. The numbers are from the private qualification of main `b373abf4`. No package, language pack or container was published.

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

The Office languages with 63 installed exports lack the `@univerjs-pro/docs-sdt-ui` locale entry. An installed export alone establishes neither that the editor loads it nor that its strings are translated. At that revision the other eight languages still needed their workspace translations, an editor integration, review of the rendered states and applicable font and direction evidence. Arabic requires testing with genuine Arabic content, including shaping and plural forms. See [the globalization requirements](../requirements-globalization.md) and [language baseline decision](../decisions/0009-globalization-baseline.md).

## Native editor follow-up

Office selects each of the first ten requested languages. Seven have all 64 native exports. German, Brazilian Portuguese and Arabic use every one of their 63 available exports across Sheets, Docs, Slides, Base, Board, PDF and collaboration. Their structured-field controls in Docs load the corresponding English dictionary. At `46d920ad`, all eight languages beyond English and Simplified Chinese fell back for 5,274 registered application messages. Only English and Simplified Chinese are offered as complete languages in the workspace picker.

The installed desktop browser mounted each of the ten Sheets languages and the Italian fallback, then right-clicked a cell and read the localized Copy command. In Arabic it checked the actual menu’s RTL direction, glyph order and viewport bounds. Three more mounted Docs readers showed their own toolbar language and the English Content Control label. Their network traces identified one off-language entry per document, the structured-field dictionary. The application’s module-level translations, human review, remaining RTL states and fonts still require qualification. [Desktop measurements](../ui/editor.md#native-editor-language-downloads)

## Other nine languages in the current release decision

The same qualification at `2c55e745` covers all nineteen declared languages. Each of the nine below falls back to English for all 5,274 registered workspace IDs, and its Office mount selects English. The three first-cohort SDK exceptions above and the four listed below lack the same structured-document-tag translation. The other native exports are present in the installed SDK.

| Requested language | Installed native locale exports | Missing upstream locale entry |
| --- | ---: | --- |
| zh-HK | 63/64 | `@univerjs-pro/docs-sdt-ui/locale/zh-HK` |
| ca-ES | 64/64 | None |
| it-IT | 63/64 | `@univerjs-pro/docs-sdt-ui/locale/it-IT` |
| ru-RU | 64/64 | None |
| pl-PL | 63/64 | `@univerjs-pro/docs-sdt-ui/locale/pl-PL` |
| sk-SK | 64/64 | None |
| id-ID | 63/64 | `@univerjs-pro/docs-sdt-ui/locale/id-ID` |
| vi-VN | 64/64 | None |
| fa-IR | 64/64 | None |

Both Arabic and Persian declare a right-to-left interface. The inventory asserts those declarations; native shaping, layout, font and reader review require separate qualification.

## Offline fonts and reconnection

On 2026-11-29 the production Drive list showed five synthetic file names in desktop Chrome 158.0.8127.38 at 1440 × 900 on macOS 26.5.1. A same-origin deployment manifest initially returned HTTP 503. Chrome then went offline. While it reported `navigator.onLine` as false, DevTools reported the system fonts and glyph counts below for the five visible name elements. The two sampled characters in each row produced distinct pixel masks, each different from the missing-character reference. Both supported workspace databases produced the same results.

| Name in Drive | Script | Platform font and rendered glyphs |
| --- | --- | --- |
| 项目 | Simplified Chinese | PingFang SC (1), Apple SD Gothic Neo (1) |
| 圖書 | Traditional Chinese | Apple SD Gothic Neo (2) |
| かな | Japanese | Apple SD Gothic Neo (2) |
| 한글 | Korean | Apple SD Gothic Neo (2) |
| عمل | Arabic | Geeza Pro (3) |

When the same tab reconnected, it requested the manifest a second time and loaded exactly one same-origin WOFF2 file. This used the Hebrew subset from the already installed Google Sans Variable 5.3.2; the browser locale selected Hebrew for that part of the test. No request went to another origin. The [GAT-32 Drive case](../../tests/text.spec.ts) ran against SQLite in 12.9 seconds and PostgreSQL in 14.2 seconds. It attaches Chrome's glyph report. The result applies to an already open Drive page on this OS and font installation. A fresh offline launch, other operating systems' font sets and language-specific typography require separate evidence.

After the Office Help additions, `38109b9e` counted 5,286 registered application messages. After the first-day integration at `b24b62c1`, the official inventory passed with 5,300 source messages. English and Simplified Chinese cover all 5,300. Each of the other seventeen has 5,300 English fallbacks. Native editor coverage and the initial 5,274-message baseline are recorded above.

## Missing translated assets

GAT-32 also exercises one unavailable Simplified Chinese module catalog on a production desktop. Before the fix, a single HTTP 503 left the embedded page with an empty root although the English source was present. With the fix, opening the editor directly still displayed its host requirement in English. Diagnostics listed the missing workspace text; the Chinese Drive catalog remained available. A signed-in administrator then issued a read-only picker grant to a portal for one file. In the affected browser the portal could select that file and could not see a second file outside the grant. After the deployment served the asset again, the next direct editor visit displayed its Chinese host requirement in the same browser. The [embed test](../../tests/embed.spec.ts) passed in Chrome 158 on SQLite (19.3 seconds) and PostgreSQL (19.8 seconds), at 1440 × 900 with no retries. This covers an unavailable optional translation when its source is available.

## Regional settings after an installed upgrade and rollback

The staged installation drill wrote a reviewed Simplified Chinese organization message and selected a Chinese interface, German formats and the Tokyo time zone for the signed-in owner. It stopped and restarted the installed process, replaced an older local package with the candidate, and then tried a package that exited before it was ready. The service manager restored the healthy candidate. After each change, the public preferences and catalog capabilities returned the original personal values and versions, the published catalog revision, its hash and the Chinese override. The same session could still read its original Drive folder.

On 2026-11-29 the [installed service drill](../../apps/server/verify-service.mjs) passed separately with SQLite and PostgreSQL on macOS, using a temporary service manager, loopback ports and offline local npm archives. The prior archive used the existing administrative first-start fixture and the version label `0.0.0-upgrade-fixture`. The candidate was the private `0.1.0` first-start package. Neither package was published. The [native system-service matrix](https://github.com/dream-num/open-workspace/actions/runs/46189544349) separately exercises upgrades with the actual Windows, macOS, Debian and Fedora service managers.

## Mixed text in a published Site

A desktop visitor opened an internal Site bound to a real sheet and chose Arabic, Persian and English in the Site's language picker. The enclosing workspace kept its own direction. In each right-to-left page the first column moved to the right, while values starting in Latin and Persian retained their own glyph ordering, including the surrounding parentheses and numbers. The browser confirmed the original number, its locale-specific display and the identical downloaded CSV in all three languages. Previously a Latin-first cell inherited the Arabic page's direction. The [browser case](../../tests/sites-languages.spec.ts) passed on SQLite and PostgreSQL.

This covers a Site receiving real right-to-left content. Decision 0009 still requires human review of all seventeen remaining application languages before they become workspace choices. The native Office rendering layer still needs to provide the documented bidirectional content support. Font measurements on this Mac do not establish coverage for other operating systems.

## Input-method confirmation in Chat and Calendar

The [GAT-24 Chat case](../../tests/chat.spec.ts) composes Japanese, Chinese and Korean candidates in the installed desktop Chrome using its input-method protocol. For each script, a final confirming Enter with key code 229 after composition ends keeps the converted text in the draft and preserves a second member’s message history. An ordinary Enter then delivers one message. Before the fix the Japanese confirmation cleared the draft and posted it to the room. The production client passed this sequence on SQLite (1.1 seconds) and PostgreSQL (1.2 seconds), at 1440 × 900. This exercises Chromium’s composition events. Operating-system input methods and other browser engines need separate qualification.

The [Calendar input-method cases](../../tests/calendar-composition.spec.ts) check both selections of people and three task fields. The organizer’s guest field and calendar search keep a directory name until a second, ordinary Enter. A list name, Japanese task title and child step also stay in the field until that Enter. The test reads the stored lists and tasks before and after each action. The pre-fix organizer and task title cases both cleared the field on the confirming key. The two flows passed in the production desktop browser on SQLite and PostgreSQL at 1440 × 900, with the same Chromium input-event scope as Chat.

## Reproduce the inventory

Run `pnpm exec playwright test tests/release-languages.spec.ts` in the checked-out release. The test attaches a JSON breakdown by language and module, including ICU argument errors, direction, and missing upstream SDK exports. It compares the application's own language declaration with the exact local catalogs, the pinned package exports, and Office's normal choice of locale. It runs without a signed-in account, organization overrides, or external service credentials.

At the measured revision those source dictionaries cover workspace (634), Admin (697), Flows (575), Calendar (209), Chat (353), Copilot (381), Drive (308), Identity (677), Localization (82), Mail (313), Meet (183), Models (246), Notifications (48), Office (104), Organization (133) and Sites (331). Contacts registers an empty source dictionary. This scope counts each ID once per module and omits English embedded in menus and manifest entries, server notifications and the command line. The existing [Chinese browser sweep](../../tests/languages.spec.ts) checks rendered labels including the Office menus. The [language-pack tests](../../tests/language-packs.spec.ts) cover organization-managed packs separately.

The release team's linguistic review, font coverage on other systems, state-by-state layouts and the other G10 release scenarios continue under [issue 26](https://github.com/dream-num/open-workspace/issues/26). Only English and Simplified Chinese are currently offered as complete interface languages.

## Application catalogs and the first-run installer at the private release candidate

On 2026-11-29 the inventory at `2a5c168b` found 5,656 registered English-source messages. Both English and Simplified Chinese cover all 5,656. For each of the other seventeen workspace languages, all 5,656 messages fall back to English. The counts below cover the registered application dictionaries. The native Office pack counts and their three upstream exceptions remain as recorded above.

| Namespace | Source IDs | Namespace | Source IDs | Namespace | Source IDs |
| --- | ---: | --- | ---: | --- | ---: |
| Admin | 698 | Drive | 309 | Notifications | 48 |
| Flows | 596 | Identity | 677 | Office | 116 |
| Calendar | 273 | Localization | 82 | Organization | 133 |
| Chat | 432 | Mail | 401 | Sites | 331 |
| Contacts | 0 | Meet | 264 | Workspace | 644 |
| Copilot | 406 | Models | 246 | | |

The first-run installer has separate messages and reads feature labels from module manifests. The terminal showed an English explanation under the Chinese AI models choice until `115e0cd1`. With this correction the Simplified Chinese menu showed seven core feature names and all seventeen optional feature names and explanations in Chinese. The English menu showed the same choices in English. The remaining eight first-cohort message locales (Traditional Chinese, Japanese, Korean, German, French, Spanish, Brazilian Portuguese and Arabic) each used the English menu. Pressing Enter kept the same 24 feature IDs in all ten cases. These checks exercise the interactive choice with a supplied terminal and the repository's real feature catalog. Human linguistic review remains open for the application release. [First-run menu and catalog acceptance](../../tests/release-languages.spec.ts)

### Localized first-run choices

The private installer at `53285dd9` provides all 24 offered feature names and all 17 optional explanations in the ten GAT-03 terminal locales. The eight new translations are drafts awaiting human linguistic review. Source setup and the installed command read the same module-owned feature text. For a locale outside the cohort the package keeps its English fallback. The two planned, unavailable features displayed by the source checkout remain outside this result.

The [terminal and catalog test](../../tests/release-languages.spec.ts) exercises the source checkbox menu and the installed command's first-start logic, including the data-directory question, an invalid selection, the confirmation and stable feature IDs. Its private `release-installer-coverage` attachment groups the actual feature names and descriptions by locale for linguistic review. In a separate packaging drill on macOS, the installed npm command ran in a real terminal for all ten locales and an Italian fallback. Each run showed the seven core names and seventeen optional names and explanations, recovered from an invalid number, toggled Notifications off and on, and saved the same 24 IDs in an isolated data directory. The existing web build was reused because the drill exercised only the terminal. No package was published.

At `7668c020` seven Mail messages brought that namespace to 408 and the registered dictionary to 5,663. With the private Slack controls included (`30f502a1`), the release inventory counted 5,666. English and Simplified Chinese cover all 5,666. The other seventeen workspace languages fall back to English for every registered message. This count excludes feature manifests, terminal prompts and inline menu text. The application language picker, native Office packs and human review requirement remain independent of the installer.

## Calendar invitations in personal mailboxes

GAT-12 runs through the Calendar API and the organization's native `open-workspace-mail` server. For a weekly event at 09:00 London time, the two recipients opened their own inboxes and saw 04:00 in New York in English and 17:00 in Shanghai in Chinese. Each invitation contained an iCalendar REQUEST with the series rule. A cancellation for December 10 contained the original series UID, the London recurrence ID, and no series rule. Each recipient received exactly one invitation and one cancellation. The native recipient case (`apps/api/src/workspace-mail-native.test.ts`) passed on SQLite and PostgreSQL using local accounts.
