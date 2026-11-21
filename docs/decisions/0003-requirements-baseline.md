# 0003 The requirements document governs

Date: 2026-11-20. Status: accepted. Item 5 is replaced by [0004](0004-postgresql.md). Item 2 is replaced for chat and meetings by [0006](0006-chat-and-meet-built-here.md). The language of the requirements in items 1 and 6 is replaced by [0014](0014-requirements-in-english.md): they are English now.

## Context

Until now the project followed an informal brief: build a self-hostable suite that looks and works like Google Workspace, with Drive and the Univer editors first and a video editor, an image editor, meetings, chat and mail to follow as applications of its own. The architecture grew from that brief, one work package at a time.

[requirements.md](../requirements.md) (version 1.2) replaces the brief. It describes a workspace platform that modules plug into, with priorities and fifty acceptance scenarios. It disagrees with the brief in places, and it leaves some choices open. The owner of the project settled the ones below.

## Decision

1. **The requirements document governs.** [architecture.md](../architecture.md) describes how the system meets it and is wrong wherever the two disagree. The requirements stay in their original Chinese, unedited, so that their ids keep meaning what their authors wrote.
2. **Connectors before self-hosted communication modules.** Mail, chat, contacts, calendar and meetings get their contracts first and connect to services a customer already has. Building our own implementations comes later and only on demand. The image editor and the video editor stay on the roadmap as ordinary modules: a resource type with an opener.
3. **The Google-like interface is the default client's rule, not the platform's.** The default client keeps following Google Workspace's layout and measures. The backend does not assume that client, and a customer may replace or embed it.
4. **The environment prefix stays `WORKSPACE_`.** The requirements use `UVW_` as an example. The variables that exist keep their names, and new ones follow the same prefix with the module's namespace after it.
5. **SQLite first.** The requirements recommend PostgreSQL for the first version and allow another choice that keeps their meaning. [Decision 0001](0001-stack.md) stands: SQLite now, behind repository interfaces, with PostgreSQL as the path for larger deployments.
6. **Documentation is in English.** Every document in the repository is English except the requirements. [docs/README.md](../README.md) says which document answers which question.
7. **The code follows in stages.** Nothing is restructured in one go. Each step of the migration in the architecture document is a work package, and features keep shipping between them.

## Consequences

- The earlier roadmap's application packages for chat, meetings and mail are replaced by module contracts and first providers, in the requirements' second phase.
- Much of the requirements' first phase is not built: organizations, authorization, the capability registry, configuration and Admin, events, collaboration. The architecture document's coverage table keeps that visible.
- Terms the requirements use and the code does not have yet (Worktree, UaC, Admin contribution) are defined in the architecture document where they first matter. UaC is read as changing documents by script; [decision 0002](0002-document-tools.md) explains why that waits for an isolated runtime.
