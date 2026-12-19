# Working in `modules/`

This applies together with the [repository guide](../AGENTS.md).

- A module is one directory: `contracts/` (models, service interfaces, capability and event definitions; it depends on core only), `server/` and `client/`. Its plan is its `README.md`. Read that before anything else.
- Each side of a module is a package of its own: `modules/<module>/client` is `@open-workspace/<module>-client`, `modules/<module>/server` is `@open-workspace/<module>-server`, and `contracts/` will be `@open-workspace/<module>-contracts`. A side lists in its `exports` what others may use; the rest is its own.
- One work package at a time works in a module, unless the steps in its README are independent and say so.
- A module reaches another only through that module's `contracts/`: never its server, its client or its tables.
- A module registers what it offers: capabilities, events, resource types, settings, admin pages, context providers. It does not edit a list somewhere else. If it has to, report that as a defect of the platform.
- A side registers itself with the server or the page by the `openWorkspace` field of its package.json, and `pnpm new:module` makes both sides that way ([extending](../docs/guides/extending.md#registering-a-module)). A module whose place is made and which is not built yet is `planned` on both sides; its first work package removes that.
- A module is a feature people choose at install: `module.json` says its name, what it does, whether it is core and what it requires. Keep it true when the module changes.
- What a module draws works on a phone: in its desktop form, or with a `mobile` part of its own ([extending](../docs/guides/extending.md#on-a-phone)).
- Show each person's avatar and open the shared person card on hover, focus and tap. Follow the [workspace people standard](../docs/ui/README.md#people).
- A module owns its data. Its SQL is in `platform/database/<database>/<module>.ts`, for both databases, held together by one set of contract tests.
- Every capability goes through the pipeline, which asks who is calling and what they may do. No route and no tool goes around it.
