# The set-up pages

The pages the terminal's link opens and Admin's list of what is left (FR1, [requirements-first-run.md](../requirements-first-run.md); [Setup.tsx](../../platform/client-core/src/setup/Setup.tsx), [setup.css](../../platform/client-core/src/setup/setup.css), the models' steps in [Setup.tsx](../../modules/models/client/Setup.tsx), the list in [setup-list.tsx](../../modules/admin/client/setup-list.tsx)).

**Not compared with Google.** Google has no such pages, since nobody installs it, and SET-027 asks the set-up to look ahead rather than follow Google; the agent's face is what carries over into the workspace, and it is FR2's. The values below are this application's, from its stylesheet and the interface pack's tokens, and were not measured in a browser: the batch that built them had none. The list at the top of Admin follows the measures of Admin's home cards ([admin.md](admin.md)); Google Admin's own set-up checklist for a new organization was not captured.

| Part | At 1440×900 | At 390×844 |
| --- | --- | --- |
| Page | `--ow-color-page`, 48px padding; a radial wash of `--ow-color-primary-container` and `--ow-color-surface-container`, hidden until a model answers, then fading in over 1.2s and drifting slowly | 16px padding |
| Frame | A rail of 240px and a column of at most 560px, 48px apart, centered | One column; the rail becomes a line of the steps above the page, 16px apart |
| Rail | The product's set-up title 16/24 medium; one row per step, 8px × 12px padding, radius 8px, the title 14/20 and its state 12/16 in `--ow-color-on-surface-variant` (done in `--ow-color-primary`); the open step on `--ow-color-surface` with a 3px line at its start in `--ow-color-primary` | The rows side by side, the open one underlined 3px |
| A step | `--ow-color-surface`, 32px padding, radius 28px, 16px between parts; heading 28/36 regular in the display font; lead 16/24 in the variant color | 24px × 16px padding, radius 16px |
| Fields | The sign-in page's outlined field: 52px high, radius 4px, 16/24 ([sign-in.md](sign-in.md)); a select of the same height | The same, full width |
| Browser's proposals | Language, formats and time zone in three boxes, 8px × 12px, outlined in `--ow-color-outline-variant`, radius 8px; a 12/16 note under them | One under the other |
| Buttons | 40px high, radius 20px, 14/20 medium, 24px side padding; the main one filled `--ow-color-primary`, others outlined; at the end of the row | The same, wrapping |
| The agent's first words | 16/24 on `--ow-color-primary-container`, radius 16px, 16px × 20px padding, a letter about every 30ms | The same |
| A folded choice | One line, 14/20, outlined, radius 16px, 12px × 16px padding, opened in place | The same |
| Features | A row per feature, outlined, radius 16px: an 18px check box, its name 14/20, what it does, the model it would use and, for one that runs by itself, what it sends, each 12/16 | The same |
| Motion | A step turns into the next: the coming page fades in from 8px below, 240ms, `cubic-bezier(0.2, 0, 0, 1)` unless the pack names `--ow-motion-easing`; only opacity and transform move | The same |
| Reduced motion | No transition, no drift, the words there whole | The same |
| First-day samples | In the completed setup card, the two native editor links measure 212×42 and 184×42, side by side with an 8px gap. The first label names the document and the second names the sheet. | The same links wrap onto two rows with an 8px gap in the 358px-wide card. |
| Removing the samples | The completed card offers one action after the editor links, “Move samples to Trash”. After the action it reports how to restore files in Drive. The sample section stays hidden on later visits. | At 390×844 the button measures 195.4×40px and wraps with the links inside the 358px card. It can be activated with Enter. |
| Admin's list | Above the home cards, 24px below the lead: a card 1040px wide at most, white, outlined `#dadce0`, radius 8px, 20px × 24px padding; title 16/24 medium; a row per step left, 12px high padding and a line above, its title 14/20 medium, its state and what it keeps absent 12/16 in `#444746`; "Dismiss" as a text button and "Continue" as Admin's outlined button, 36px high | Radius 12px; the buttons under the text |
