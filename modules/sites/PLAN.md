# Sites: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## S1: Sites without binding

Done. Needs: W5, W6.

1. Projects, files, drafts; the separate origin and the frame; preview and release
2. The bridge with its checks
3. Drafts from programs: `sites.project.updateFiles` based on a version, with conflicts, previews and proposals; the command line's `sites push` and `publish`
4. The draft's editors, publishers and viewers in the Share dialog; publishing and restoring; `sites.programsPublish`

Needs also: W9 for the command line.

Proves: SAT-06, SAT-12, SAT-14 (its Copilot step once C1 is there), SAT-18 steps 1 and 2.

## S2: Binding on the server

Done. Needs: S1.

1. `DataBinding` with stable targets; query, mutate and export as the visitor
2. The list and the form: fields by header with types, the fields the server fills, appending through collaboration as the visitor, submissions once
3. The validator, and publishing that names bindings to repair

Proves: SAT-08, SAT-10, SAT-11, SAT-15, SAT-16, SAT-17, SAT-18 step 3.

## S3: Binding in the browser

In progress. Needs: S2, W8, and for step 2 a place in client-core where the office client offers a sheet engine joined to collaboration to another app's page, since the Sites client may not use Univer itself.

1. Done through the server: a list follows its sheet as changes are saved (the live channel's `files.file.saved`), changes a record's writable fields in place as the visitor's change through collaboration, refused with what it holds when someone changed it since (`sites.binding.mutate` with `update`); a visitor who may not edit tries values, worked out by the headless engine and saved nowhere (`sites.binding.try`); an open page asks every 4 seconds whether access stands (`sites.binding.check`)
2. Not started: the engine in the visitor's browser, joined to collaboration, so values and formulas change without asking the server, and trying values stays in the browser; the inspection view

Proves: SAT-07 and SAT-15 step 2 with the page open, by step 1 (`apps/api/src/sites-live.test.ts`, `tests/sites.spec.ts`).

## S4: The company home

Done; step 2 moves the Site into a team Drive named "Company home" through Drive's capabilities. Needs: S1, W13, W15.

1. Admin › Sites: designate a Site, its name, logo, theme, navigation, audience and publishers (`sites.home.designate`, `update`)
2. The Site moved into a team Drive of the organization (W15), managed there and in Admin › Files
3. The entry: the shell's header and navigation around the release's frame, the theme passed through the bridge, items hidden from those who cannot open them
4. Landing after sign-in, on by default, and its switch

Proves: SAT-13.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
