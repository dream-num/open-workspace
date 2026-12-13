# Slack interface pack specifications (`@open-workspace/interface-slack`)

Written measures and behavioral differences for the standalone `@open-workspace/interface-slack` interface pack (`interfaces/slack/`), surveyed on `app.slack.com` across 44 captures at `1440×900` and `1024×768` (Light, Dark, `Lagoon` Blue, `Gray`, `Jade`, `Aubergine`, menus, modals, search, Canvas, Profile, and Activity) on 2026-12-13.

Per [docs/ui/references.md](../references.md) rule 6, no third-party screenshots are committed to the repository; only measured geometry, token palettes, and documented differences live here.

## Documents

- [shell.md](shell.md): Outer `AppShell` (`40px` full-width top bar, `70px` monochrome-icon rail, `4px` outer chrome gutter, `0px` sidebar-to-sheet seam, `4px`-gapped `aside` card), the four canonical page templates (`S1`–`S4`), narrow desktop (`1024×768`), and phone (`390×844`) responsive rules.
- [palettes.md](palettes.md): Default `blue` (`Lagoon`-inspired) plus `slate`, `emerald`, and `plum` palettes in Light and Dark, semantic `--ow-color-chrome*` roles, `#1A1D21` / `#222529` dark surface hierarchy, and WCAG AA brand color math (`800`/`900` dark step).
- [apps.md](apps.md): App-by-app mapping of all 20+ Open Workspace modules onto templates `S1`–`S4`, Chat flat message presentation (`chat.message: "flat"`), and native Slack styling rules for B-class apps that have no Slack counterpart (Mail, Calendar, Admin, Decisions, Approvals, Forms, Company Home, Media).

## What differs from Slack on purpose

1. **Original product identity & icons:** Never copies Slack's logos, sounds, emojis, illustrations, or help copy. Uses the workspace's own local Material Symbols icon set (`railIconStyle: "monochrome"` on colored/dark rail chrome) and Open Workspace product marks on light surfaces.
2. **Blue default instead of purple:** Default palette is `blue` (`#1D3C5C` Light / `#0F2236` Dark) rather than Slack's purple Aubergine (`plum` remains available as an optional curated palette).
3. **Zero web-font downloads:** Uses the native system UI font stack (`-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", "PingFang SC", "Hiragino Sans", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif`) for instant cold start and crisp CJK/Latin metrics across all 19 locales.
4. **Full Office & enterprise suite:** Maps Google-originated Open Workspace apps (Office editors, Drive, Mail, Calendar, Meet, Admin, Decisions, Approvals, Flows, Forms, Sites, Media) seamlessly onto Slack's `S1`–`S4` geometry with zero module code changes.
