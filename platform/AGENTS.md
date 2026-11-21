# Working in `platform/`

This applies together with the [repository guide](../AGENTS.md).

Everything else is built on these parts, so a change here reaches everyone.

- One small commit per change, saying who needs it and why it cannot live in a module.
- Run the full `pnpm verify`, and have an agent that did not write the change read it before it is merged.
- No part here knows a domain. A type that names files, mail or sites belongs to that module's contracts.
- Contracts change by addition. Removing or changing a field is a package of work that includes everyone who uses it.
- The plans: [core](core/README.md), [server-core](server-core/README.md), [client-core](client-core/README.md), [database](database/README.md).
