# Models: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## A1.1: Contracts

Needs: W6.

1. `ModelService`, `ModelUse`, `ModelConnection`, `ModelInfo` and their schemas in `contracts/`
2. `modelUses` in the module manifest, checked at start like `configuration` and `events`: ids start with the module, kinds and needs are known

## A1.2: Connections and models

Needs: A1.1.

1. Connections from presets, their keys as secret settings, the test of a connection as an action of its own
2. Model lists fetched where a connection publishes one, capabilities from the module's catalog, corrections by an administrator
3. Defaults by kind

## A1.3: Calls

Needs: A1.2, W14.

1. The resolution of a use, the call through the SDK, streaming, structured output checked against its schema
2. The connection's queue: concurrency, rate limits, `Retry-After`, timeouts, interactive before batch
3. Fallbacks, usage records, Admin › Apps › AI models

Proves: AI-01 to AI-03.

## A2: Policies and budgets

Needs: A1, W4, W5, G9.

1. Models allowed by organization, a person's own choice where allowed
2. Where data may go: the region check before each call, private connections only where a policy says so
3. Budgets and quotas, soft and hard; prompts kept for diagnosis for a limited time when turned on

Proves: AI-04 to AI-06.

## A4: Private models

Needs: A1, N0.

1. The preset for a model server of the company's own: an address, a model list, marked private
2. `services/llm`: node-llama-cpp behind `/v1/chat/completions`, `/v1/embeddings` and `/v1/models`, its own package.json, lockfile and image; `open-workspace add llm`; a catalog of models whose license allows commercial use, fetched with their source, version and license recorded

Proves: AI-08.
