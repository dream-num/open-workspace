# Interface packs: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## U1: Tokens

1. Write the semantic token set from what the four stylesheets and `modules/office/client/theme.ts` use today, with the values they have
2. Replace every color, font, radius and control height in the stylesheets by a custom property made from it; the `--g-…` names go
3. Make the Univer theme from the same set, and the theme of the render page
4. Add a dark set and the contrast check; list what the theme does not reach inside Univer's own panels

Proves: The screens compared in [docs/ui/](../docs/ui/README.md) look as before, by screenshot at 1440×900 and 390×844; the contrast check passes for light and dark; the 21 end-to-end tests.

Can run beside: W1, D1. It changes stylesheets and one theme file.

The token set, the shared shell and home styles, and the editor and renderer theme adapters are in the first pull request. The Drive and editor styles now use the pack for colors, fonts, control heights and radii. The check covers all four stylesheets. Localization settings now use the same palette directly. The legacy aliases have been removed. Signed-in Drive and Docs comparisons remain open.

## U2: The Google pack

Needs: U1, W1.

1. Separate each editor's commands from their arrangement; the command catalog and its check at start
2. Give the shell, the editor shell and the home page named places, and move Google's layout into frames
3. List the components' class names as the skin's contract, with the check
4. `interfaces/google` as the first `InterfacePack`; `apps/web` installs it

Proves: The end-to-end tests without a change to any of them; the first script within its budget.

Done. Step 1: `platform/client-core/src/ui/arrange.ts` (catalog, arrangement, placing with its problems) and `editor/arrangement.ts` (the pack asked when an editor opens, problems warned once), tested in `ui/arrange.test.ts`. Step 2: `frames/places.ts` and the frames `ShellBarFrame`, `EditorFrame`, `HomeFrame`, filled by the product bar, the editor shell and the product home; Drive's own bar is Drive's and was not moved. Step 3: `skin.ts` with `skin.test.ts`. Step 4: `interface.ts` (`InterfacePack`, `INTERFACE_CONTRACT`, `installPack`, `loadSkinPart`) with `interface.test.ts`, `google/index.ts`, installed by `apps/web/src/main.tsx` and `embed.tsx`.

Google's frames, shell/home stylesheets, chunk-loaded component stylesheets and navigation all live in `interfaces/google`: `google/frames/`, `google/skin/shell.css`, `home.css`, and the seven lazy `skin.parts` (`editor.css`, `sharing.css`, `people.css`, `panels.css`, `embed.css`, `voice.css`, `knowledge.css`), `google/tokens.ts`, and `google/arrange/navigation.ts` (launcher, product home drawer, Drive's side navigation and Drive's New menu, tested in `apps/web/src/navigation.test.ts`). The client core keeps only `base.css` (with the print-restriction rule) and the non-Google `setup/setup.css`. Verified with `pnpm check`, `pnpm build` (entry script 4.3 KB gzip), Node unit tests, and 65 unchanged Chrome Playwright tests across 13 specs (`drive`, `home`, `editors`, `design-tokens`, `languages`, `brand`, `sharing`, `embed`, `people`, `extensions`, `mobile`, `voice-device`, `chat-recipients`).

## U3: A second pack

Needs: U2. It waits until the default suite is complete.

1. A pack that follows Microsoft 365: its own tokens and skin, a ribbon as the arrangement of the editors, and the editor frame that holds it. Measured on the product as [docs/ui/references.md](../docs/ui/references.md) asks, without its marks
2. Which packs an organization offers and which one its people start with, as configuration; a person's own choice among those offered, as a preference

Proves: The same end-to-end tests pass with the second pack chosen.

## U4: Brand

Needs: U1, W6.

1. The brand as configuration of an organization: definitions, limits, defaults
2. Its page in Admin, with a preview; refusing values that cannot be read

Proves: The "change brand and navigation" example of EXT-10, as an acceptance test.

Done. Step 1: the settings `workspace.brand.*` with their limits and defaults (`platform/server-core/src/config/brand.ts`), the pack's `shape` and `font` contexts and what follows a brand's color (`tools/tokens.mjs`, `google/tokens/`). Step 2: Admin › Account › Brand (`modules/admin/client/brand.tsx`), which wears the draft as its preview and cannot save a color the server measures as unreadable. The example runs as `apps/api/src/brand.test.ts` (HTTP and MCP, SQLite and PostgreSQL) and `tests/brand.spec.ts` (the page).

## U5–U9: Regions, components, organization choice, multi-palette themes, and the Slack pack

See [docs/design/interface-packs.md](../docs/design/interface-packs.md) and [decision 0107](../docs/decisions/0107-interface-packs-slack-and-organization-choice.md) for the complete technical design and per-package briefs:

- **U5**: Google pack visual & geometric baseline (`tests/interface-baseline.spec.ts`).
- **U6**: Persistent `AppShell` + declarative `<PageSurface>`, `@layer` cascade, scoped drag vars, and full U1 color-literal sweep.
- **U7a & U7b**: Performance-first component layer (Base UI + native `<select>` with `base-select`), core app migration, and removal of `@material/web` & unused `lucide-react`.
- **U8**: Standalone `pnpm features` pack install, O(1) lazy pack boot, `workspace.interface.{pack,theme,palette}`, Admin › Account › Interface, `account.appearance.*`, `chat.message`, and `tests/perf/ui-shell.mts`.
- **U9**: Standalone `@open-workspace/interface-slack` (default Blue + `slate`/`emerald`/`plum` Light/Dark), multi-pack token tooling, `docs/ui/slack/`, and dual-pack E2E regression.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
