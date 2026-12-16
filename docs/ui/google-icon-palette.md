# Icon palette for the Google interface pack

Use this palette when designing icons for the `google` skin of Open Workspace. It covers the workspace identity, actions, apps, account destinations and the files people upload. Other interface packs choose their own visual identity. The colors below are sRGB hex values.

## Interface and action marks

| Role | Light theme | Dark theme |
| --- | --- | --- |
| Primary interface action, `--ow-color-primary` | `#0B57D0` | `#A8C7FA` |
| Workspace logo, `--ow-color-on-surface` | `#1F1F1F` | `#E3E3E3` |
| Agent halo, blue | `#64AAFF` | `#80B8FA` |
| Agent halo, aqua | `#83D9F2` | `#72C6E6` |
| Agent halo, lilac | `#ADC7FF` | `#9DAEEA` |

The [Open Workspace mark](../../public/favicon.svg) uses the original 1081 × 1081 artwork on a transparent background. The browser tab shows it in black in light mode and white in dark mode. Entry pages use the active theme’s on-surface color. The Slack navigation uses its on-chrome color when the organization has no custom mark or logo.

**Create.** The flat-ended plus uses violet `#B37AF6` on top, blue `#5C99FF` on the right, cyan `#02B6CA` below and orange `#FD8B3F` on the left. Four solid arms meet at a diagonal joint. The blank template uses a 56 px mark and Drive's New button uses 24 px.

**Agent.** The symmetrical four-point star uses coral `#F56858` at the top, cyan `#02B6CA` on the left, violet `#B37AF6` on the right and blue `#5C99FF` at the bottom. Rose `#E878AB` and periwinkle `#9A86FC` connect the top and bottom colors. Keep the 20 px star stationary inside a 44 px button. The 40 px halo expands over 220 ms on hover or keyboard focus, stays visible while pressed and fades over 120 ms on exit. Reduced motion shows the state immediately. The personal avatar belongs inside the panel.

The star and plus keep their hues across themes. The halo uses the pack's `--ow-color-agent-rim-blue`, `--ow-color-agent-rim-aqua` and `--ow-color-agent-rim-lilac` tokens. [Agent artwork](../../platform/client-core/src/agent-entry.svg) · [Interaction styles](../../interfaces/google/skin/panels.css)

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

## Workspace apps and account destinations

The launcher draws a 24 px glyph on a 40 px tile. Dense placements draw the same silhouette at 16 px without the tile. Account navigation uses the 20 px bare mark. Command and status icons continue to use the pack's Material Symbols. The workspace app artwork uses a 24-unit canvas with one main silhouette and, where needed, a second plane. The grid and optical balance follow [Material product icon keylines](https://m1.material.io/style/icons.html). The distinction between system, launch and file marks and the emphasis on legibility at small sizes follow [Fluent 2 iconography](https://fluent2.microsoft.design/iconography).

| App | Base | Recognition cue | App | Base | Recognition cue |
| --- | --- | --- | --- | --- | --- |
| Drive | `#22A2B2` | Open folder | Mail | `#F56858` | Envelope and flap |
| Chat | `#1AAB73` | Two speech bubbles | Meet | `#097F96` | Camera and play cutout |
| Calendar | `#3267DA` | Bound calendar | Contacts | `#4F89FA` | Indexed address book |
| Groups | `#7746C0` | Two people | Company | `#5069CA` | Roof and doorway |
| Images | `#E878AB` | Framed landscape | Flows | `#B37AF6` | Two staggered forward folds |
| Approvals | `#148B5B` | Rubber stamp | Decisions | `#3267DA` | Solid D with a check cut into the bowl |
| Admin | `#465979` | Shield and bars | Notifications | `#BC7510` | Ringing bell |
| Settings | `#69799c` | Two sliders | My agents | Agent spectrum | Four-point entry star |
| Signing in and security | `#148B5B` | Closed padlock | Connections | `#097F96` | Chain links |
| Connect an assistant | `#7746C0` | Plug and star | My learning | `#98602d` | Open book |
| Link chat account | `#4F89FA` | Chat bubble and link | Agent task | `#5069CA` | Clipboard and check |
| Requests | `#BE8B4F` | Inbox and arrow | Tasks | `#3267DA` | Circle with check cutout |

The Decisions mark is a solid D with one check cut out of its center. The vertical edge and rounded bowl use one ink at every size. My agents and the header’s agent button share the four-point star artwork above. A specific agent uses its personal avatar. [Decisions artwork](../../modules/decisions/client/product-mark.svg)

On phones the product name remains the home link’s accessible label when only the mark fits. In the account drawer, unselected marks keep their product ink and group labels use the same 11 px text as the desktop rail. At 320 px the product bar can wrap its actions so the account and launcher remain within reach.

An installed app with personal artwork keeps that identity. An app outside this palette uses the icon and color in its manifest. [Workspace app artwork](../../interfaces/google/product-marks.svg)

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

On Drive cards, rows and search suggestions, place the native app mark or upload family mark before the filename. Hide a recognized upload suffix when the mark or badge identifies the type. Use the neutral mark and full name for unknown types. A recognized media type can supply a badge when a suffix is missing. [File classification](../../platform/client-core/src/uploads.ts) · [Drive filenames](../../modules/drive/client/FileName.tsx) · [Badge styles](../../modules/drive/client/drive.css)

Badge ink mixes 48% family ink with the theme's on-surface text color. XLS, DOC and PPT use solid badge ink with surface-colored text. XLSX, DOCX and PPTX use badge ink on a 14% family tint. CSV and TSV use badge ink with a 1px family outline.
