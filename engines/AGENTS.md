# Working in `engines/`

This applies together with the [repository guide](../AGENTS.md).

This is the one place where the code is not TypeScript.

- An engine is Rust, in a directory of its own, behind a TypeScript interface that lives in the module using it ([decision 0006](../docs/decisions/0006-chat-and-meet-built-here.md)). Nothing outside that module talks to the engine.
- Take an existing open-source engine where one passes the evaluation of that decision, and write the evaluation down before any code. Write an engine here only when none passes.
- Only public releases ([decision 0005](../docs/decisions/0005-public-releases-only.md)).
- An engine has no knowledge of users or permissions. What it may do is decided before it is called.
- The plan: [README.md](README.md).
