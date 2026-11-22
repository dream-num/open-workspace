# 0050 Expressions and verification for Flows

The server and the editor share the TypeScript interpreter and document tree in `modules/automation/contracts`. They evaluate the Open Workflow jq subset used for field references, conditions, arithmetic, and list and object construction. Keeping evaluation in the same package lets the editor show the same names and values as a run. It also avoids a jq process on the server or a separate WebAssembly dependency in the browser.

The function list is explicit. The `test` function accepts literal text with optional start and end anchors. An unsupported pattern reports an expression error. File content never supplies executable JavaScript.

Before activation, the verifier checks each step through the capability registry with the caller's context. Modules can contribute findings about inputs and resources. During test runs, commands marked previewable receive the preview context even if their task pointer was among the confirmed steps. Other commands require the caller's confirmation before they run.
