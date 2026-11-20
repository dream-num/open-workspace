# Identity: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`. The server side holds the sign-in providers and the token service.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface SignInProvider { id: string; begin(returnTo: string): Promise<{ url: string; state: string }>; complete(answer: URLSearchParams, state: string): Promise<ExternalIdentity> }

interface TokenService {                       // W9: the workspace as an OAuth 2.1 authorization server
  authorize(client: ClientId, user: Id<"user">, scopes: string[], resources?: ResourceRef[]): Promise<Grant>;
  verify(token: string, audience: string): Promise<ExecutionContext | undefined>;
}
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `users`, `user_identities` (issuer, subject), `sessions` (hash, expires), `sign_in_attempts`: exist
- `clients`, `grants`, `tokens` (hash, audience, scopes, expires): W9

## How it works

- A session is a random token in an HttpOnly cookie, kept as a hash; a request from another origin counts as nobody.
- A program gets a token for one audience and one workspace; what it may do is the person's permission narrowed by the scopes, the resources and the task.

## Interface

The sign-in page and the account menu follow Google's: the account chooser, and the panel under the account picture (measured). The sign-in page itself is not measured yet.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- Personal access tokens beside OAuth: yes or no
