# Working in `apps/`

This applies together with the [repository guide](../AGENTS.md).

- An app here is an entry point: it puts packages together, reads the environment and starts. It holds no business logic.
- These are the only places that name which modules are installed. Changing such a list is a small commit of its own.
- `apps/web/src/apps/` holds the list of the installed apps and nothing of an app itself: an app is the `client/` side of its module.
- The plans: [web](web/README.md), [api](api/README.md), [collab](collab/README.md), [worker](worker/README.md), [cli](cli/README.md).
