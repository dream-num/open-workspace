# Open Workspace internationalization, localization and regionalization: the complete plan

Version: 1.0
Date: 2026-11-20
For: product, architecture, the platform, every business module, the Univer runtime, agents, testing and delivery

Translated from the Chinese original on 2026-11-21 ([decision 0014](decisions/0014-requirements-in-english.md)). The translation changes no requirement. [Decision 0009](decisions/0009-globalization-baseline.md) adjusts parts of this plan for this codebase (among them the interface languages, the `WORKSPACE_` prefix of the variables in 3.1, and the packages, which the roadmap names G1 to G10); those adjustments are not folded into the text below.

This plan covers every capability of this round of discussion: languages and regional formats, time zones and calendars, currencies and units, document settings, input and typesetting, search, notifications, Copilot, Sites, module extension, Admin and ENV, deployment regions, data residency and consistency across runtimes. It is implemented in phases by dependency, and all of it is within the target scope of delivery.

This document accompanies the [Open Workspace architecture requirements](requirements.md) v1.2 and the [supplementary requirements on the global Copilot, the context protocol and Sites](requirements-copilot-sites.md) v1.0. It keeps Node.js, the monorepo, the layered core, DI, module registration, the one API, MCP and automation, Admin and the configuration system. It is a plan for the architecture and its implementation, and does not mean that the features are implemented in code.

There are 60 numbered requirements, 32 acceptance scenarios and 10 work packages. Support for languages and runtime environments is delivered as a versioned matrix; "the architecture can be extended" is never stated as "every language is translated" or "every runtime is compatible".

## 1 Overall decisions

**GLB-001 Four kinds of regional information are modeled independently**
The interface language `uiLocale`, the format conventions `formatLocale`, the time zone `timeZone` and the deployment region `deploymentRegion` are modeled separately. Language and time zone do not decide the deployment region, and the deployment region does not force the interface language; permissions and data residency are never inferred from an IP address, an email domain or the browser's language. i18n is a mechanism of the platform; a locale is a concrete identifier put into that mechanism.

**GLB-002 Preferences, the meaning of resources and policy are handled separately**
Personal display preferences are for the interface; documents, calendars, tasks and business objects keep their own settings; data residency and limits on outside services belong to the deployment's and the organization's policy. The three are resolved separately, and all configuration is never merged by one order of overriding. For every setting its source, version and state of effect can be queried.

**GLB-003 The internationalization foundation covers every installed module**
Office, Drive, Mail, Chat, Contacts, Calendar, Meet, Copilot, Sites, Admin, and the default navigation, sign-in, error pages, notifications and the CLI all use the same public contracts. When a module is missing, its language packs are not loaded; third-party modules use the same contribution mechanism and do not change a central translation branch.

**GLB-004 The first built-in languages and regional formats**
The first target languages are en-US, zh-CN, zh-TW, ja-JP, ko-KR, de-DE, fr-FR, es-ES, pt-BR and ar-SA, ten in all. ar-SA is for real acceptance of RTL and complex plurals, and support for it can never be claimed through pseudo-localization alone. Other regional formats are offered independently, by what the format runtime can do; "formats supported" does not mean "the interface is completely translated". Later, companies can install language packs; new languages are never added by changing core code. See the [private catalog and editor-pack qualification](parity/release-languages.md) for the measured module and language coverage.

**GLB-005 Everything is delivered in phases**
Three phases organize development as foundation, business integration and complete acceptance, and the last two are not excluded from this scope. Feature switches may control readiness during development; before complete support is declared, the matching translations, fonts, providers and end-to-end verification must be finished.

**GLB-006 Business data is never changed implicitly**
Switching the language, the format preference or the current device's time zone changes only behavior that clearly belongs to display. It never automatically translates users' text, rewrites file names, changes currencies, reinterprets existing cell values, changes the calculation of shared documents, or moves the run time of saved tasks. Changing a business setting goes through that resource's authorized change and version mechanism.

## 2 Architecture and common models

### 2.1 Proposed package boundaries

| Package or module | Responsibility |
|---|---|
| workspace-core | LocaleTag, TimeZoneId, LocalizationPreferences, LocalizationContext, the general description of contributions and the error model |
| localization-runtime | Message formatting, locale negotiation and adapters for formatting dates and numbers, with no dependency on an interface framework |
| localization-server | Resolving configuration, the context of requests and tasks, querying effective values, managing language packs, propagating versions |
| localization-client | The current user's preferences, loading language packs, the interface's direction, state updates and SSR |
| time-runtime | Clock, interfaces for date and time-zone calculation, the adapter for Temporal's semantics, checks of time-zone data |
| text-runtime | Interfaces for word segmentation, grapheme boundaries, sorting, direction and fonts |
| region-contracts and region-server | The catalog of regions, deployment assignment, residency policy and controlled routing of services |
| Each domain's contracts | The regional settings and events of documents, calendars, tasks, sites and other domains |
| Each module's locales | The module's messages, metadata labels, notification templates and the list of language overrides |
| admin and apps | Registered admin pages, ENV, building, deployment and composition at start |

Logical packages are not deployed processes. The region implementation never depends on Office; the localization contracts can be used in the browser, Node.js, workers, the CLI and remote protocols.

**GLB-007 Common types are defined twice: as types and as schemas**
The core provides serializable types and runtime schemas; tags use BCP 47 and time zones IANA identifiers. Input is normalized and validated first, and then checked against what the target runtime and module support; "syntactically valid", "supported by the format engine" and "translated by the module" are returned as separate results. `LocaleTag` expresses differences of language and script; a country code never stands for a language code.

**GLB-008 The resolved context is explicit and immutable**
`LocalizationContext` holds the interface language actually used, the format locale, the time zone, the calendar, the numbering system, the hour cycle, the week rules, the direction, and the versions of the configuration and the language packs. Every request, session or task uses an explicit context; no DI singleton keeps a mutable current user's language. Business interfaces never guess the caller from global process state.

**GLB-009 Document and domain settings stay in the domain contracts**
`DocumentLocaleSettings` is kept by Office's contracts, `CalendarSettings` by Calendar, `ScheduleContext` by Automation and `SiteLocaleSettings` by Sites. The domains reuse the common types, but the core does not import every business model. Office reuses Univer's existing language packs, language switching and engine configuration through an adapter, mapping identifiers and capabilities explicitly; the workspace's core never imports the editor's rendering dependencies, and two sets of engine texts with the same meaning are never maintained. Working days and holidays are referred to by `BusinessCalendarRef`, a separate calendar version, and are not stuffed into every general request.

**GLB-010 Service interfaces are put together by DI**
Public interfaces and tokens such as `ILocalizationService`, `IMessageCatalogRegistry`, `ITimeService`, `IClock`, `ITextService` and `IRegionPolicyService` are defined, following module scopes. Default implementations can be replaced, calls across processes use public protocols, and the Node.js API brings in no editor interface or browser dependency.

**GLB-011 Modules describe their localization contributions and abilities**
`ModuleManifest` declares the message namespace, the contract version, the UI locales supported, the default messages, the content hash of the language packs and the entry that loads them; context, fonts, search and outside providers declare what they actually support. When a module is turned off, its discovery and loading entries are withdrawn, while historical resources and the ability to resolve the historical versions they need are kept.

**GLB-012 Public APIs keep machine semantics**
The API, MCP, the CLI and events use stable identifiers, error codes, typed parameters and explicit date types. Numbers use no regional grouping separators, instants are expressed explicitly in UTC, and dates and local times are expressed by their own types. Translated display values may be attached, but they never replace the original values and are never inputs to business conditions or permission decisions.

### 2.2 Draft types

The shape of the contracts; TypeScript aliases do not replace validation at runtime.

```ts
type LocaleTag = string;
type TimeZoneId = string;
type WeekDay = 1 | 2 | 3 | 4 | 5 | 6 | 7; // Monday = 1
type HourCycle = 'h11' | 'h12' | 'h23' | 'h24';

interface LocalizationPreferences {
  uiLocale?: LocaleTag;
  formatLocale?: LocaleTag;
  timeZone?: TimeZoneId;
  calendar?: string;
  numberingSystem?: string;
  hourCycle?: HourCycle;
  firstDayOfWeek?: WeekDay;
  minimalDaysInFirstWeek?: number;
}

interface LocalizationContext {
  schemaVersion: 1;
  uiLocale: LocaleTag;
  formatLocale: LocaleTag;
  timeZone: TimeZoneId;
  calendar: string;
  numberingSystem: string;
  hourCycle: HourCycle;
  firstDayOfWeek: WeekDay;
  minimalDaysInFirstWeek: number;
  direction: 'ltr' | 'rtl';
  configRevision: string;
  catalogRevision: string;
}

interface ResolutionTrace {
  field: string;
  requestedValue?: unknown;
  effectiveValue: unknown;
  source: string;
  locked: boolean;
  fallbackReason?: string;
}

interface MessageDescriptor {
  id: string; // e.g. chat.message.delete.confirm
  params?: Record<string, string | number | boolean>;
}
```

`LocalizationContext` is the result of resolution; only the `LocalizationPreferences` a user explicitly overrode are saved. Money, rich text and date parameters are expressed by an extended schema of typed parameters; arbitrary objects are never simply turned into strings.

## 3 Configuration, Admin and ENV

**GLB-013 Personal settings are resolved field by field**
Display preferences that may be changed are resolved key by key in the order: the user's explicit setting in the current organization > the installation's default (only for items it declares) > the organization's default > the deployment's default > the product's default. An inherited state differs from an explicitly set value; resetting means removing that layer's override. A user may explicitly copy a group of preferences to the allowed settings of their other organizations, but can never use that to change items another organization locked. The calendar, numbering system and week rules not specified are derived from the final `formatLocale`, and then their explicit overrides are applied, so that old values of unknown origin are not kept after a locale changes.

**GLB-014 The browser and the device only initialize, under control**
The interface before sign-in may choose a supported language by legitimate language negotiation; a first set-up flow may prefill from the browser's and the system's time zone. After sign-in the saved preferences are used, and travel, a change of device or a server migration never silently overrides them. Following the device's time zone automatically is saved as a mode the user can see, affects only personal display, and never changes documents or tasks by itself.

**GLB-015 Resource defaults are fixed when the resource is created**
New documents, calendars, sites and tasks get their initial business configuration from their own creation parameters and defaults, written into the resource's version. Later changes of the organization's defaults affect only new resources; updating existing resources needs an explicit, authorized command. The current viewer's `uiLocale` and `formatLocale` never override the calculation, parsing and export rules a shared resource has saved.

**GLB-016 Management permissions and the composition of policies**
A person changes their own allowed items; organization administrators manage the organization's defaults, language-pack overrides, business calendars and the regional policies allowed; deployment administrators manage runtimes and service regions. Hard constraints are composed by intersection or upper limit and are never opened up by a personal preference. Admin shows the set value, the inherited value, the final source, the reason for a lock, the expected version and the state actually applied.

**GLB-017 Changes of settings are versioned and propagated reliably**
Saving configuration uses an expected version and an atomic change set, and records a redacted difference and the audit. `localization.preferences.changed`, `localization.catalog.published`, `businessCalendar.updated` and `region.policy.changed` are published through the global event catalog; client caches are isolated by organization, version and scope. Display preferences can be applied dynamically; tasks apply ordinary parameters at controlled boundaries, and authorization and residency limits are checked again by the current policy.

**GLB-018 ENV is resolved in one place and is not a user setting**
All of the platform's ENV goes into the EnvLoader and the registered ConfigDefinitions. ENV provides deployment defaults or explicitly locked items, and keys that lower layers may override still follow the main document's rules of resolution. Admin never writes the host's ENV; clients receive only a public allowlist. Configuration of region migration and of the trusted sources of language packs has its own authorization and is not set by ordinary users.

### 3.1 ENV examples

These are proposed names; the delivery generates `.env.example`, the schema and the deployment documentation with them.

| ENV | Example value | Meaning |
|---|---|---|
| UVW_I18N_DEFAULT_UI_LOCALE | en-US | The deployment's default interface language |
| UVW_I18N_DEFAULT_FORMAT_LOCALE | en-US | The deployment's default format conventions |
| UVW_I18N_FALLBACK_UI_LOCALE | en-US | The final fallback language of messages, which must be complete |
| UVW_I18N_SUPPORTED_UI_LOCALES | A JSON array of strings | The interface languages this deployment may load |
| UVW_TIME_DEFAULT_ZONE | UTC | The deployment's fallback time zone for new users or new resources |
| UVW_I18N_CATALOG_MODE | bundled | bundled or managed: how trusted language packs are provided |
| UVW_FONTS_PROVIDER | bundled | Uses a registered font provider and accepts no arbitrary script |
| UVW_REGION_ID | local-primary | The controlled id of the real deployment's region |

The list of supported languages must match the language packs deployed. Unknown identifiers, an empty list, an invalid time zone and the absence of a complete fallback pack are reported at start or when the module checks its readiness; writing a language into the configuration never claims it is translated. The runtime's TZ may be set to UTC as the process default, but business code must pass time zones explicitly.

## 4 Messages, language packs and the translation workflow

**GLB-019 Stable semantic ids and parameterized messages**
Messages use module namespaces and stable semantic ids, and support parameters, plurals, selection, and date and number parameters; whole sentences are never built by joining translated fragments, and the English sentence is never the only key across modules. Configuration titles, buttons, navigation, help, accessible names, errors, mail subjects and notification bodies are all extracted.

**GLB-020 One message syntax and one implementation**
Messages compatible with ICU MessageFormat are preferred, with FormatJS `intl-messageformat` as the default JavaScript implementation, parsed at build time into a controlled AST. The exact version of the message format is declared, and complex plurals such as Arabic's are supported. Plurals and grammatical selection use the message's actual language, while numbers, amounts and dates follow the explicit `formatLocale`, time zone and the domain's format rules, through one formatting adapter or typed parameters; the two kinds of locale are never merged into one constructor argument by default. Rich text maps only to registered safe components; a translation pack can never inject arbitrary HTML, scripts, event handlers or business callbacks.

**GLB-021 Explicit language negotiation and fallback chains**
Language tags are normalized first, and then the best-matching pack is chosen within what the module supports; differences of script are kept, and a request for Traditional Chinese is never silently treated as translated by Simplified. Fallback chains are kept by configuration, for example zh-Hant-HK → zh-Hant → zh-TW → en-US. A single message may fall back, but the missing information must be recorded; when placeholders are incompatible, the language pack is refused at publishing, and broken sentences are never pieced together at runtime.

**GLB-022 Language packs are versioned contributions**
Each pack is bound to a module, a message contract version, a locale, a content hash and a release version. Browsers load lazily by module and language, and the server and the CLI can use the same message definitions. Concurrent loading, switching languages and uninstalling modules never let an old request override a new language; cache keys include the actual content version, and atomic switching and controlled rollback are supported.

**GLB-023 A company's translations and brand overrides**
Organizations can keep glossaries and message overrides, in the order: the organization's published overrides > the module's pack for the language > the configured fallback. Override packs pass the same checks of syntax, parameters and versions, affect only product texts declared as overridable, and never change API identifiers, permission actions or security policies. Original error codes and configuration field ids are always kept.

**GLB-024 The translation workflow can be traced**
The workflow is: extracting default messages, producing differences, translating, checking terms, human review, checks at build, publishing and rollback. Machine translation is a draft, and officially supported languages must be reviewed. A module upgrade marks added, changed and deprecated messages; old translations not yet checked are never marked as complete support. The state of support can be shown as complete, partial or fallback.

**GLB-025 Notifications are rendered per recipient**
The platform stores semantic events and parameters, and renders mail, pushes and in-app notifications in each recipient's current language, display time zone and template version when sending. The event's original instant and business time zone are kept; the same meeting can show each recipient their own time, with the original time zone noted. Template retries keep the same business idempotency id, and a change of language never sends twice. Content that was sent is told apart from in-app content that can be rendered again.

**GLB-026 Interface, SSR and machine output agree**
SSR passes the resolved context and the language-pack version to the client, so that the first render does not differ in language, time or direction. Switching languages on the client loses no unsubmitted forms, drafts, editor selections or collaboration state. Logs record stable error codes and typed parameters; the CLI supports explicit locale and timeZone and a stable JSON mode, and machine output never changes with the terminal's language.

## 5 Time, calendars and automation

**GLB-027 Five kinds of time are modeled separately**
`Instant` is a point in time that happened or is fixed; `PlainDate` is a date; `PlainTime` is a local wall-clock time; `LocalDateTime` is a local date and time not yet bound to a time zone; `ZonedSchedule` is a local time, a time zone and a recurrence rule. Fields declare their type in the schema; mixing all cases into one string without meaning is forbidden. The wire and storage form of main business dates is the ISO Gregorian calendar; input in other calendars is converted explicitly, keeping the source information needed.

**GLB-028 Instants and their source time zones are saved separately**
Chat messages, audit records, save times and the like use UTC instants. Schedules, appointments and future local times a user enters keep the IANA time zone and the original local intent, and where needed also the instant currently resolved. Participants may see them in their own time zones; the time zone of the server, the browser or the database host never changes what they mean. Exports and the API never send an instant without stating its time zone.

**GLB-029 All-day dates never go through a conversion at midnight**
Birthdays, contract dates and all-day events use `PlainDate`; opened in another region, they stay the same day. The end date of an all-day event uses an explicit exclusive boundary and follows iCalendar's exchange semantics. Showing a date in some calendar changes only its representation, and a date string is never taken as midnight UTC on its own initiative.

**GLB-030 Ambiguities of daylight saving time are handled explicitly**
When a user's zoned appointment falls on a local time that does not exist or occurs twice, the reason is shown and a valid intent must be chosen. Automation by default uses `skip` for a skipped local time and `earlier` for a repeated one; a task may choose `shiftForward` or `later` explicitly, and the policy is saved. iCalendar import and export follow RFC 5545 and the source's semantics; where a conversion cannot keep everything, the difference is shown, and the imported rules are never silently replaced by local scheduling defaults.

**GLB-031 Recurring schedules expand by their local intent**
"Every week at 9 a.m. in New York" saves the local time, America/New_York and the recurrence rule, never only a fixed UTC period. RRULE, exceptions, single changes, cancellations and explicit scopes of editing a series are supported. Expanded records and outside synchronization keep stable event ids, and a change of time zone never creates duplicates.

**GLB-032 Automation runs with stable semantics**
Each task saves its time zone, its local schedule, the business calendar reference it needs, the version of its recurrence rule and its next run time. The deduplication key is based on the task and the planned occurrence, and covers retries, daylight saving time and recovery from failures; a natural day and 24 hours, and a calendar month and a fixed number of seconds, are told apart. A task's target business time zone does not change when its creator travels. Changing a schedule is protected by versions, and expired occurrences are handled by an explicit policy of cancelling or keeping.

**GLB-033 Working days and holidays can be managed**
`BusinessCalendar` saves the working days of the week, working hours in segments, effective dates, a holiday provider and manual exceptions. Personal working hours, the organization's calendar and resource calendar references are supported, each with the calculations it applies to defined. Public holiday data states its source and version, and companies can override it; local or company-specific shifted working days are never inferred from the country alone. Updating a business calendar shows the tasks and date calculations affected, and existing results are never rewritten in bulk without notice.

**GLB-034 Upgrades of time-zone data can be detected and recalculated**
The tzdb, ICU or equivalent data versions used by the server, the Rust workers and the export environment are fixed and recorded; browsers are never assumed to have exactly the same. After time-zone rules are updated, past instants stay unchanged, the affected occurrences of future local intents are recalculated, a change record is published, and duplicate runs are prevented. Authoritative scheduling and important document calculations run on a controllable server; reproducible audits keep the resolved results and the versions they need, and recording one version number is never claimed to allow automatic replay.

### 5.1 Examples of the time types

| Type | Example on the wire | Used for |
|---|---|---|
| Instant | 2026-11-20T03:00:00.000Z | Message times, audits, confirmed run times |
| PlainDate | 2026-11-20 | Birthdays, all-day dates, contract dates |
| PlainTime | 09:00:00 | Working hours, which need context to become a point in time |
| LocalDateTime | 2026-11-20T09:00:00 | A local date and time whose time zone is not decided yet |
| ZonedSchedule | localStart + IANA zone + recurrence + DST policy | Recurring meetings, scheduled automation |

`ITimeService` uses Temporal's types and its semantics of explicit conversion, with one adapter for native support and for verified compatible implementations. Dependency versions are fixed and tested in the target environments, and no browser or Node.js is required to have the same native support. Formatting times uses Intl first, and `DateTimeFormat` is never mistaken for a parser of arbitrary localized dates.

## 6 Office, data formats and file exchange

**GLB-035 The language of document content is independent of the interface**
Docs, Slides, Sheets and objects related to PDF record the applicable content language, the language of a paragraph or a region and its direction, used for spelling, word segmentation, fonts and accessibility. Unknown content can use a valid identifier for an unknown language; the result of automatic detection has a source and a confidence state, and switching the interface never translates the text by itself. Documents in mixed languages support local settings.

**GLB-036 The context of shared calculation is fixed on the resource**
A workbook saves `calculationLocale`, `calculationTimeZone` and the related semantic versions. NOW, TODAY, date parsing and region-dependent text calculations follow the resource's rules; one calculation uses one clock snapshot and one recalculation id, consistent across the browser, the CLI, agents, Node.js and the Rust workers. The runtime never uses the viewer's language or the operating system's time zone as a hidden input, and other volatile semantics such as random numbers are handled by the engine's protocol on their own.

**GLB-037 A cell's raw value and its formatted representation are separate**
Numbers, date serials, formula expressions and number formats are each kept. A change of display language never parses text again into numbers, changes decimal precision, or breaks shared formulas. Input and paste state the locale used for parsing; the canonical internal formula representation and an optional localized input mapping are separate, and formulas and function names are never replaced as ordinary strings.

**GLB-038 Import parsing can be previewed and explained**
Import of CSV, TSV and the clipboard supports encoding, delimiters, quotes, the decimal point, date formats, thousands separators and a policy for leading zeros. Ambiguous input such as 01/02/2026 is shown in a preview and the user's choice kept; silently guessing a business date is forbidden. JSON, the API and database input use canonical types; Intl's formatting abilities never replace a strict parser.

**GLB-039 Currency, precision and units are saved explicitly**
An amount saves its number and currency code, and defines its decimal precision and rounding rule; the interface's region decides only the representation, and there is no implicit exchange conversion. Converting currency is a business operation with an exchange rate and its time and source. Units save their identifier and the original value; metric and imperial conversion is explicit, and the format locale may provide the default display convention but never changes the original measurement. The formats of names, phone numbers and addresses are decided by the field's country and type metadata, not by the current interface's country.

**GLB-040 Calendars and regional representations cover input and output**
The Gregorian calendar, and display and input conversion for the other calendars the target runtime declares, are implemented; acceptance covers at least the Japanese era calendar and one calendar common in Arabic-speaking regions, and handles era boundaries. Business storage keeps canonical dates, and choosing a calendar in the interface never changes recurrence rules or the calendar of formula calculation by itself. The supported set is returned through the runtime and module matrix, and calculations in unsupported calendars are never silently done in the Gregorian calendar.

**GLB-041 Exchanging Office formats keeps their meaning**
Import and export of XLSX and the like keep the original date system, format codes, and the relation between formulas and values; the 1900 and 1904 date systems and existing compatibility behavior follow the Univer engine's rules, and are never first converted into the user's local instants. PDF, printing and screenshots use a fixed export context and font resources. Export tasks save references to the resource version, the locale, the time zone, the template and the font versions, and are limited by the resource's current authorization and residency policy.

**GLB-042 Shared and personal display modes are explicit**
By default, shared resources are shown by the formats and layout the document saved; if a personal view format is offered, it must be marked as personal display and is never written back into shared content. Sorting, filtering, pivots, formulas and other actions that change business results use explicit resource settings and record versions. Site bindings get typed data and format metadata, and never implement two-way writing by parsing display strings again.

## 7 Input, fonts, typesetting and search

**GLB-043 Font coverage and versions can be managed**
A deployment includes or connects to a verified font set covering the glyphs and font fallback the first languages need. Chinese, Japanese, Korean and Arabic are verified separately, and the browser, Canvas, export on the server and Rust typesetting use traceable font resources. Private deployments have an offline way to get fonts; font licenses and distribution metadata are managed with the dependency inventory, and outside public font CDNs are not requested by default.

**GLB-044 RTL and bidirectional text are fully supported**
The interface uses logical direction properties, and content direction is handled per document or text block; an RTL interface never reverses every icon, number, piece of code or coordinate. Mixed messages, file names and user-generated text are isolated by direction, and forms, table scrolling, selections, the cursor and accessible order are accepted for real. Generated HTML and exports set the right `lang` and `dir` too.

**GLB-045 Input methods and grapheme boundaries are right**
Input fields and editors recognize the composition state, and composing with an input method never triggers sending or shortcuts; truncating text, moving the cursor, backspace and length limits follow graphemes and the engine's character index conventions. Chinese, Japanese and Korean input methods, combining accents, emoji and skin-tone sequences are covered, and the length of a JavaScript string never stands for the number of characters a user sees.

**GLB-046 Layout adapts to real languages**
Buttons, tables, dialogs, empty states and navigation support long text, font changes, 200% zoom and narrow screens; body text supports suitable wrapping, line breaking, hyphenation and the shaping of Arabic letters. Acceptance combines pseudo-localization, real translations and checks of exports. Office typesetting is done by the engine, and CSS outside it never patches the engine's internal coordinates and layout.

**GLB-047 Sorting and paging mean the same everywhere**
Displayed orders such as lists of names use an explicit collation; sorting and paging on the server use the same locale and version, with stable ids as the tie-breaking key. Paging cursors are bound to the sort context, and switching the language or the data version invalidates old cursors explicitly. Identity ids, protocol names and permission subjects are never regenerated or merged by localized case rules.

**GLB-048 Multilingual search keeps the original text and authorization**
Chinese word segmentation, Japanese processing, case, accents and other search rules are configured by field and content language, and the original text stays unchanged. Normalization, pinyin or aliases are only explicit derived indexes, and never replace user identities or original file names. Search, summaries and RAG authorize before returning results to the interface or a model, paging is based on the authorized set, and indexing and rebuilding follow regional policy too.

## 8 What business modules must do

**GLB-049 Chat, Mail and Contacts**
Chat messages use server instants and stable ordering ids; each person's local display, relative times and day groups may differ, but the order of messages does not. Mail keeps the original message date and body language and never rewrites the source; the times of sending and receiving are told apart. Contacts support international structures of names, phone numbers and addresses, and never force Western name-splitting rules on all users. Data returned by bots and vendor SDKs is first converted into the module's public types.

**GLB-050 Calendar and Meet**
Calendar handles event time zones, participants' display time zones, all-day events, recurrence and working hours in one way; creating and joining in Meet are linked to a determined event and instant. The recording time, the caption language, the transcription language and the interface language are saved separately, and the transcription provider is chosen by its declared abilities. Meeting identity, file permissions and regional settings are each enforced on their own, and the scope of access is never inferred from a participant's language.

**GLB-051 Copilot's language and time context**
Copilot's `ContextEnvelope` refers to the resolved `LocalizationContext`, the current clock instant, the target resource's business settings and the context version. The language of a reply first follows the current task's explicit request, then the allowed settings of the effective `AgentProfile` and the user's preferences; the company's mandatory policies still apply. "Tomorrow", "next Monday" and "end of the month" are resolved by the task's explicit time zone, week rules and business calendar into typed parameters before running; where an ambiguity affects an outside action, it is clarified first, never run because the model guessed right.

**GLB-052 Agents, MCP and automation carry the same thing**
When the outside API or MCP accepts valid locale or timeZone parameters, they affect only the display or task context declared as allowed, and never widen permissions or change regional policy. An outside client without a trusted current interface must state its target and the parameters needed. AG-UI may carry interaction state and references to the localization context, but is never the format of time calculation or of language packs. A queued task saves a snapshot of its ordinary context, and checks the target version, authorization and residency policy again before running.

**GLB-053 The settings of a site's author and of its visitors are separate**
A site declares its supported languages, default language, routing policy and content direction, and a release includes the versions of its texts and its format contract; the author's interface language does not decide every visitor's language. A visitor's negotiation takes effect only within what the published site supports. Bound sheets pass canonical data, and viewing, writing and downloading still follow the site's and the source's permissions. Multilingual snapshots, translation caches and site resources are under the same access and residency rules, and static HTML never bypasses limits on data.

**GLB-054 Outside providers declare their regional abilities explicitly**
Connectors for mail, chat, meetings, Nextcloud, storage, export, translation, speech-to-text and text-to-speech, and models declare their languages, time semantics, service regions and actual abilities. The outside service's original fields are kept for explainable conversion, and outside services are never assumed to support the same locales or IANA time zones. When a conversion loses information, the source region is unclear or the policy is not met, the operation is blocked by capability state, and provider settings are managed through this module's Admin contribution.

## 9 Deployment regions, data residency and operations

**GLB-055 The deployment region is a controlled fact of the infrastructure**
`DeploymentRegion` uses a stable `RegionId` registered by the operator, and records the physical region, services and storage abilities it applies to; a cloud vendor's region string is never used directly as a platform-wide enumeration. `WorkspaceRegionAssignment` records a tenant's home; local and NAS deployments may use local-primary, stating the real scope of the deployment. Adding the region model never requires every private deployment to run several regions at once.

**GLB-056 Storing, processing and sending out data are limited separately**
`ResidencyPolicy` describes separately the regions allowed for persistent storage, for processing and for outside destinations. Its scope covers the business database, objects, caches, search, backups, logs, model input, recordings, transcripts and more, not only the original files. The policy is configured by the deployment and the organization's authorization as the intersection of constraints; location metadata comes from trusted operations and provider configuration, and is never what a client reports about itself taken as fact. A technical policy does not by itself mean that all of a place's legal requirements are met.

**GLB-057 Routing and outbound checks happen before running**
The API, queues, workers, search, export and controlled outside connections check the region and the destination before they process protected data. A generated site's API bridge, resource loading and network abilities are limited, with CSP, network egress and call authorization enforcing a controlled scope together; one check added at the model gateway is never claimed to control all traffic. A person copying data the browser already shows is not a server-side transfer that can be revoked, and the product's description says so accurately.

**GLB-058 Moving a region is a separate, authorized process**
Changing a user's country, locale or time zone moves no data. Moving a workspace's region requires pre-checking the source and the target, the related storage and indexes, backups, connectors and tasks in progress, and forming a plan that can be reviewed. The switch has versions, a recovery point and a consistency boundary; afterwards the old copies are handled by the retention policy and the new routes verified, and changing a `regionId` field is never taken as a completed move.

**GLB-059 Runtime abilities and service health are visible**
An internal operations view is offered: the language packs loaded, missing messages, the format locales supported, the ICU, tzdb and font versions, provider regions, the contexts tasks use, and configuration waiting to take effect. Node.js uses a supported build with full ICU; every runtime is checked for its abilities by the support matrix. Caches of time, format and font services are bounded and isolated by version; logs never copy all of a user's text or secrets for diagnosis.

**GLB-060 Upgrades, rollbacks and degradation are controlled**
Message packs, schemas, fonts, time data, search indexes and connectors have versions and migration notes. A missing message may fall back to a supported language, and a missing format engine may use an explicit canonical representation; when key time-zone calculations or residency checks are unavailable, the related business stops, and never goes on silently in the server's time zone or an unknown region. Rolling code back never undoes business data, restores old permissions or revives revoked secrets by itself. The support matrix and all acceptance records are finished before release.

## 10 Public API, events and persistence

### 10.1 Example capability definitions

Actual capabilities use the global registration, runtime schemas, execution identity, idempotency and the audit pipeline. The table lists business capability ids, and does not require HTTP or MCP to use the same characters in names.

| Capability | Responsibility and authorization |
|---|---|
| localization.preferences.get / update | Reads or changes the preferences one may override oneself, with an expected version |
| localization.context.resolve | Returns the effective context within authorization, with sources and support states |
| localization.catalog.list / validate / publish | Views, validates and publishes packs; publishing is an administrator's action |
| time.zone.list / time.resolve | Lists supported time zones, converts types explicitly and checks ambiguities |
| calendar.businessCalendar.get / update | Manages working calendars one may access, with versions |
| region.assignment.get / migration.plan / migration.execute | Authorized queries of regions, and planning and running moves |

Writing administrative configuration, publishing language packs and moving regions are not offered to outside MCP by default; where the business needs it, they are opened explicitly and follow the platform's administrative authorization. A formatted time is never a trusted identity context.

### 10.2 Where the domain models belong

| Model | Belongs to | Note |
|---|---|---|
| LocalizationPreferences, LocalizationContext | The core's general contracts | The user's preferences and the resolved input |
| MessageCatalogManifest, TranslationOverride | The localization contracts | Message versions, languages, overrides and review states |
| DocumentLocaleSettings | Office's contracts | Content language, formats and calculation context |
| BusinessCalendar, ScheduleContext | The calendar and automation contracts | Working days, exceptions and scheduling intent |
| SiteLocaleSettings | Sites' contracts | Published languages, routes and visitor negotiation |
| DeploymentRegion, ResidencyPolicy, WorkspaceRegionAssignment | The region contracts | Facts of regions, constraints and tenant assignment |
| ExportContext | The file-processing contracts | Versions of the resource, formats, fonts and context |

Persistence reuses the configuration service and the domain resource versions; competing "user settings tables" and configuration tables are never kept for the same field. `EffectiveContext` may be cached but is not a source of authorization. Tasks and artifacts save the version references they need, and backups cover the packs, data or recoverable snapshots those references point to.

## 11 The technical baseline

| Ability | Default direction | Constraint |
|---|---|---|
| Tags and format data | BCP 47, Unicode CLDR, ECMA-402 Intl | Stated abilities and normalization rules |
| Text messages | FormatJS intl-messageformat, message extraction and AST at build time | A fixed message syntax version, parameter checks, no arbitrary code |
| Time types and arithmetic | A time-runtime adapter with Temporal's semantics | Native and compatible implementations verified by matrix; no implicit Date parsing |
| Displaying dates, numbers, currencies and lists | An Intl formatting service | uiLocale and formatLocale told apart; bounded caches |
| Graphemes, word segmentation and sorting | The matching Intl abilities and a replaceable text provider | The target engine's abilities detected; segmentation for search separate from segmentation for display |
| Node.js | A supported Node build with full ICU | Runtime version, lockfile, image and self-check fixed |
| Rust and Univer | The existing engine interfaces plus an explicit calculation context | Adapting time zones, fonts, date systems and test corpora; no new implicit defaults |
| Calendar exchange | RFC 5545 and the target provider's contract | Lossy conversion explainable; exceptions and event ids stable |
| Configuration and events | The existing configuration service, DI, outbox and registries | No second channel of localization management that bypasses permissions |

This plan does not require one library to solve translation, date parsing, time-zone arithmetic, search and typesetting at once. Dependencies are fixed at versions verified in real environments, and the exact version numbers are recorded through the lockfiles of the implementation's pull requests and the support matrix.

## 12 Work packages and order of delivery

| Package | Delivers | Needs |
|---|---|---|
| W01 Common contracts | Models, schemas, ownership of fields, protocol versions and compatibility rules | The existing core and configuration mechanism |
| W02 Configuration and management | The resolution service, personal settings, Admin, ENV, showing sources and versions | W01 |
| W03 Messages and language packs | Extraction, AST, ten languages, terms, checks, publishing and rollback | W01, W02 |
| W04 Time and calendars | Types, Clock, time zones, DST, working calendars and scheduling semantics | W01, W02 |
| W05 Text and fonts | Font sets, IME, RTL, graphemes, sorting and search adaptation | W01, W03 |
| W06 Office and exchange | Shared calculation, regional parsing, CSV, XLSX and PDF, export context | W02, W04, W05 |
| W07 Communication and collaboration | Chat, Mail, Contacts, Calendar, Meet, notifications and providers | W03, W04, W05 |
| W08 Copilot and Sites | The context protocol, natural-language times, site languages and bindings | W03, W04, W06 |
| W09 Regions and operations | The region catalog, policies, routing at run time, moving, versions and the health view | W01, W02; in parallel with the business integration |
| W10 Full acceptance and release | The support matrix, the 32 scenarios, upgrade and recovery drills, deployment documentation | W03 to W09 |

The first phase finishes W01 to W04 and the basic models of W09, closing the loop from personal settings to tasks on the server; the second finishes W05 to W08 and W09's complete execution path; the third finishes W10 and fixes every blocking issue. All packages are in scope, and no confirmed requirement is shelved with a P2 label. The schedule is decided by an inventory of the actual code and the team's capacity; this document presumes no person-days or release dates that were not checked.

Each module delivers its message catalog, settings definitions, context provider adaptation (where it applies), the list of its providers' abilities, migration rules and acceptance evidence. A pull request that adds a feature also adds the review workflow for all the first languages and the matching fallback states; until that is done, the feature's language coverage cannot be marked complete.

## 13 Acceptance scenarios

| Id | Scenario | What must be observed | Main requirements |
|---|---|---|---|
| GAT-01 | A Chinese interface, German formats, the Tokyo time zone and another deployment region combined | Each dimension independent, formats and display right, no data migration triggered | GLB-001 GLB-002 GLB-006 GLB-055 |
| GAT-02 | Installing and uninstalling a module of its own | Texts and capabilities loaded by registered contributions; the core has no reverse dependency on the business | GLB-003 GLB-010 GLB-011 |
| GAT-03 | The first ten languages accepted module by module | Evidence of real translations, RTL, fonts and complete states; partial coverage never passes as complete | GLB-004 GLB-005 GLB-024 GLB-060 |
| GAT-04 | An invalid locale, a valid but unsupported calendar and an unknown time zone as input | Syntax, supported scope and translatable state clearly told apart; refused, or fallen back as declared | GLB-007 GLB-018 GLB-040 |
| GAT-05 | Concurrent requests and background tasks of several tenants | The current user, language, time zone and task context never mixed | GLB-008 GLB-009 GLB-012 |
| GAT-06 | The same key configured by the user, the organization and ENV, then the personal override reset | Resolved field by field through the legitimate layers; sources and reasons for locks accurate | GLB-013 GLB-016 GLB-018 |
| GAT-07 | A user changes device, travels or turns on following the device's time zone | Saved preferences not silently overridden; documents' and tasks' target time zones unchanged | GLB-014 GLB-015 GLB-032 |
| GAT-08 | Two administrators publish settings and language packs at once | The older version conflicts; caches isolated by organization and version; the state of effect traceable | GLB-017 GLB-022 GLB-023 |
| GAT-09 | Arabic texts, German number formats, plurals, rich text and a malicious translation pack | Plurals follow the message language, numbers the format locale; illegal ASTs and injections refused | GLB-019 GLB-020 |
| GAT-10 | A Traditional Chinese regional pack lacks one message | Falls back by a controlled script, the missing message recorded, error codes stable | GLB-021 GLB-023 GLB-026 |
| GAT-11 | Switching languages right after SSR, keeping a draft being typed | The first screen's context consistent, an old load does not override the new language, drafts and collaboration state kept | GLB-022 GLB-026 |
| GAT-12 | One event sent to recipients of different languages and time zones | Each rendered correctly, the original event the same, retries of sending not repeated | GLB-025 GLB-028 |
| GAT-13 | Instants, dates and local times round-trip through the API, the CLI and MCP | Types and original values not lost; machine values never parsed back from display strings | GLB-012 GLB-027 GLB-028 |
| GAT-14 | Birthdays and all-day events opened and exchanged across Tokyo and New York | Dates the same, end boundaries right, no drift of a day either way | GLB-029 GLB-031 |
| GAT-15 | Creating DST-missing and repeated local times, and importing iCalendar | The user's choices and automation defaults explainable; the source's semantics and exceptions kept | GLB-030 GLB-031 |
| GAT-16 | A recurring meeting across DST; tasks retried, recovered and their rules adjusted | Local intent kept, the same planned occurrence not run twice, old versions handled explicitly | GLB-031 GLB-032 |
| GAT-17 | A company's calendar of shifted working days changes and working-day deadlines are recalculated | An explicit calendar version used, the effects listed, existing results not silently rewritten | GLB-033 GLB-051 |
| GAT-18 | Time-zone rules upgraded, and browsers and workers with different abilities | Past instants unchanged, affected future tasks can be recalculated; key calculations do not go on in an unknown environment | GLB-034 GLB-059 GLB-060 |
| GAT-19 | Several people with different languages recalculate one workbook through agents and the CLI | Content language independent of the interface, one calculation context and clock, consistent results | GLB-035 GLB-036 GLB-037 |
| GAT-20 | A CSV with ambiguous dates, decimal commas, leading zeros and different encodings | The preview explainable, the input choices saved, types not misjudged | GLB-038 GLB-039 |
| GAT-21 | Switching the locale, currency display, calendar and personal view | Original values, currencies, shared formulas and recurrence rules not changed implicitly | GLB-006 GLB-039 GLB-040 GLB-042 |
| GAT-22 | Importing and exporting 1900 and 1904 workbooks, and multilingual PDF | Date systems, formats and formulas kept; fonts and export context traceable | GLB-041 GLB-043 |
| GAT-23 | Arabic mixed into file names, messages, tables and code | Direction isolation, cursor, scrolling, icons and export right | GLB-044 GLB-046 |
| GAT-24 | Composing with Chinese, Japanese and Korean input methods, emoji, combining accents and 200% zoom | Composition never sends by mistake, truncation never breaks graphemes, no key content cut off | GLB-045 GLB-046 |
| GAT-25 | Names in different languages sorted across pages, then the sorting locale switched | The server's order stable, old cursors invalid, identity ids never reinterpreted | GLB-047 GLB-012 |
| GAT-26 | Multilingual search, alias indexes and hits on files without permission | Original text kept, segmentation effective; results, summaries and RAG leak nothing beyond permission | GLB-048 GLB-056 |
| GAT-27 | Chat, Mail, Contacts, Calendar and Meet connected to existing providers | Time order stable, names and addresses not split wrongly, events and transcription languages independent | GLB-049 GLB-050 GLB-054 |
| GAT-28 | Copilot interprets "next Monday", outside MCP starts a task, the task resumes later | Time zone, week rules and target explicit; ambiguities clarified; an old context never replaces current permissions | GLB-051 GLB-052 |
| GAT-29 | A multilingual site views, edits and exports bound sheet data | The author's and visitors' languages independent, data types and ranges right, static resources never bypass permissions | GLB-053 GLB-042 GLB-057 |
| GAT-30 | Models, search, recording, backup and outside providers in forbidden regions are called | Blocked before running, separately for storing, processing and sending out; the controlled failure recorded | GLB-054 GLB-056 GLB-057 |
| GAT-31 | A real workspace region move started after changing the locale | Changing the locale moves nothing; the move goes through pre-checks, authorization, a consistent switch and handling of old copies | GLB-055 GLB-058 |
| GAT-32 | Upgrade rollback, offline fonts, missing packs and failures of key services | Observable and recoverable; only declared display degradation allowed, business and policy checks never let anything through silently | GLB-043 GLB-059 GLB-060 |

The test matrix includes at least ten UI locales; format scenarios cover decimal commas, different grouping, numbering systems, currencies and calendars; time-zone scenarios cover Asia without DST, Europe and America with DST, offsets that are not whole hours, and local times that cross midnight. Representative combinations and boundary cases are used, and exhausting every combination is not the goal of acceptance. Core time zones, permissions, data exchange and regional routing must be verified automatically; typesetting and translations come with records of human review.

## 14 Release conditions

1. The 60 requirements have owners in the implementation, the 10 work packages are complete, and the 32 scenarios have their evidence.
2. The public contracts, schemas, dependency constraints and module examples can be used by independent repositories.
3. The support matrices of the first languages, runtime environments, time zones, calendars, fonts and providers are released with each version.
4. User settings, Admin, ENV, language packs, tasks and regional policies can be traced, and the final behavior explained.
5. Document calculation, calendar scheduling, import and export, and residency enforcement are verified in real environments.
6. Upgrade, recovery and degradation notes are complete, and fallbacks never hide changes of business meaning or unsupported abilities.

## 15 Official sources

- BCP 47 / RFC 5646, language tags: https://www.rfc-editor.org/rfc/rfc5646.html
- Unicode CLDR, regional data and format rules: https://www.unicode.org/reports/tr35/
- IANA Time Zone Database, time-zone rules: https://www.iana.org/time-zones
- ECMA-402, Intl: https://tc39.es/ecma402/
- Node.js internationalization and ICU: https://nodejs.org/api/intl.html
- FormatJS intl-messageformat: https://formatjs.github.io/docs/intl-messageformat/
- Temporal's types and conversion semantics: https://tc39.es/proposal-temporal/docs/
- RFC 5545, calendar exchange: https://www.rfc-editor.org/rfc/rfc5545.html
- W3C guidance on bidirectional text: https://www.w3.org/International/questions/qa-bidi-unicode-controls

Standards provide the identifiers and the semantic basis; the package boundaries, defaults, language list, resolution priorities and delivery phases are this plan's engineering decisions. Dependencies and the range of standards compatibility are fixed at tested versions, and pointing to a "latest" page never claims that every standard is implemented.
