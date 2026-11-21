# Working in `interfaces/`

This applies together with the [repository guide](../AGENTS.md).

A pack decides how the workspace looks and where its commands sit. It decides nothing else.

- A pack holds no business logic, defines no command and no capability, and grants or removes no permission. Hiding an entry forbids nothing.
- Colors, fonts, radii and control heights come from the pack's token set. A stylesheet that writes one of them out as a number or a color fails the check.
- A skin styles the class names listed in `platform/client-core` and no others.
- A pack follows a reference and says which. The pack `google` follows [docs/ui/](../docs/ui/README.md); the rule for following a product, and for not copying its marks, is in [docs/ui/references.md](../docs/ui/references.md).
- Every pack passes the same end-to-end tests. A test finds things by role and label, never by a class of one skin.
- The design: [docs/design/interface.md](../docs/design/interface.md). The plan: [README.md](README.md).
