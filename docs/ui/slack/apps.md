# Slack pack app mapping & B-class styling blueprint

Every Open Workspace app renders unmodified through `<PageSurface>` and shared `@open-workspace/client-core/ui/*` primitives; zero module code knows whether Google or Slack is active (AC11).

## A-class apps (direct Slack counterparts)

| App | Template | Slack-aligned behaviors |
| --- | --- | --- |
| **Chat** | S1 / S2 | Declares `chat.message: "flat"`: both own and other messages render left-aligned with `36×36px` rounded-square avatars (`6px` radius), no chat bubbles, and a crisp `6px`-rounded hover action bar anchored top-right. Channel/DM thread pane splits inside the white sheet with a `1px` divider. |
| **Drive** | S1 | Hoists `.dr-side` into the chrome sidebar (`49px` header); white sheet shows `49px` view header, filter chips (`6px` radius, solid primary active state), and dense file rows. |
| **Notifications** | S3 | Full-width 4-corner rounded sheet (`--no-sidebar`) mirroring Slack's `/activity-inbox` with `38px` underlined filter tabs. |
| **Office / Media / Sites / Forms editors** | S4 | `mode="file"` opens a full-width sheet with collapsible `70px` rail; thin `EditorFrame` omits duplicated `panels`/`account` because outer `AppShell` owns them (`fileFrameOwnsWorkspacePlaces: false`). |
| **Meet** | S1 / S4 / `immersive` | Lobby (`S1`) and Green Room (`S4`) sit inside the Slack sheet; active full-screen call declares `mode="immersive"` (hides top bar & rail); navigating away keeps `MiniCall` floating in `<KeptHost/>` offset by `--ow-frame-start`. |

## B-class apps (no Slack counterpart — native Slack design grammar)

Mail, Calendar, Contacts, Admin, Decisions, Approvals, Flows, Forms Home, Company Home, Groups, Copilot Home, Requests, and Account pages map onto `S1`–`S3` using identical Slack styling rules so no screen feels like a reskinned Google holdover:
- **`49px`** aligned sidebar & content headers with `1px` hairline dividers.
- **`38px`** horizontal tabs with `2px` bottom active underline (`--ow-color-primary`).
- **`6px`** radii on buttons, inputs, selects, menus, cards, and chips (`8px` on dialogs/popovers) instead of Google's `20px` pills.
- **`1px`** crisp outlines on controls and cards with a `2px` blue focus halo.
- **`28px`** compact sidebar navigation rows and **`36px`** standard toolbar/action buttons.
- **Navigation rail ordering (`interfaces/slack/arrange/navigation.ts`):** Chat first (Home), followed by Drive, Mail, Calendar, Meet, Contacts, Notifications, and file-creating apps, with secondary apps neatly accessible via the rail's Apps launcher (`More`) without crowding the `70px` rail.
