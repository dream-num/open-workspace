# Public client design

The release build composes the installed API modules with accounts enabled and reads the actual OpenAPI route. It runs openapi-typescript against that document and compiles a small ESM fetch wrapper. A consumer gets the generated operations, checked capability inputs and typed results. Only capability POST paths contribute callable IDs. Generator dependencies stay in the build.

The wrapper sends credentials provided by the caller and passes through its abort signal. It keeps the operation's input, result and pagination fields as the server defines them. The `Idempotency-Key` option is available to commands. The caller decides when to repeat an operation. The packed package is tested in a fresh project without workspace dependencies.
