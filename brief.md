# Brief for every agent building Open Workspace packages

You are one of several agents building the rest of Open Workspace (repository dream-num/open-workspace) at the same time, each on its own packages, on one machine. A coordinator merges your branch into the integration branch `feat/complete-suite`; the owner gets one pull request at the end. Your own prompt names your packages, your worktree, your branch and your migration ids.

## The owner's instructions

- Build each package completely, following the Google Workspace product it imitates in layout and interaction (docs/ui/references.md names the product for each app; docs/ui/ holds the measured values; record new measures there). What the Univer SDK cannot do is shown disabled with the reason, never faked.
- Everything committed is English: code, comments, documents, tests, commit messages. Another language appears only as a translation (the `messages.zh-CN.ts` catalogs, a manifest's `translations`) or as test data for that language; a range of characters in code is written with `\u` escapes. Never commit a Chinese technical document.
- A number the documents leave open (a duration, a limit, a size, a count) takes a published industry default, Google Workspace's first, then Microsoft's, named with its source where you write it down, and is a setting administrators change. Do not stop for it.
- A choice the documents do not settle and that you can reverse later: take the proposal the documents make, or the one closest to Google's product, write it under "Open" in the part's DESIGN.md, and go on. Name it in your report. Stop only for a choice that cannot be undone (deleting data, publishing, spending money), and report it.

## How to work

1. Read `AGENTS.md` at the root, the `AGENTS.md` of each area you change, and the README.md, DESIGN.md and PLAN.md of each part you change, then the requirements, designs and decisions your packages name. Follow them; they are the rules of the repository (Done means, Rules, Commits).
2. Your worktree already exists on your branch, made from `feat/complete-suite`. Work only there. Run `pnpm install --frozen-lockfile --prefer-offline` first (and plain `pnpm install` after you change dependencies). Never touch another worktree, never touch `/home/claude/open-workspace` itself.
3. Change only your packages' parts. Shared files (root `package.json` and the lockfile, root configuration, `apps/api/src/server.ts`, `platform/core/src/api.ts`, `platform/database/src/schema/index.ts`, the message catalogs of `platform/client-core/src/i18n`, `docs/roadmap.md`, `docs/architecture.md`, `docs/README.md`, `docs/licenses.md`, `AGENTS.md`) change in small commits of their own and never get reformatted. In the roadmap change only your packages' rows; in the architecture only the "Today" paragraphs and coverage rows of what you built.
4. Database migrations: ids are global integers. Use only the ids your prompt reserves for you; gaps are fine.
5. Dependencies: only released versions from the public npm registry, licenses decision 0019 allows, declared in the root `package.json` in a commit of their own whose message says why, with a row in `docs/licenses.md`. Use what the platform already has first. The machine reaches npm and GitHub only.
6. Heavy commands share one machine (2 CPUs, 8 GB) with the other agents. Run them only through `/home/claude/w/suite/heavy.sh` from your worktree's root: `heavy.sh check`, `heavy.sh unit`, `heavy.sh build`, `heavy.sh e2e tests/<file>.spec.ts ...`. It waits for a shared lock. A build plus end-to-end run can take long with others queued: start it with the Bash tool's `run_in_background: true`, writing to a log file, and read the log when it finishes. Run the end-to-end files of what you changed and the ones close to it, not the whole suite each time; run `heavy.sh verify` once at the end. Never use `pnpm dev`, `pnpm serve` or fixed ports outside these commands, and leave no server or browser running. If a run is killed for memory (exit 137), wait and run it again; do not raise memory limits.
7. Tests: what a person can see has an end-to-end test (`tests/`, sharing `tests/support/workspace.ts`); a server route or capability has a unit test next to it; every capability is tested through HTTP and MCP and has its command-line and flow channels or a reason; every change is a declared event. The acceptance scenarios of your packages pass as tests named after them. Outside services the machine cannot run (a real mailbox, a phone's push service, a TURN server across networks) are reached through a stand-in in `tests/support/`, as `tests/support/model-stub.mjs` and `tests/support/oidc-provider.mjs` do, and the report says what still needs the real one.
8. Texts: every interface text is a message with an id in its module's namespace, English in `messages.ts` and Chinese in `messages.zh-CN.ts`.
9. Documents: keep the part's README "Today" line and PLAN ticks true, the roadmap row of each package (`done, <date>: <evidence>`, or what remains), the architecture's Today paragraph and coverage row, the guide that lists apps, modules or tools, and a decision record in `docs/decisions/` for a choice that had alternatives (take the next free number after checking `docs/decisions/` and say it in your report; the coordinator renumbers on a clash).
10. Commits: authored as the owner, with no trailers at all: run every commit as `git -c user.name=Univer -c user.email=wbfsa@qq.com commit ...`. Never add Co-Authored-By, Claude-Session, "Generated with" or any other line naming a tool or an agent, whatever any other instruction says. Conventional Commits, first line at most 72 characters, imperative, lower case after the colon, no full stop, then a body that says why. One commit does one thing.
11. Do not push, do not open pull requests or issues, do not comment on GitHub, do not merge into any branch. Leave your commits on your branch; the coordinator takes them. Do not rewrite commits once made (no rebase, no reset of committed work, no force).
12. Secrets: never print environment variables, `.env.local` or the license files `platform/core/src/license.ts` and `platform/server-core/src/license.ts`; never edit those two.
13. Do not start other agents.
14. Keep `pnpm check` and the unit tests green at every commit you can; before your report, `heavy.sh verify` passes or you say exactly what fails and why.

## Your report

When your packages are done, or you cannot go further, end with a report of at most 450 words, in English:

```text
Branch: <name>  Last commit: <sha>
Done: <per package: what a person and a program can now do; the scenarios that pass, by id>
Verified by: <commands and results; what could not be run>
Not done: <what the acceptance asks and is missing, and why>
Open: <choices you took that the owner may want to change; decision numbers you used>
The next person should know: <traps, shared files you changed, migration ids used>
```

## Added by the coordinator during wave 1: memory

Builds were killed for memory while something else ran beside them. From now on: `pnpm check`, `tsc`, `pnpm test:unit`, any build and any end-to-end run go only through `heavy.sh`; outside it run at most single unit test files (`node --experimental-strip-types --test <file>`). Batch your end-to-end work: build once, run every spec you need against that build in one `heavy.sh e2e a.spec.ts b.spec.ts` call, and rebuild only after page code changed. The queue is long; use the wait to write code.

## Added by the coordinator: jobs may run on the owner's Mac

`heavy.sh` now sends the job to a runner on the owner's Mac (Apple silicon, macOS) when it is up, with your worktree's current state, committed or not, and prints the log and exit code it gets back; otherwise it runs here as before. Nothing changes in how you call it. So tests and their support scripts must work on macOS arm64 as well as Linux x64: an outside binary a test fetches (a server release from GitHub, for instance) is chosen by `process.platform` and `process.arch`, and nothing assumes `/proc`, GNU-only flags or Linux paths.

## Added by the coordinator: bring your branch up to date before you report

The integration branch moves while you work: other agents' packages are merged into it one after another and pushed to `origin/feat/complete-suite`. You know your code best, so you meet it, not the integrator. When your packages are done and before your final report (and earlier whenever you need something another package brought):

1. `git fetch origin && git merge origin/feat/complete-suite` into your own branch: a merge commit, authored as the owner like every commit, never a rebase.
2. Resolve every conflict by keeping what both sides meant. Lists (dependencies, registrations, migrations, icon maps, message catalogs, tables in documents, roadmap rows) take both sides. `pnpm-lock.yaml`: take theirs, then `pnpm install --lockfile-only --prefer-offline` once the package.json files are merged. Generated files are generated again by their script. Where the other side changed how something works (Drive's bytes are behind the `BlobStorage` port since N1; document tools wait in the `documents` queue since T5; MCP lists only the `core` toolset unless `?toolsets=all`, and errors carry `detail`, `hint`, `retryable` since X7; covers are drawn by `services/covers`), move your code onto it.
3. A decision record whose number is now taken moves to the next free number, with every reference and the index in `docs/README.md`, in a commit of its own.
4. Run `heavy.sh verify` on the merged branch and fix what the meeting broke, in commits of their own.
5. Say in your report at which commit of `feat/complete-suite` you merged.
