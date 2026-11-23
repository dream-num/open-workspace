# Language and region settings

The account menu opens Settings › Language and region at `#/settings`. The page puts the interface language, format region and time zone in one form with a preview of the saved format. It offers the browser's language and time zone before the person first sets those fields. The source and any organization lock appear beside the input. A person can clear an override and inherit that field again.

Admin › Account › Language and region uses the workspace's settings forms. Each organization row includes the effective source, lock reason and saved version. Deployment administrators can open the read-only deployment view from that page.

## Reference review

The comparison points are Google Account's language chooser and Google Calendar's distinct language, region and time zone settings. The workspace combines these controls in its own single-column form and places the preview beside Save. The owner asked to skip the Google Admin comparison.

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

What differs in this application, read at the same viewport:

- The page has no 64px tonal bar and no side column; the title is 700 32px Roboto instead of 500 28px/36px.
- The fields are 40px white boxes with a 1px `#c4c7c5` border and radius 8px, and the language is a native select, where Calendar uses 52px filled fields on `#e9eef6` with radius 4px and a 12px label inside.
- Labels are 600 14px outside the field; Save is an 8px-radius button, not a 40px filled button with radius 20px.
- The format region is a text field; Calendar chooses a country and separate date and time formats from lists.

The acceptance tests exercise the workspace page at 1440×900 and 390×844.
