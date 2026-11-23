# 0018 Models: one module, configured in Admin, by use

Date: 2026-11-21. Status: accepted; point 7, and the place of machine translation services in points 2 and 3, superseded by [decision 0053](0053-automatic-translation-and-dedicated-services.md); a default model making every use work, in point 2, superseded by [decision 0054](0054-ai-features-are-turned-on.md).

## Context

Copilot, translation, transcription, minutes, writing help in the editors, search, flows and Sites all need models. Until now the documents gave each its own setting: `WORKSPACE_TRANSCRIPTION_URL` and `WORKSPACE_MINUTES_MODEL` in the requirements on calls, a key for a model provider under Copilot in the preparation, and a `ModelProvider` row in the architecture with nothing behind it. The requirements ask that tools and models can be extended and replaced (AG-05, COP-08), that a person sets their assistant within what the organization allows (COP-07), that limits are narrowed level by level (CFG-04), that keys stay secret (CFG-05, NFR-02), and that data goes only where the organization's region allows (GLB-054 to GLB-057).

On 2026-11-21 the owner of the project asked whether an SDK could configure the mainstream models and relays such as OpenRouter, with an administrator configuring them visually per module (translation, Copilot, transcription, minutes and the rest), and with a module for models deployed privately. Asked four questions, the owner chose:

1. The Vercel AI SDK, behind the workspace's own contract.
2. For private models, both: the company's own model servers first, and an optional local model service of this project.
3. For translation, both language models and machine translation services.
4. Three levels of configuration: the deployment, the organization, the person.

## Decision

1. **One module, `models`, is the only place that calls a model.** Other modules ask it by use and never hold a key, a provider's name or an SDK type. Its contract, `ModelService`, is the workspace's own ([design/models.md](../design/models.md)).
2. **An administrator manages connections, models, uses and policies** in Admin › Apps › AI models. A connection is one account with a provider, a relay or a model server of the company's own, from a preset; its key is a secret setting, sealed and never read back ([decision 0012](0012-settings-and-secrets.md)). Uses are declared in the modules' manifests, as settings are, so Admin lists them without a central list. A default model for each kind of use makes one connection enough to begin.
3. **Inside the module, the Vercel AI SDK** (`ai`, Apache-2.0) and its providers call the models: OpenAI, Anthropic, Google, Azure, Bedrock, OpenRouter through its own provider, and every service with an OpenAI-compatible API, including DeepSeek, Qwen, Doubao, Zhipu, Kimi, MiniMax and the company's own servers. Machine translation services (DeepL, Google, Microsoft, Baidu, Volcengine) have adapters of the module's own. No SDK type leaves the module.
4. **Three levels, each narrowing the one above**: the deployment owns connections, keys and the most any organization may use; the organization chooses models per use, fallbacks, budgets and whether people choose their own; a person chooses among what is allowed. The organization's level comes with organizations (W4); until then the organization is the workspace.
5. **Every call is checked and queued**: the policy (the model allowed, where the data may go, the budget) before the call, the connection's queue of W14 around it, usage recorded after it. A fallback never crosses a policy boundary. Prompts and answers are not kept unless an organization turns that on, for a limited time.
6. **Private models** are connections of the kind "a model server of the company's own", marked private, so a policy can keep some data on them. For a deployment without one, the optional service `services/llm` runs node-llama-cpp (MIT) behind the same OpenAI-compatible API, by [decision 0016](0016-heavy-work-optional-and-queued.md).
7. **Translation** is a module of its own on top: always asked for, never automatic (GLB-006); documents through Univer's content so their formatting stays; each of its uses chooses a language model or a machine translation service.

## Consequences

- Packages A1 to A4 join the roadmap. Copilot (C1), transcription and minutes (R6, R7), the flows' AI steps and search build on A1.
- The requirements on calls become version 1.3: transcription and minutes are uses of the models module, configured in Admin, and their own variables for an address, a key and a model go.
- The architecture's `ModelProvider` row becomes `ModelService`, the port other modules call; providers are what the module holds inside, one per kind of connection.
- The preparation's key for a model provider becomes connections made in Admin, from C1 or whichever of A1's users comes first.

## Open

- How a deployment file declares connections, and where it takes their keys from, for deployments configured without Admin.
- The presets that come with A1, and those that follow.
- Where search's embeddings are kept, settled with the search package.
