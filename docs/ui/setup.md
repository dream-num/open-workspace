# The set-up pages

The pages the terminal's link opens and Admin's list of what is left (FR1, [requirements-first-run.md](../requirements-first-run.md); [Setup.tsx](../../platform/client-core/src/setup/Setup.tsx), [setup.css](../../platform/client-core/src/setup/setup.css), the models' steps in [Setup.tsx](../../modules/models/client/Setup.tsx), the list in [setup-list.tsx](../../modules/admin/client/setup-list.tsx)).

SET-027 gives first-run pages their own design. Google Workspace has no self-hosted installer to compare. The layout and motion of the production setup page were measured in Chrome on 2026-11-28 as described below. The remaining values come from the stylesheet. The list at the top of Admin follows its home cards ([admin.md](admin.md)); the Google Admin checklist remains unmeasured.

| Part | At 1440×900 | At 390×844 |
| --- | --- | --- |
| Page | `--ow-color-page`, 48px vertical and 24px horizontal padding; a radial wash of `--ow-color-primary-container` and `--ow-color-surface-container`, hidden until a model answers, then fading in over 1.2s and drifting slowly | 16px padding |
| Frame | A rail of 240px and a column of at most 560px, 48px apart, centered | One column; the rail becomes a line of the steps above the page, 16px apart |
| Rail | The product's set-up title 16/24 medium; one row per step, 8px × 12px padding, radius 8px, the title 14/20 and its state 12/16 in `--ow-color-on-surface-variant` (done in `--ow-color-primary`); the open step on `--ow-color-surface` with a 3px line at its start in `--ow-color-primary` | The rows side by side, the open one underlined 3px |
| A step | `--ow-color-surface`, 32px padding, radius 28px, 16px between parts; heading 28/36 regular in the display font; lead 16/24 in the variant color | 24px × 16px padding, radius 16px |
| Fields | The sign-in page's outlined field: 52px high, radius 4px, 16/24 ([sign-in.md](sign-in.md)); a select of the same height | The same, full width |
| Browser's proposals | Language, formats and time zone in three boxes, 8px × 12px, outlined in `--ow-color-outline-variant`, radius 8px; a 12/16 note under them | One under the other |
| Camera and microphone notice (NIT-04) | On the LAN HTTP page, Chrome 158 measured the note at 560 × 32px, with 12px text and 16px line height. The browser removes the notice on trusted HTTPS and loopback. | 358 × 32px at 390 × 844, with the same two lines and no horizontal overflow |
| Buttons | 40px high, radius 20px, 14/20 medium, 24px side padding; the main one filled `--ow-color-primary`, others outlined; at the end of the row | The same, wrapping |
| The agent's first words | 16/24 on `--ow-color-primary-container`, radius 16px, 16px × 20px padding, a letter about every 30ms | The same |
| Meet your Workspace Agent (FR2) | In Chrome, the person's 96×96px face sits beside the shape, body and eyes controls under the name and character. The step follows speech and precedes features. | At 390×844 the controls wrap below the 96×96px face, which uses its still image under reduced motion. The five step labels wrap into two rows and fit their cells. |
| Personal agent choices (FR2) | At 1440×900 the four starter skills fill two columns. The person’s effective rule and the organization’s limits identify who set them. | At 390×844 the skill cards form one column. The organization’s preview and confirmation fit without horizontal scrolling. [Browser case](../../tests/setup-preferences.spec.ts) |
| Identity conversation (SUT-05) | At 1440×900 the exchange and confirmation are 496px wide below the appearance controls. The name and character on the confirmation identify the exact proposal. | At 390×844 they are 326px wide. The reply field and the buttons wrap within the card, with the same still face under reduced motion. |
| Setup help (FR2) | Chrome measured the conversation panel at 560px wide, below the Steps and Ask the agent tabs. Each approval shows its concrete arguments above the two decision buttons. | At 390×844 the panel measured 358px wide. All three suggestions wrap within it. |
| A folded choice | One line, 14/20, outlined, radius 16px, 12px × 16px padding, opened in place | The same |
| Features | A row per feature, outlined, radius 16px: an 18px check box, its name 14/20, what it does, the model it would use and, for one that runs by itself, what it sends, each 12/16 | The same |
| Motion | A step turns into the next: the coming page fades in from 8px below, 240ms, `cubic-bezier(0.2, 0, 0, 1)` unless the pack names `--ow-motion-easing`; only opacity and transform move | The same |
| Reduced motion | No transition, no drift, the words there whole | The same |
| First-day samples | In the completed setup card, the two native editor links measure 212×42 and 184×42, side by side with an 8px gap. The first label names the document and the second names the sheet. | The same links wrap onto two rows with an 8px gap in the 358px-wide card. |
| Suspended checklist | On the 1440×900 first-day page, the snapshot explanation measured before native PostgreSQL updates were available and its inline Admin link occupy 496×38px. Pressing Enter on the link opens the current Admin steps. | At 390×844 the same notice wraps to 326×57px without horizontal scrolling. |

| Removing the samples | The completed card offers one action after the editor links, “Move samples to Trash”. After the action it reports how to restore files in Drive. The sample section stays hidden on later visits. | At 390×844 the button measures 195.4×40px and wraps with the links inside the 358px card. It can be activated with Enter. |
| Admin's list | Above the home cards, 24px below the lead: a card 1040px wide at most, white, outlined `#dadce0`, radius 8px, 20px × 24px padding; title 16/24 medium; a row per step left, 12px high padding and a line above, its title 14/20 medium, its state and what it keeps absent 12/16 in `#444746`; "Dismiss" as a text button and "Continue" as Admin's outlined button, 36px high | Radius 12px; the buttons under the text |

## Browser measurements (SUT-12)

On 2026-11-28, headless Chrome 158 on an Apple M3 Pro opened the production page with a fresh workspace and a test administrator. At 1440×900, computed styles gave a 240px rail, a 560px content column, a 48px gap and 32px of padding inside the step. At 390×844, the single column was 358px wide with a 16px gap and 24px vertical by 16px horizontal padding inside the step. The step radius was 28px and 16px respectively. Both headings measured 28px with a 36px line height.

With Chrome's fourfold CPU slowdown enabled, the administrator opened the speech and main model steps alternately six times at each viewport. A frame callback sampled intervals between the mounting of the incoming step and the end of its 240ms animation. These measurements exercise a slower browser main thread on the same laptop; they do not measure physical display presentation or a phone's GPU.

| Viewport | Frame intervals | Median | 95th percentile | Longest |
| --- | ---: | ---: | ---: | ---: |
| 1440×900 | 84 | 16.7ms | 16.7ms | 16.8ms |
| 390×844 | 84 | 16.7ms | 16.8ms | 16.8ms |

The [browser case](../../tests/setup.spec.ts) switches steps through the rail with reduced motion, checks that the incoming step has no animation, then switches back with normal motion and waits for the incoming step to reach its visible resting position. Timing samples are kept out of the pass condition so shared runner load cannot fail the functional check.

## Joining an invited workspace (SUT-08)

At 1440×900, Chrome measured the existing account-panel Join button at 59.5×40px. Accepting a shared document takes the signed-in partner straight into the native editor after the workspace reloads. The inviter kept that document open in a separate browser session. A person without an organization who accepted an invitation to a private document landed on the new organization's home page. These cases use the existing invitation controls. [The organization browser test](../../tests/organizations.spec.ts) captures the account panel before acceptance and the partner's editor afterwards.
