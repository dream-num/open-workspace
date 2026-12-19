# 0125. Share maintenance without sharing credentials

## Decision

A public-facing assistant runs as a service of one organization. A department is an optional owning unit inside that organization. Each service has one responsible member. An active internal member may maintain a particular profile from another department by an explicit editor grant. Organization and department administrators manage services within their current administrative assignments. These are assignments on the existing resource and privilege services. The personal agent remains bound to its person.

The alternative of giving every maintainer a department administration role would expose unrelated people and services. An independent list of maintainers would duplicate access decisions and make exits hard to audit. Identity registers a shared-agent resource with Authorization, a duty provider with Memberships and a transfer provider with Handovers. Authorization owns direct grants and their events. The profile and the responsible person use the service account's existing version. Migration 871 leaves existing accounts at the organization root on both databases.

## Consequences

- **Prepare and carry out** (AGF-031, AGP-033, AGP-040). Creating a shared agent issues no external credentials. The service starts without file or space grants. Name, purpose, appearance and a predefined writing style are editable. Only managers change its home space and its maintenance assignments. A change of responsible person consumes the successor's redundant maintenance grant. The security console retains its separate credential and scope controls.
- **Review** (OFF-001, ENT-014). Removal, offboarding and guest conversion require transfer of outstanding responsibilities. Suspension is always available. Leaving or suspension removes direct maintenance grants in the membership transaction. A returning employee needs a fresh grant. The service retains its identity, resource grants and audit trail.
- **Discuss** (AGH-004, AGH-010). A service appointment in Chat follows its explicit space authorization. Only a reader issued by Chat for that exact live appointment can use the space's common history. An appointer's personal files, memory, decision log and authority do not pass to a service. A personal appointment still ends when its appointer leaves.
- A maintainer may inspect the service's activity with the same visibility checks as other activity views. Files, knowledge sources, workflows, external delivery and approvals retain their existing permissions and review routes. Profile editing does not expose executable instructions or tool grants.
