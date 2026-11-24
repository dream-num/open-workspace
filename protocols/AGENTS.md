# Working in `protocols/`

This applies together with the [repository guide](../AGENTS.md).

- An adapter turns capability definitions into one protocol's form. It carries no business rule and no check of its own: the meaning of a capability is the same in every protocol.
- State the version of the protocol that is supported, and test against it. "Follows the specification" is not "is compatible".
- A credential a client presents here is never passed on to another system.
- The plans: [http](http/README.md), [mcp](mcp/README.md), [ag-ui](ag-ui/README.md), [a2a](a2a/README.md).
