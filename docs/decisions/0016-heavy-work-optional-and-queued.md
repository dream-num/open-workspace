# 0016 Heavy work is optional, outside first, and queued

Date: 2026-11-21. Status: accepted. Replaces, for heavy engines, the words of [0006](0006-chat-and-meet-built-here.md) that an engine comes with the product's one install (item 4, and the first criterion of item 5). Replaces item 3 of [0015](0015-calls-meetings-and-minutes.md), and moves the media process of its item 2 into an optional service.

## Context

[Decision 0006](0006-chat-and-meet-built-here.md) asked every engine to come with `pnpm install`, so that nobody who installs the workspace sets up a second service. [Decision 0015](0015-calls-meetings-and-minutes.md) followed it: mediasoup in the main install, and sherpa-onnx with its models as the default speech recognition in the worker.

On 2026-11-21 the owner of the project set the opposite direction for what is heavy: deploying models and the like should be optional packages as far as possible, connecting to outside services comes first, and waiting and queuing must be done well. The requirements already lean that way: few components are required by default, and outside identity, search, queues and model services join as needed (NFR-06); heavy work never holds the API (NFR-03).

## Decision

1. **What is heavy.** A model run locally (speech, language, embeddings, recognition of text in images), a media engine, a recorder or transcoder, a headless browser, anything that brings native binaries of tens of megabytes or a GPU, and work that takes seconds to hours.
2. **Heavy capabilities are providers, and the default provider connects to an outside service** over a published protocol: an OpenAI-compatible API for speech and for models, a media service by its URL. The service may be a cloud, one the company already runs, or one of this project's optional services. The main install carries no heavy engine, and nobody has to deploy a model to use the workspace.
3. **The project's own engines are optional services.** Each lives under `services/<name>` with its own package.json and lockfile, outside the main workspace's install, and its own container image; it speaks the same protocol as the outside services it can stand in for, so choosing one or the other is configuration. `pnpm features` offers them, not chosen by default, and compose profiles start them beside the workspace, so a light deployment on one machine still comes up with one command. The first three are planned by the requirements on calls: `services/media` (mediasoup), `services/recorder` (FFmpeg) and `services/speech` (sherpa-onnx behind the OpenAI-compatible transcription API).
4. **Heavy work waits in queues.** It runs as durable tasks, never inside the request that asked for it, with states a person can see: queued with its position, running, waiting for the provider, retrying, done, failed, cancelled. Each provider has a concurrency limit, a rate limit that honors `Retry-After`, timeouts, retries with backoff and jitter, and a circuit breaker; each organization has a fair share and quotas; a queue has a length limit and refuses new work with a clear answer rather than slowing everyone. Work a person is waiting for on a page goes before batch work. Tasks survive restarts, can be cancelled while waiting, and are idempotent. Real-time media is not queued: its capacity is checked when a call is created or joined.
5. **An engine is evaluated** on its license, public releases ([0005](0005-public-releases-only.md)), maintenance, a container image that runs on the light tier's machine, and an interface narrow enough to sit behind a provider; installing with the main `pnpm install` is no longer asked of a heavy one.

## Consequences

- A platform package joins the roadmap: W14, tasks and queues. Recording, transcription and minutes (R5 to R7), Copilot (C1), and the conversions and covers of today build on it, and it shares the worker process with W7.
- The requirements on calls become version 1.2: speech recognition connects to an OpenAI-compatible service first and sherpa-onnx is the optional local service; the media service and the recorder are optional services; RTC-061 and RTC-062 state the rule and the queues; RTC-059 is a light main install instead of one install.
- What runs today is measured against the rule: the headless Chromium that draws covers, and the headless Univer of conversion and the document tools, run in the API process. Package T5 moves them onto the queue, and the Chromium into an optional service; until then they stay as they are, and a file without a cover already shows a blank one.
- Chat's homeserver (M1) is an optional service of the same kind; the verification M1.0 asks for its image and one-command start, not for it to come with `pnpm install`.
- The main repository's `pnpm install` downloads no model and no media worker.
