# Open Workspace Chat translation measurements

Open Workspace's production build was measured on 2026-11-23 with the light theme. The SQLite and PostgreSQL runs reported the same computed styles.

| Viewport | Message actions toolbar | Translated result line |
| --- | --- | --- |
| 1440×900 | 138×36 px | 1068×20 px |
| 390×844 | 138×36 px | 290×20 px |

At both sizes the white toolbar had 2 px padding and 8 px corners. The result had a transparent background and zero padding. Both used Roboto Variable at 14 px with a 20 px line height. Neither viewport overflowed horizontally. The [two-database qualification](https://github.com/dream-num/open-workspace/actions/runs/45089173140) retains the screenshots and computed styles. It also checks that edits clear the result, another reader sees only the original, and a removed member is denied.
