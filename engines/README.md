# Engines

What costs performance, written in Rust and kept behind TypeScript interfaces. Nothing is here yet.

| | |
| --- | --- |
| Work packages | M2 first, in the [roadmap](../docs/roadmap.md) |
| Decision | [0006](../docs/decisions/0006-chat-and-meet-built-here.md), which lists the candidates; [0001](../docs/decisions/0001-stack.md) |
| Depends on | Nothing in the repository |
| Today | The only Rust the product runs is inside Univer: its formula engine and its conversion |

## Owns

- One directory per engine, each a Rust project of its own
- How engines are built, tested and shipped with the server

## Offers to others

- A process or a library with a narrow interface, used by exactly one module through a provider

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| M2.1 | The evaluation of a media engine for Meet, written down, and the first engine directory | planned |
| With the first engine | How Rust is built and tested in CI, and how its binaries reach an installation | planned |
| Later | Engines for transcoding, for search, for delivering messages, and the isolated runtime for Workspace Script, each when its module asks for it | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- See [AGENTS.md](AGENTS.md)
