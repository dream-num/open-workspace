# Icon palette for the Google interface pack

Use this palette when designing icons for the `google` skin of Open Workspace. It covers the two workspace actions, nine native apps and the files people upload. Other interface packs choose their own visual identity. The colors below are sRGB hex values.

## Interface and action marks

| Role | Light theme | Dark theme |
| --- | --- | --- |
| Primary interface action, `--ow-color-primary` | `#0B57D0` | `#A8C7FA` |
| Workspace logo, `--ow-color-on-surface` | `#1F1F1F` | `#E3E3E3` |
| Agent halo, blue | `#64AAFF` | `#80B8FA` |
| Agent halo, aqua | `#83D9F2` | `#72C6E6` |
| Agent halo, lilac | `#ADC7FF` | `#9DAEEA` |

**Create.** The flat-ended plus uses violet `#B37AF6` on top, blue `#5C99FF` on the right, cyan `#02B6CA` below and orange `#FD8B3F` on the left. Four solid arms meet at a diagonal joint. The blank template uses a 56 px mark and Drive's New button uses 24 px.

**Agent.** The symmetrical four-point star uses coral `#F56858` at the top, cyan `#02B6CA` on the left, violet `#B37AF6` on the right and blue `#5C99FF` at the bottom. Rose `#E878AB` and periwinkle `#9A86FC` connect the top and bottom colors. Keep the 20 px star stationary inside a 44 px button. The 40 px halo expands over 220 ms on hover or keyboard focus, stays visible while pressed and fades over 120 ms on exit. Reduced motion shows the state immediately. The personal avatar belongs inside the panel.

The star and plus keep their hues across themes. The halo uses the pack's `--ow-color-agent-rim-blue`, `--ow-color-agent-rim-aqua` and `--ow-color-agent-rim-lilac` tokens. [Agent artwork](../../modules/copilot/client/agent-entry.svg) · [Interaction styles](../../interfaces/google/skin/panels.css)

## Native apps

| App | Base color | Recognition cue |
| --- | --- | --- |
| Docs | `#5C99FF` | Page with text lines |
| Smart Docs | `#02B6CA` | Page with a four-point star |
| Sheets | `#33BA70` | Header above six cells |
| Smart Tables | `#B37AF6` | Two separate record rows |
| Slides | `#F0B211` | Thumbnail rail next to a slide |
| Whiteboard | `#FD8B3F` | Board, note and pen |
| PDF | `#F56858` | Stacked pages with a PDF imprint |
| Forms | `#7746C0` | Question and radio choices |
| Sites | `#5069CA` | Browser navigation and page blocks |

For a product tile, mix 14% base color into the theme surface. The glyph mixes 82% base color with 18% icon shade. That shade is black in light mode and white in dark mode. At 20 px and below, use the bare glyph at 88% base color with 12% icon shade. In a new design, keep the shape identifiable in monochrome, particularly for Sheets and Smart Tables. [Product icon styles](../../interfaces/google/skin/shell.css)

## Uploaded files

Use one silhouette and one palette for each file family. A format label carries distinctions such as XLSX and XLS. These are the approved color ramps. Individual marks use the layers their artwork needs.

| File families | Deep ink | Bright ink | Back layer | Pale fill |
| --- | --- | --- | --- | --- |
| Spreadsheets | `#148B5B` | `#1AAB73` | `#9CE9BF` | `#DCF7E9` |
| Documents | `#3267DA` | `#4F89FA` | `#A8CCFF` | `#E4EFFF` |
| Presentations | `#BC7510` | `#EB9D23` | `#FFDA87` | `#FFF0CF` |
| PDF originals | `#C74956` | `#EC6974` | `#FFC0C8` | `#FFE4E7` |
| Markdown, plain text, source code, structured data | `#465979` | `#69799C` | `#BFCCE4` | `#E8EEF7` |
| Raster images, vector graphics, video, audio | `#097F96` | `#22A2B2` | `#A4E4EC` | `#E0F5F5` |
| Archives | `#98602D` | `#BE8B4F` | `#F2D0A0` | `#FBEDDA` |
| Mail, calendar, contacts, unidentified files | `#606B7D` | `#8492A5` | `#CCD5E1` | `#ECF0F6` |

Spreadsheets group XLSX, XLS, ODS, CSV and TSV. Documents group DOCX, DOC, ODT and RTF. Presentations group PPTX, PPT, ODP and KEY. These three families use layered artwork to distinguish an original from a native app tile. Within each of the other shared color ramps, the glyph identifies the specific family, such as a waveform for audio or editable points for a vector graphic. Fine highlights use `#CFFFE6` for the spreadsheet header, `#E4FFED` and `#C4F4F0` for raster scenery, and `#FFFFFF` for reversed details. [File artwork](../../platform/client-core/src/attachment-marks.svg)

On a Drive card, show the native app name or the upload's known format beside the filename. When the filename lacks a suffix, use a recognized media type. Use the neutral mark when the type is unknown. Colored format labels use 14% family ink over the theme surface and 54% family ink mixed with the theme's on-surface text color. A new extension in an existing family inherits its mark and colors. [File classification](../../platform/client-core/src/uploads.ts) · [Drive card and badge styles](../../modules/drive/client/drive.css)
