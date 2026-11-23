# Language and region settings

The account menu opens Settings › Language and region at `#/settings`. The page puts the interface language, format region and time zone in one form with a preview of the saved format. It offers the browser's language and time zone before the person first sets those fields. The source and any organization lock appear beside the input. A person can clear an override and inherit that field again.

Admin › Account › Language and region uses the workspace's settings forms. Each organization row includes the effective source, lock reason and saved version. Deployment administrators can open the read-only deployment view from that page.

## Reference review

The comparison points are Google Account's language chooser and Google Calendar's distinct language, region and time zone settings. The workspace combines these controls in its own single-column form and places the preview beside Save. The Google Admin console was read on 2026-11-23 in the Plus test organization: Account › Account settings › Profile has a "Language and timezone" group with "Language for <organization>", one choice from a select list of every language, and "Timezone for <organization>" as a country then a zone. It has no list of languages members may choose and no lock; a setting row opens to a lifted panel with Cancel and Save ([admin.md](admin.md#measured-on-2026-11-23)).

Read from the signed-in references on 2026-11-23 in a Chrome window of 1440×900 (viewport 1440×747), light theme. The add-language dialog was opened and closed without choosing a language; nothing was changed.

| Part | Google Account › Language | Google Calendar › Settings › General |
| --- | --- | --- |
| Top bar | 64px on `#f0f4f9` | A 64px bar with the back arrow and "Settings" in 20px |
| Title | 500 28px/36px at x 340, after a back arrow | — |
| Introduction | 16px/24px `#444746`, 552px wide | — |
| Side column | — | 240px; the current section on `#d3e3fd`, 500 14px/20px `#0842a0`, radius 0 40px 40px 0, 40px high; its subsections 14px/20px indented by 20px |
| Section | A white card 624px wide, 1px `#e1e3e1`, radius 8px; headings 500 16px/24px with padding 16px 24px 8px | Headings 16px/24px `#444746` at x 408, 24px |
| A value | Rows 72px high, padding 0 24px: name 16px/24px `#1f1f1f`, region 14px/20px `#444746`; 48px round icon buttons in `#444746` | Filled select fields 352×52 on `#e9eef6`, radius 4px, padding-left 16px; label 12px/16px `#444746` above a 16px/24px value; 8px between fields |
| Adding | An outlined button 40px high, radius 20px, 1px `#747775`, padding 0 24px 0 16px, label 500 14px/20px `#0b57d0` | — |
| Time zone | — | A 40px checkbox row "Ask to update my primary time zone to current location", then the zone in a 352×52 field with a clear button and a 100×52 label field |
| Dialog | 560×232 on `#e9eef6`, radius 28px; title 24px/32px; a 504×56 outlined search field; Cancel and Save as text buttons, Save at 38% `#1f1f1f` until a language is chosen; scrim `rgb(0 0 0 / .32)` | — |

## Workspace comparison on 2026-11-23

The personal Settings components were rendered in Chromium with fixture preferences at 1440×747 and 390×844. The signed-in Google readings above cover the desktop light theme. The 390×844 Google Account and Calendar reference measurements remain open in [#7](https://github.com/dream-num/open-workspace/issues/7).

| Part | Workspace at 1440×747 | Workspace at 390×844 |
| --- | --- | --- |
| Navigation and title | 240px side column; title at x 340, 500 28px/36px | Side column hidden; title at x 16 |
| Language and format region | 352×52, radius 4px, 16px value, on `#e9eef6` in light and `#35363a` in dark | 352×52 with the same colors |
| Language chooser with the two available languages | 560×232, radius 28px; 504×56 search field | 358×232 with 16px on either side; 302×56 search field |
| Form Save | 40px high, radius 20px | Same size |

The chooser searches the languages allowed by the workspace, including their native names and BCP 47 tags. Its Save button stages a language for the form; the form's Save commits all changed preferences together. Cancel and Escape discard the dialog selection.

The format region list uses localized language-and-region names. **Other format region** accepts a BCP 47 tag and preserves saved custom tags after a reload. Workspace derives the date and time conventions from that tag; Calendar offers additional selectors. Workspace also shows each field's source, organization lock and inheritance action beside the individual preference.

The browser acceptance tests exercise personal and administrative settings, pending edits, persisted custom tags, focus and mobile layout in [the localization suite](../../tests/language-and-region.spec.ts).
