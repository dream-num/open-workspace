# 0047 Document tools wait their turn in a queue, and covers come from a service

Date: 2026-11-22. Status: accepted. Applies [decision 0016](0016-heavy-work-optional-and-queued.md) to what package T5 names: the headless Univer of the document tools, the conversions, and the headless Chromium that draws covers.

## Context

The document tools ([decision 0002](0002-document-tools.md)) open a whole document in a Univer without a page in the API's process and answer with what they read or changed; the board's conversion to PowerPoint ran in the request too; covers were drawn by a headless Chromium the API started. Decision 0016 asks heavy work to wait in queues, run off the request, with states a person sees, and keeps a browser out of the main install. The tools are called by assistants that wait for their answer, and are used as the steps of flows.

## Decision

1. **A call of a document tool is a task of the `documents` queue, and the call waits for it.** The task runs in the worker, beside the API or in a process of its own, with the queue's concurrency (`office.documents.concurrency`, 1 per process), a share per organization and a run of at most 6 minutes, Google Apps Script's limit for one execution. The call answers as it did, once its task ends. One that finds no turn within `office.documents.waitSeconds` (30 s, the time Apps Script gives a custom function) gives its place up and answers 503, having changed nothing. A call that already runs as a task, a flow's step, works where it runs. The alternatives were to declare the tools `execution: "task"`, which answers with a task to follow and would make every read of a cell a round of polling for an assistant and break every caller of today; and the models module's way, where the task only grants a turn and the work runs in the waiting process, which a worker that runs apart cannot serve.
2. **A task's answer is sealed for the call that waits.** What a tool answers can be what is in a document, and the organization's administrators see every task's output. The output is encrypted with AES-256-GCM under a key the call makes and hands the task in its input, which no list shows. The board's PowerPoint conversion is a task of the `exchange` queue in the same way.
3. **Covers are drawn by `services/covers`,** an optional service with its own package.json, lockfile and image, reached by `covers.serviceUrl` and an optional bearer token. The render page stays a product of the workspace's build, since it is made of the workspace's own theme and the SDK's packages the build has, and the service is given the built folder; its image builds it in a first stage. The workspace hands the page's browser license over with each cover, the license every browser of the workspace receives with its page. Without the service, covers are off with the reason `service`, `office.page.render` is not configured, and files show a plain page.

## Consequences

- Every call of an `office` tool is listed with the caller's tasks and in Admin › Reporting › Tasks, and adds a task's writes to the database; a deployment that sets `WORKSPACE_WORKER=off` runs a worker elsewhere or its tools wait and give up.
- The main install no longer has `@univer-cli/unit-screenshot`; the render runtime stays, as the headless Univer and the render page depend on it, and it brings no browser.
- The end-to-end tests install and start the covers service themselves. `pnpm features` does not offer the service yet; compose starts it with the profile `covers`.
- `WORKSPACE_RENDER_PAGE` is read by nothing any more and can be removed with the settings of `platform/server-core`.
