# 0019 Licenses: nothing that forbids commercial use

Date: 2026-11-21. Status: accepted. Narrows [0006](0006-chat-and-meet-built-here.md) (search: Meilisearch only as its Community Edition), settles the open FFmpeg build of [0015](0015-calls-meetings-and-minutes.md), and makes Valkey the default of the Redis that [0017](0017-several-machines.md) asks of a cluster. [0066](0066-mit-source-license.md) records the later decision on the project's own license.

## Context

On 2026-11-21 the owner of the project asked that the whole project, and above all what it is built on, use no library under terms that forbid commercial use, Univer apart, and asked for a check.

The check covered the 704 packages installed today, the lockfile's packages for other platforms, the container files, the fonts and icons, and every outside component the documents plan. What is installed is clean: apart from Univer's packages, everything is under permissive licenses, two fonts are under the SIL Open Font License, a build tool (lightningcss) is under MPL-2.0 and the browser tables of the build (caniuse-lite) are under CC-BY-4.0. No package needs to go. The plans had six things to correct:

| Found | Why it matters |
| --- | --- |
| Redis, required in every cluster (0017) | Since 7.4 Redis is under RSALv2 or SSPLv1, both source-available; since 8 also under AGPLv3. Valkey, the Linux Foundation's fork, stayed under BSD-3-Clause and speaks the same protocol |
| MinIO, named as the object store for one's own machines | AGPLv3; its community edition stopped publishing binaries and images in October 2025, went into maintenance in December 2025 and was archived in February 2026 |
| The FFmpeg build of the recorder, left open in 0015 | A build with `--enable-gpl` or `--enable-nonfree` brings GPL or non-redistributable parts into the image |
| The models of the optional speech and model services | Model weights have licenses of their own, from permissive to non-commercial, and nothing said which may be offered |
| Meilisearch, named for search beyond the database in 0006 | The Community Edition is MIT; the Enterprise Edition is BUSL-1.1 and may not be used freely in production |
| "Product Sans" first in Drive's logo font stack | A proprietary font. It was never shipped, only used where a machine has it installed. Google Sans and Google Sans Flex, by contrast, are now under the Open Font License |

The entry inside Nextcloud (W11) is a Nextcloud app, and Nextcloud's apps are AGPL like Nextcloud. The repository itself has no license file yet.

## Decision

1. **The rule covers everything the project depends on, ships, installs, downloads or names as a default**: npm packages, development tools included; Rust crates; the optional services and their images; binaries such as FFmpeg; model weights its catalogs offer; fonts, icons and data. Univer's packages are under Univer's own terms, which the project has ([0007](0007-development-license.md)), and are left out.
2. **Allowed**: permissive licenses (MIT, Apache-2.0, BSD, ISC, BlueOak, 0BSD, Zlib and the like); fonts under the Open Font License; data under CC-BY with attribution; MPL-2.0 files used as published.
3. **Never**: terms that forbid or limit commercial or production use (CC-BY-NC, PolyForm Noncommercial, research-only model licenses, BUSL); source-available terms (SSPL, RSAL, the Elastic License, Commons Clause); proprietary software; anything without a stated license.
4. **Copyleft stays out of the workspace's code and images.** GPL, AGPL and LGPL code never enters the workspace's packages, the page or an image the project builds. An LGPL native library comes in only by a named exception, unmodified and dynamically linked or run as a program of its own, as FFmpeg in the recorder. A server under a copyleft license that a company runs itself, and that the workspace reaches only over its protocol (Nextcloud, Redis 8 under AGPLv3), is the company's choice and works; the project never makes one its default, ships it, or tests against it alone.
5. **The defaults that follow**:
   - The cluster's bus is **Valkey** (BSD-3-Clause), 7.2 or later. The workspace speaks the Redis protocol through the `redis` client (MIT), which the Univer SDK's adapter accepts, so Redis itself or a managed service works too.
   - The object store for one's own machines is **SeaweedFS** (Apache-2.0), the one the project names and tests beside the cloud stores; Ceph's object gateway for large ones. MinIO is no longer named.
   - The recorder's **FFmpeg is an LGPL build**: no `--enable-gpl`, no `--enable-nonfree`; Opus, VP8, VP9 and AV1, H.264 only through OpenH264; no x264, x265 or fdk-aac. The default recording keeps the codecs WebRTC already sends and needs no encoding. Patents on codecs are a separate question, raised with R5.
   - Search beyond the database: Tantivy, or **Meilisearch's Community Edition** (MIT), never its Enterprise Edition.
6. **Models.** The catalogs of `services/speech` and `services/llm` offer only models whose license allows commercial use, each recorded with its source, version and license, and attributed where the license asks: SenseVoice and Paraformer come under the FunASR model license, which allows use and sharing on condition that the source and the models' names are kept. A model under non-commercial or research-only terms is never offered. What a company loads on a model server of its own is its choice; the workspace shows the license where it knows it.
7. **Checked, and noticed.** `scripts/licenses.mjs` runs in `pnpm check` and refuses a package whose license its list does not allow; a license is added to the list only with this record's reasons, and a package only as a named exception with its own. The build writes `dist/third-party-licenses.txt`, the notices of every package a deployment runs with, which the server hands out beside the page. Each optional service runs the same check over its own lockfile when it is made, and its image carries its notices.

## Consequences

- [licenses.md](../licenses.md) lists what is in, what is planned and under which license, and is kept true with every new dependency.
- The design of several machines, the preparation, the roadmap (N1, N3, N4, R5) and the requirements on calls (1.4) name Valkey and SeaweedFS and the LGPL build of FFmpeg.
- Drive's logo no longer names Product Sans. Shipping Google Sans and Roboto, both under the Open Font License, so that the page looks the same on every machine, joins the tokens of the interface (U1), measured against Google's.

## Open

- The project's own license. Everything it depends on is permissive, so any choice stays open.
- The entry inside Nextcloud. Proposal: a Nextcloud app under AGPLv3, as Nextcloud's apps are, in a repository of its own, reaching the workspace only over HTTP, so that nothing of the workspace depends on it. To settle with W11.
- Whether Admin shows the notices as a page, as Google's products have "Open source licenses".
