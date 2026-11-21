# Models: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built. The whole design, with the Admin pages, private models and translation, is [docs/design/models.md](../../docs/design/models.md).

## Shape

`contracts/` (the models, `ModelService`, the manifest's `modelUses`, capability definitions), `server/` (connections, the catalog of models, the resolution of a use, policies, the providers inside, usage), `client/` (the Admin pages).

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface ModelUse {
  id: string;                         // "minutes.summary": starts with the module that declares it
  kind: "chat" | "fast" | "vision" | "embedding" | "rerank" | "transcription" | "speech" | "translation";
  needs: Capability[];                // "tools", "structured-output", "images-in", ...
  priority: "interactive" | "batch";
}
interface ModelConnection {
  id: string;
  preset: string;                     // "openai", "openrouter", "openai-compatible", "deepl", ...
  address?: string;
  key: SecretRef;                     // sealed, never read back
  region?: string;
  private: boolean;                   // runs on the company's own machines
  limits: { concurrency: number; requestsPerMinute?: number; timeoutMs: number };
}
```

## How it works

- A use resolves to a model in this order: the person's choice where the organization allows it, the organization's assignment, the deployment's default for its kind.
- The policy is checked before a call and the queue of the connection wraps it; usage is written after it, with the provider's own count.
- The Vercel AI SDK and its providers are imported only inside `server/providers/`; nothing outside the module sees their types.

## Open

- How a deployment file declares connections, for deployments configured without Admin
- The presets that come with A1
