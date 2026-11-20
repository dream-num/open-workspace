# Localization: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## G2: Settings and their resolution

Needs: G1, W4, W6.

1. The definitions on the configuration service, with their scopes, locks and the deployment's variables
2. The resolver and its trace; the context in the `ExecutionContext` of requests and in queued tasks
3. Settings › Language and region; the Admin pages for the organization and the deployment
4. The events when settings change, and caches keyed by organization and version

Proves: GAT-01, GAT-05 to GAT-08.

Can run beside: G4.

## G3: Language packs

Needs: G1, G2, and `platform/intl` G3.

1. Catalogs per module and language, built with the release (`bundled`) or published by an administrator (`managed`)
2. Overrides and a glossary per organization, validated like a pack
3. Moving the page's texts to ids, module by module, each in its own commit that changes only texts
4. The 19 languages with their states; the ten of the first batch reviewed

Proves: GAT-03, GAT-08 to GAT-11.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
