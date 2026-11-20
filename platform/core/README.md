# Core contracts

What every part shares and nothing more: the models two parts need to talk to each other, each with a runtime schema.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W1, W2, in the [roadmap](../../docs/roadmap.md) |
| Requirements | CORE-01, CORE-02, CORE-04, CAP-05, MONO-02 |
| Read first | [Architecture, section 5](../../docs/architecture.md#5-core-contracts) |
| Depends on | Nothing |
| Today | `platform/core/src/` holds routes, wire types and the file catalog's rules for files only. |

## Owns

- Ids, `ResourceRef`, `ExecutionContext`
- `CapabilityDefinition`, `EventEnvelope`, the configuration and admin contribution models
- The standard errors and the shared result shapes: cursor paging, conditional write, task handle

## Offers to others

- Types with JSON Schemas, and a contract test kit other parts run against their implementations

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W1 | Becomes a package. What is specific to files leaves for `modules/drive/contracts` | planned |
| W2 | The models above with schemas; the error set; the contract test kit. Proves AT-27, AT-37 together with `platform/server-core` | planned |
| Later | Versioning rules and the SDK for repositories outside this one (MONO-02) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- No database, no HTTP framework, no browser, no type of a domain
- A contract changes by addition. Changing a field is a package of work for both sides
- Every model has a schema, not only a TypeScript type
