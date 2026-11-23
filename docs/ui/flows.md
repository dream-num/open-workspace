# Flows, compared with Google Workspace Studio

The Flows app ([modules/automation](../../modules/automation/README.md), [requirements-flows.md](../requirements-flows.md), [decision 0034](../decisions/0034-flows.md)) follows Google Workspace Studio, formerly Workspace Flows.

## Not measured yet

Workspace Studio was not opened in the owner's account while F1 was built, so nothing here is read from its computed styles. On 2026-11-23 the owner's signed-in Chrome opened `studio.workspace.google.com` and was sent to the Workspace Experiments sign-up, which said that it is not accepting sign-ups in the account's country: that personal account has no access to Studio, so the page stays not measured until an account with Studio is available. The rule of [references.md](references.md) asks for that before the interface is called done; until then the app is laid out from Studio's structure as Google describes it publicly and from the workspace's own tokens (`interfaces/google`), which are measured on Google Drive. To measure, at 1440×900 and 390×844, light theme: Studio's home with Discover, My agents and Activity; a template's card; the editor with a starter and three steps, one selected; a Check if; the panel beside Gemini in Gmail and in Docs; a run's page. Then record each part below with its values and list what differs.

## How it is built today

| Part | Built as | From |
| --- | --- | --- |
| The page | The product bar of every app (64 px), a column of 256 px with New flow, Discover, My flows and Activity, the page on a white sheet with 16 px corners on the tonal surface | Drive's measured shell ([drive.md](drive.md)) |
| New flow | A 56 px button with 16 px corners and the control elevation, as Drive's New | Drive's measured New button |
| Discover | A button that starts a blank flow | The shared product shell and controls |
| My flows and Activity | Tables of 14 px text with a divider under each row; state badges of 20 px; switches of 36 × 20 px | Studio's My agents and Activity lists |
| The flowchart | Cards of 320 px, 12 px corners, a 1 px outline and the control elevation; a 32 px icon tile; title 14/20 medium, app and line 12/16; a line of 2 px between cards with a 24 px + in the middle; a Check if's paths 24 px apart under a 2 px line, each with its label as a chip; a loop in a dashed frame with 16 px corners | Studio's steps as cards, drawn as a flowchart as the owner asked (decision 0034) |
| The step's panel | 380 px on the right, a sheet with 16 px corners; fields of 36 px with 8 px corners; variables as chips of 24 px in the primary container colour | Studio's panel to configure the selected step |
| The panel in every app | A 40 px round button by the apps launcher; a sheet 400 px wide from 64 px below the top to 8 px above the bottom, 16 px corners, the menu elevation | Gemini's and Studio's panels beside an app |

## Differences

- Studio's editor is a vertical list of cards; Flows draws the same cards as a flowchart, with paths side by side and joining (decision 0034).
- Test runs, versions and the checks shown on their cards have no counterpart measured in Studio yet.
