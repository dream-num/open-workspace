# Globalization: languages, formats, time zones and regions

Status: design, written on 2026-11-20. Of it, only what "Today" in section 12 says is built.

This places the globalization requirements, [requirements-globalization.md](../requirements-globalization.md) (`GLB-001` to `GLB-060`, scenarios `GAT-01` to `GAT-32`), on the platform, with the owner's adjustments in [decision 0009](../decisions/0009-globalization-baseline.md). The requirements say what has to hold; this says which part does it, what it relies on and in which package it is built.

## 1. Four things kept apart

GLB-001 is the rule everything else follows: four settings that are often confused are kept apart, and none is guessed from another, from an address or from an e-mail domain.

| Setting | Is | Decides | Never decides |
| --- | --- | --- | --- |
| Interface language (`uiLocale`) | A BCP 47 tag from the supported list | The language of menus, messages, mail and notifications; plural and select forms | Number or date formats, data, permissions |
| Format region (`formatLocale`) | A BCP 47 tag the format runtime supports. Univer calls it `region` | How numbers, dates, currencies, lists and names are shown; the week and the hour cycle unless set apart | The language, stored values, a document's own settings |
| Time zone (`timeZone`) | An IANA zone | How instants are shown to this person; the default zone of what they create | Times already stored, a meeting's own zone, a schedule |
| Deployment region (`deploymentRegion`) | A region id the operator registered | Where data is stored and processed, where it may go | Any of the three above |

A document, an event, a site or a scheduled task keeps its own settings, fixed when it is made (GLB-015). Changing what a person sees never changes what is stored (GLB-006).

## 2. Languages

**Supported.** Univer's `LocaleType`: 19 languages in 1.5.2 (en-US, zh-CN, zh-TW, zh-HK, ja-JP, ko-KR, fr-FR, de-DE, es-ES, ca-ES, it-IT, pt-BR, ru-RU, pl-PL, sk-SK, id-ID, vi-VN, ar-SA, fa-IR). The list follows Univer's: one language is added in both or in neither, so that a workspace page and the editor inside it never speak two languages. A deployment narrows the list with `WORKSPACE_I18N_SUPPORTED_UI_LOCALES`.

**How complete.** Each module states, per language, `complete`, `partial` or `fallback` (GLB-024). `complete` needs a review by a person; a machine translation is a draft. English and Simplified Chinese come first and complete. The other 17 are in place from the start, marked `fallback` and showing English, and are left out of the language menus until their texts are finalized, all 17 at once. The interface shows the state where a language is chosen, so a partial language is never presented as finished.

**Falling back.** Per message, along a chain that keeps the script: zh-HK falls back to zh-TW before English, never to zh-CN. A missing message is recorded; a message whose placeholders do not match is refused when the pack is published, not patched at run time (GLB-021).

**Format regions** are not limited to the 19: any tag the runtime's `Intl` supports is accepted, and the support matrix says which. Univer's `region` takes only its own 19, so the workspace hands it the nearest it has, by language and then by region, and the resolution trace says so (GLB-007).

## 3. Settings and who changes them

The four settings and the details under them (calendar, numbering system, hour cycle, first day of the week) are configuration definitions of the configuration service of W6 ([architecture, section 12](../architecture.md#12-configuration-environment-and-admin)), not a table of their own (GLB-017). Each field is resolved on its own (GLB-013):

| Layer | Set by | Can |
| --- | --- | --- |
| Product default | The code | en-US, en-US, UTC |
| Deployment | `WORKSPACE_` variables, read once at start | Defaults, the supported list, the fallback language; hard limits nobody below can widen |
| Organization | Its administrator, in Admin | Defaults for its members; which languages members may choose; a lock on any field, with a reason |
| Installation | An administrator, for one module where the module declares it | A module's own default, such as a site's languages |
| Person | The person, in Settings | Their own value of every field the organization left open; "follow this device's time zone" as a mode they turn on |

Admin shows, for every field, the value, whether it is inherited and from where, the lock and its reason, the expected version and whether every process has applied it (GLB-016). Resetting removes a layer's value; it does not write the inherited one.

**What an administrator configures.** In the organization's Admin: the default interface language, format region and time zone; the languages members may choose; locks; translation overrides and a glossary (GLB-023); business calendars, with the calendar module (GLB-033). In the deployment's Admin: the supported languages, the fallback language, how language packs are provided, the font provider and the deployment region; residency policies (section 10). Writing any of these is an administrative capability, not offered over MCP unless an administrator opens it (GLB-016, ADM-06).

**Before signing in** the page negotiates the language from the browser within the supported list. On first sign-in the browser's language and time zone are offered as the starting values; after that the saved settings win, and travelling or a new device changes nothing unless the person turned on "follow this device" (GLB-014).

**Deployment settings**, following [decision 0003](../decisions/0003-requirements-baseline.md):

| Variable | Example | Is |
| --- | --- | --- |
| `WORKSPACE_I18N_DEFAULT_UI_LOCALE` | `en-US` | The deployment's default interface language |
| `WORKSPACE_I18N_DEFAULT_FORMAT_LOCALE` | `en-US` | The deployment's default format region |
| `WORKSPACE_I18N_FALLBACK_UI_LOCALE` | `en-US` | The last language of every fallback chain; its packs must be complete |
| `WORKSPACE_I18N_SUPPORTED_UI_LOCALES` | `en-US,zh-CN,ja-JP` | The languages this deployment offers; without it all that have packs |
| `WORKSPACE_TIME_DEFAULT_ZONE` | `UTC` | The time zone of a new person or resource when nothing else gives one |
| `WORKSPACE_I18N_CATALOG_MODE` | `bundled` | `bundled`: the packs built with the release; `managed`: packs an administrator publishes |
| `WORKSPACE_FONTS_PROVIDER` | `bundled` | Which registered font provider serves fonts |
| `WORKSPACE_REGION_ID` | `local-primary` | The region this deployment runs in |

An unknown tag, an empty list, a time zone that does not exist or a fallback language without complete packs stops the server at start with the reason (GLB-018). The processes run with `TZ=UTC`; every computation that needs a zone is given one.

## 4. The context and how it travels

What the layers resolve to is a `LocalizationContext` (GLB-008): the interface language, format region, time zone, calendar, numbering system, hour cycle, first day of the week, minimal days of the first week, direction, and the versions of the configuration and the packs it was resolved from. It is immutable and travels in the `ExecutionContext` of every request, session and task, never in a service. A task stores the context it was started with and checks permission and residency again when it resumes (GLB-052).

Programs see machine values (GLB-012): ids, error codes, numbers without grouping, instants in UTC, dates and local times as their own types. A display value may come along; nothing is decided from it.

**Into the SDKs.** The workspace resolves once and hands each SDK what it takes:

| Workspace | Univer | Meet client | Others |
| --- | --- | --- | --- |
| Interface language | `locale`, with the language packs of that one language, loaded when an editor opens | The interface language | Mail and notification templates, the CLI's `--locale` |
| Format region | `region`, given when the editor is created and changed with `setRegion`. A document's own `locale` stays in force for its number formats | Dates and times shown | Exports, the CLI's `--format-locale` |
| Direction | `direction`, for Univer's interface today and for its content once Univer renders right to left (section 11) | The page's `dir` | Generated HTML, PDF |
| Time zone | The workbook's calculation time zone and the clock, once Univer takes them (section 11); the calendar view of a smart table takes `timeZone` already | The meeting's zone, and the participant's own for display | Schedules, notifications, the CLI's `--time-zone` |

## 5. Messages

**Today** (G3.1) the page's texts are messages with ids, in ICU MessageFormat, formatted by `platform/intl`. Each module registers a catalog per language in its manifest: the workspace's in `platform/client-core/src/i18n`, Drive's and the editors' in their clients, English among them, so the first script carries ids and not a second copy of the texts. A language's catalogs, and the formatter, load before the first frame; an editor's menu catalog loads with the first editor. Counts are plurals in the message's language, and a noun is passed in two forms, `noun` and `lowerNoun`, so that each language picks its own. Texts whose English is kept in code (an app's name, a kind of file, a template and its content, a menu entry) are translated under ids derived from where they are: `<namespace>.app.<id>.name`, `.kind.<kind>.label`, `.template.<kind>.<id>.name`, `.menu.<entry id>`; names and numbers that read the same in every language are marked `literal`. An editor declares every text of its menus and toolbar when it opens, so `missingMessages` knows a language's gaps before anyone opens a menu. English and Simplified Chinese are complete; the other 17 show English. `pnpm check` refuses an id in no catalog, an unused message and words shown without an id; the catalogs' unit tests compare each translation's arguments with its source; [tests/languages.spec.ts](../../tests/languages.spec.ts) opens Drive, every app's home and every editor in Chinese and finds nothing missing. Univer gets its own packs for English and Chinese. Server messages for model availability, Chat summaries and approval summaries use each module's ICU catalogs through `moduleMessages`. The server selects the caller's language per request. Clients can show the reason directly and refresh it after a language change. Programs branch on the stable availability state or error code. Other server diagnostics still use their original text.

Use `displayDate` for instants in the reader's zone and `activityCalendar` for filters bounded by local midnights. Preserve explicit event zones and plain dates. Use `displayMoney` in a client and `formatMoney` on the server with the amount's original currency code. The format locale determines placement and separators. Currency minor units apply unless a price requires a specific precision. No exchange rate is applied.

**Target.** A message has a semantic id in its module's namespace (`drive.file.trash.confirm`), an English default, a description for translators and ICU MessageFormat syntax, run by FormatJS `intl-messageformat` and parsed into an AST when the pack is built. The plural and select rules follow the message's language; numbers and dates inside it follow the format region. Rich text maps only to registered components; a pack cannot carry HTML or script. A module ships a catalog per language, loaded when it is first needed; the server, mail templates and the CLI use the same catalogs. Univer's own texts stay in Univer's packs and are not translated twice (GLB-009).

**Moving to it** touched every file with a visible text, so it was done in one step before the work was divided (G3.1). The extraction check now fails a build that adds a text without an id.

## 6. Time, calendars and meetings

**Types.** Instant, plain date, plain time, local date-time and zoned schedule are different types with different schemas (GLB-027). `platform/intl` gives Temporal's semantics through one adapter: native where the runtime has it, a published polyfill where it does not, both run against the same tests. `Date` parsing is not used for business input.

**Meetings and events** follow the owner's emphasis: the time zone is one resolved setting, and a meeting keeps its own.

- An event or meeting stores its local start and end, its IANA zone, its recurrence (RRULE with exceptions), its policy for local times that do not exist or happen twice, and the instant that results now (GLB-028, GLB-030, GLB-031).
- Its zone is the organizer's effective time zone when it is made, unless they choose another. Changing a person's time zone later moves nothing.
- Each participant sees the time in their own zone, with the meeting's zone named when it differs; invitations and reminders are rendered per recipient (GLB-025).
- Joining a meeting is tied to the event and its instant. Recording time, caption language, transcription language and interface language are four separate fields (GLB-050).
- All-day events and birthdays are plain dates and never pass through midnight in some zone (GLB-029).

**Schedules** of automation store the local time, zone, recurrence, the business calendar they use and the version of each; a run is identified by its task and its planned occurrence, so retries, a change of daylight saving time and recovery do not run it twice (GLB-032). **Business calendars** (working days, hours, holidays with their source, the organization's exceptions) belong to the calendar module and are referred to by version (GLB-033). The time zone database used by the server, a Rust worker and exports is recorded; when it changes, past instants stay and future local intentions are worked out again (GLB-034).

## 7. Office, data and exchange

Office's contracts hold `DocumentLocaleSettings`: content language, per paragraph where needed; calculation locale; calculation time zone; date system. They are set when a document is made, from its creator's context, and changed only by an authorized command (GLB-035, GLB-036). Viewing in another language or zone changes none of them. Values, formats and formulas stay apart; a display language never re-parses a cell (GLB-037). Importing CSV, TSV or pasted text shows a preview with the encoding, delimiters, decimal and date conventions it assumed, and keeps the person's choice (GLB-038). Money keeps its currency code and precision, units their unit; conversion is an explicit operation with its rate and source (GLB-039). XLSX keeps its 1900 or 1904 date system (GLB-041). An export records the document version, locale, time zone, template and font versions it used.

## 8. Text, fonts and direction

Fonts for Latin, Chinese, Japanese, Korean and Arabic scripts ship with the deployment and are served by the registered provider; nothing comes from a public font service, and each font's license travels with the dependency list (GLB-043). The workspace's own pages use logical CSS properties and `dir`; mixed text such as file names is isolated (GLB-044). Inputs respect IME composition, and lengths count graphemes (GLB-045). Sorting uses a stated collation; a page cursor is bound to it and invalid once it changes (GLB-047). Search keeps the original text and adds derived indexes per content language, and filters by permission before anything is shown or given to a model (GLB-048).

## 9. Modules

Each module brings a message catalog per language, its setting definitions, its domain settings where it has them, and the abilities of its providers (GLB-011, GLB-054). Chat orders messages by server instants (GLB-049); Mail keeps a message's own date and language; Contacts keep names, phone numbers and addresses in international structures. Copilot's context carries the localization context and the clock, and turns "next Monday" into a typed date with the task's zone, week rule and business calendar, asking when it matters (GLB-051). A site declares its languages and routing; a visitor's language is negotiated within them and does not depend on the author's (GLB-053).

## 10. Regions and residency

`modules/region` keeps the regions the operator registered, which region an organization belongs to, and residency policies that say separately where data may be stored, where it may be processed and where it may be sent (GLB-055, GLB-056). The API, queues, the worker, search, exports and outside connections check before they handle protected data (GLB-057). Moving an organization to another region is a process with a check, a plan, a cut-over and the handling of old copies; changing a language or a time zone never moves data (GLB-058). A deployment on one machine or a NAS is `local-primary` and needs nothing more.

## 11. What comes from Univer

Two abilities are Univer's to add, and the owner of the project confirmed on 2026-11-20 that Univer will add them. The workspace is designed as if they were there and does not build anything around their absence:

| Univer adds | For | The workspace's part |
| --- | --- | --- |
| A calculation time zone per workbook, and a clock the host can inject for `NOW()`, `TODAY()` and date parsing | GLB-036, GAT-19: the same result in the browser, on the server, for an agent and in the CLI | Store `calculationTimeZone` in the workbook's settings from the start, and hand it and `IClock` to Univer |
| Right-to-left text in the rendering layer of documents, sheets and slides | GLB-044, GAT-23 | Pass `direction` and each paragraph's or cell's direction through |

Univer 1.5.2 had neither, and 1.6.0, the release in use since, has neither yet: `NOW()` follows the runtime's zone and content renders left to right. G6 keeps the calculation time zone per document from the start and shows both as disabled with the reason ([modules/office/DESIGN.md](../../modules/office/DESIGN.md#open)); it hands them to the Univer release that has them.

## 12. Parts, packages and today

| Part | Holds | Packages |
| --- | --- | --- |
| [`platform/core`](../../platform/core/README.md) | `LocaleTag`, `TimeZoneId`, `LocalizationPreferences`, `LocalizationContext` and the time types, each with a schema; the context in `ExecutionContext` | G1 |
| [`platform/intl`](../../platform/intl/README.md) | New. Messages, negotiation and fallback, formatting, the Temporal adapter and `IClock`, graphemes, segmentation and collation; on both sides, without a UI framework | G1, G3, G4, G5 |
| [`modules/localization`](../../modules/localization/README.md) | New. The setting definitions and their resolution, the context for requests and tasks, catalogs and overrides with validation and publishing, the `localization.*` capabilities, Settings and Admin pages | G2, G3 |
| [`modules/region`](../../modules/region/README.md) | New. Regions, an organization's region, residency policies, the checks before processing, moving an organization | G9 |
| [`modules/admin`](../../modules/admin/README.md) | The pages that the two modules above contribute | G2 |
| [`platform/client-core`](../../platform/client-core/README.md) | The moved texts, direction, fonts, IME and grapheme handling in its components | G3, G5 |
| [`modules/office`](../../modules/office/README.md) | `DocumentLocaleSettings`, the mapping to Univer's `locale`, `region` and `direction`, imports and exports | G6 |
| [`modules/calendar`](../../modules/calendar/README.md), [`modules/meet`](../../modules/meet/README.md), [`modules/chat`](../../modules/chat/README.md), [`modules/mail`](../../modules/mail/README.md), [`modules/contacts`](../../modules/contacts/README.md) | Their time and name semantics, business calendars, notifications per recipient | G7 |
| [`modules/automation`](../../modules/automation/README.md) | Zoned schedules | G4 |
| [`modules/copilot`](../../modules/copilot/README.md), [`modules/sites`](../../modules/sites/README.md) | Time in natural language, the languages of a site | G8 |

The packages and their order are in the [roadmap](../roadmap.md#globalization).

**Today.** The G1 contracts and Intl runtime provide tags, formats and language negotiation. G2 resolves field by field through the configuration service, with versioned overrides, locks and an explanation. The server passes the result to capabilities and keeps it with queued tasks. The personal page applies the signed-in preferences and uses the device zone for display when enabled. The organization and deployment pages use Admin's configuration capabilities. English and Simplified Chinese ship with complete page catalogs (G3.1). The editor receives its interface language. Time is built on the server (G4): `platform/intl` has the five kinds of time, a clock and zone rules that are passed, the policies for skipped and repeated local times, recurrence by local intent, iCalendar and working days; the calendar module answers time for programs and keeps business calendars with versions; a flow starts on a schedule in a named zone, one run per planned occurrence, and a change of the time zone rules is worked out again when the server starts. The adapter is the platform's own on `Intl`, since no runtime in use has Temporal. Events and meetings stored on these types come with L1 and G7. Text is built for the workspace's own pages and for Drive (G5): `platform/intl` counts and cuts in graphemes, orders by a collation that names its locale and the release of its data, binds page cursors to that order, searches a text by the rules of its own language over a derived index, and chooses fonts per script from a deployment's manifest; the client core isolates names, waits for a composition to end, names sides logically in its stylesheets and puts the script fonts behind the interface pack's; Drive's `drive.file.search` pages the caller's own view of the catalog in a stated order. No font for Chinese, Japanese, Korean or Arabic ships yet, the font provider of the server is not built, and no right-to-left language is offered. Office in every locale is built on the server and in the editors (G6): a document keeps its own content language, calculation locale and zone, fixed from its owner's settings and changed only by an authorized, versioned command; a workbook's date system is its own and survives XLSX; CSV and TSV are imported with a preview that says where each choice came from and asks what the file leaves open; each export keeps the context it was made with; Univer gets the format region as `region` and the interface's direction. The calculation zone and clock, right-to-left content and a PDF writer for sheets and documents on the server wait for Univer. Copilot and Sites are built (G8): a Copilot run fixes, when it starts, the clock's instant, the zone, the week rule, a business calendar the task names and the context's version, reads the times its prompt names in English and Chinese into typed values under them, keeps both readings of words people read two ways and holds every change until the person says which; a run taken up later keeps that frame and is decided by what its person may do then. A Site declares its languages, a default and how a language's pages are found; each visitor gets one of them by their choice, settings or browser, never the author's, with the page marked with its language and direction, and bound values travel typed by the workbook's own date system. The managed catalogs and regions follow in their own packages.
