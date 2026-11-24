# Localization: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## G2: Settings and their resolution

Needs: G1, W4, W6 and W7.

1. Register and validate the settings through the configuration service and deployment loader.
2. Resolve each field and record the skipped layers. Store the result with queued tasks using their existing actor metadata.
3. Open Settings through the account menu and administer organization and deployment settings under Admin › Account.
4. Publish changes through the outbox. On reload or refocus the page refreshes the caller's resolved settings.

The desktop Account and Calendar measurements and the workspace phone layout are recorded in [the settings comparison](../../docs/ui/settings.md). The remaining reference task in [#7](https://github.com/dream-num/open-workspace/issues/7) is to measure both signed-in Google pages at 390×844 in light theme.

Proves: GAT-01, GAT-05 to GAT-08.

Can run beside: G4.

## G3.1: Messages with ids

Needs: G1, and `platform/intl` G3.

1. Catalogs per module and language, built with the release; English and Simplified Chinese complete. Done: `messages.ts` and `messages.zh-CN.ts` in `platform/client-core/src/i18n` (the workspace), `modules/drive/client` and `modules/office/client`, which also has the menus' `menus.zh-CN.ts`; each module registers them in its manifest and a language's catalogs load when it is first used
2. Moving the page's texts to ids, module by module. Done in one step before the work was divided, as the roadmap asks; template content and the sample files are messages too, so a new file starts in its maker's language
3. The other 17 languages in place: listed with their direction, falling back to English, marked `fallback`, not offered in the language menus. Done in `platform/core/src/localization.ts`; the editors load Univer's packs only for the two offered, and the rest are added when the 17 are finalized

Left for later: a new spreadsheet's first sheet is still named "Sheet1" in Chinese, a name Univer gives; the server's messages come with the first server text a person reads.

Proves: GAT-09, GAT-10.

## G3.2: Managed packs

Needs: G3.1, G2.

1. Packs an administrator publishes (`managed`), with versions and rollback. Built: `localization.catalog.*` on both databases, the published event, `catalogRevision` naming the pack, Admin › Account › Language packs; a managed language is not offered yet (DESIGN.md, Open)
2. Overrides and a glossary per organization, validated like a pack. Built: an override pack checked like any other, with the organization's glossary (the one translation uses, A3) checked as warnings; the page shows an override only while its source is current
3. The other 17 languages finalized at once, reviewed, and offered. Not done: it needs people to translate and review

Proves: GAT-03 (partly: coverage counts only reviewed texts of the current source; the ten languages' real translations are step 3), GAT-08 (`apps/api/src/language-packs.test.ts`, `tests/language-packs.spec.ts`), GAT-11 (`tests/language-packs.spec.ts`).

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
