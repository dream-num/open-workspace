# 0007 The Univer development license comes with the repository

Date: 2026-11-20. Status: accepted. [0066](0066-mit-source-license.md) records the later decision on the project's own license.

## Context

The editors and the server-side SDKs are Univer's commercial packages. Without a license the editors and the covers carry a watermark and the server allows ten exports a month.

Until now the repository held no license. `pnpm license:sync` fetched the runtime development license that the public [univer-workspace](https://github.com/dream-num/univer-workspace) repository ships and wrote it to a git-ignored `.env.local`, and the rule was that a license is never committed. Somebody who copied the repository saw the watermark until they found that command, and whether a build or a test run was licensed depended on whether that file was there.

univer-workspace carries that license in its own source, as generated files. dream-num issues the license, and the owner of this project confirmed on 2026-11-20 that this project may carry it the same way.

## Decision

1. **The Univer runtime development license is part of the repository**, in two generated files. [shared/license.ts](../../platform/core/src/license.ts) holds the browser runtime license: the editors use it, and the server hands it to the page that draws covers and to the Univer it runs without a page. [server/core/license.ts](../../platform/server-core/src/license.ts) holds the pair that the server-side Collaboration and Exchange SDKs verify.
2. **It is the license univer-workspace ships and no other.** Univer accepts it on `localhost` and `127.0.0.1`, and it rotates every 90 days. `pnpm license:sync` rewrites the two files from univer-workspace, and whoever runs it commits them. Nobody edits them by hand.
3. **A deployment's own licenses replace it and stay out of the repository**: `VITE_UNIVER_LICENSE` when the page is built, and `UNIVER_LICENSE` with `UNIVER_LICENSE_KEY` for the server, set as a pair. They live in `.env.local`, as client secrets do.
4. **Committed does not mean shown.** The content of the two files is not printed, logged, or written into a document, a commit message or a shared note. That part of the rule for secrets stays as it was.
5. **It is not the license of this repository's source.** The repository has none yet. Which one it gets is a separate choice, to be made before the repository is public.

## Consequences

- A copy of the repository runs licensed on `localhost` and `127.0.0.1` with nothing to set up, and so does every build and test run.
- The license in the repository runs out. A server that starts with one that has run out says so, and its exports go back to ten a month until `pnpm license:sync` has been run and its result committed.
- Whoever can read the repository can read this license. That is what was allowed, for a license that works on `localhost` and `127.0.0.1` only.
- The built page contains the browser license, as it did whenever the variable was set: a browser license is in the page by its nature. The server's pair is in `server/core`, which the page cannot import; `pnpm check` holds that boundary.
- The server no longer leaves it to the SDKs to find a license in the environment. It reads the settings once and hands the SDKs the pair. A deployment's own pair that the SDK refuses stops the server with the reason on one line.
- Not verified: what the SDKs do with a license that has run out. Their types report that as a state, `expired`, and the server's note at start is written for it. No license that had run out was at hand to try it with.
