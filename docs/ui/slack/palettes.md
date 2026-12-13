# Slack pack palettes & semantic chrome tokens (measured 2026-12-13)

All four curated palettes (`blue`, `slate`, `emerald`, `plum`) are stored as pure DTCG JSON token files under `interfaces/slack/tokens/` (zero CSS functions inside JSON) and verified for >= 4.5:1 WCAG 2.2 AA contrast in Light, Dark, and across the entire organization brand wheel.

## Semantic chrome token contract

Shared across Slack (`interfaces/slack`) and future ribbon/suite-bar packs (such as Microsoft 365):

| Token | Role |
| --- | --- |
| `--ow-color-chrome` / `--ow-color-on-chrome` | `40px` top bar and `70px` rail surface + monochrome icon/label foreground |
| `--ow-color-chrome-container` / `--ow-color-on-chrome-container` | Sidebar surface sitting over chrome + sidebar nav foreground |
| `--ow-color-chrome-selected` / `--ow-color-on-chrome-selected` | Active pill inside the rail and sidebar |
| `--ow-color-chrome-hover` | Hover highlight on chrome rail and sidebar items |

## Curated palettes (Light & Dark)

| Palette id | Archetype | Light chrome (`--ow-color-chrome`) | Light sidebar (`--ow-color-chrome-container`) | Light selected pill | Dark chrome | Dark sidebar | Dark selected pill |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **`blue`** (default) | Lagoon-inspired enterprise navy | `#1D3C5C` (on: `#FFFFFF`) | `#24486D` (on: `#E8F1FA`) | `#D6E7F8` (on: `#0F2740`) | `#0F2236` (on: `#EBF3FC`) | `#152C44` (on: `#C9DCF0`) | `#1F5C99` (on: `#FFFFFF`) |
| **`slate`** | Gray minimalist neutral | `#ECEEF1` (on: `#1D1C1D`) | `#F6F7F9` (on: `#1D1C1D`) | `#2C323B` (on: `#FFFFFF`) | `#121417` (on: `#E8EAED`) | `#191C20` (on: `#D0D4DA`) | `#39424E` (on: `#FFFFFF`) |
| **`emerald`** | Jade forest + pale mint sidebar | `#113B2E` (on: `#FFFFFF`) | `#E9F4EF` (on: `#12362B`) | `#135D47` (on: `#FFFFFF`) | `#0B241D` (on: `#E7F5EF`) | `#112F26` (on: `#C8E2D7`) | `#146C52` (on: `#FFFFFF`) |
| **`plum`** | Classic deep aubergine | `#3F0E40` (on: `#FFFFFF`) | `#522653` (on: `#F6ECF7`) | `#F4DCF5` (on: `#2B082C`) | `#1C091D` (on: `#F4E8F5`) | `#281129` (on: `#DFC6E0`) | `#6F2A72` (on: `#FFFFFF`) |

## Consistent dark content surfaces

Verified across all four Slack dark themes:
- Main content sheet (`--ow-color-surface` / `--ow-color-page`): **`#1A1D21`** with `#D1D2D3` primary text and `#ABABAD` secondary text.
- Elevated dialogs, popovers, menus, and search modals (`--ow-color-surface-container-high` / `-lowest`): **`#222529`** with `1px` hairline borders (`#35373B`).
- Destructive actions in Dark mode use high-contrast coral-rose (`#F28B82` on dark surfaces; `#E01E5A` / `#FFFFFF` for filled destructive buttons).

## Brand color over Slack chrome

When an organization sets `workspace.brand.color`, `--ow-color-chrome` binds to the brand ramp's **dark step `900`** (luminance `0.0144`) and `--ow-color-chrome-container` binds to step **`800`** (luminance `0.0314`), keeping white text strictly above `10:1` contrast across the entire 360-degree brand color wheel in both Light and Dark modes.
