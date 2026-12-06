# Models: connections, uses, policies and private models

Status: design, accepted as the target on 2026-11-21 ([decision 0018](../decisions/0018-models.md)); automatic translation and dedicated services ([decision 0053](../decisions/0053-automatic-translation-and-dedicated-services.md)) and features an administrator turns on ([decision 0054](../decisions/0054-ai-features-are-turned-on.md)) added on 2026-11-23; role-based model following superseding point 2 of decision 0054 ([decision 0078](../decisions/0078-ai-features-follow-role-models.md)) added on 2026-12-06. A1, A2, A6 and BP54 are built; BP61 builds role-based model resolution and the Roles tab; BP59 builds AI configuration releases, replay and department rollouts ([modules/models](../../modules/models/README.md)). Answers AG-05, COP-07, COP-08, CFG-04, CFG-05, ADM-02, ADM-05 and NFR-02 of the [requirements](../requirements.md), GLB-054 to GLB-057 of the [globalization requirements](../requirements-globalization.md), CHAT-016 of the [requirements on Chat](../requirements-chat.md), and RTC-043 and RTC-046 of the [requirements on calls](../requirements-rtc-meet.md).

Every part of the workspace that asks a model for something, Copilot, translation, transcription, minutes, writing help in the editors, search, flows, Sites, asks one module, `models`. An administrator connects the services the company uses, a cloud provider, a relay such as OpenRouter, or its own model servers, turns on in Admin the features the company wants, and chooses which model serves each, with fallbacks, limits and budgets. Nothing that uses a model holds a key or knows which provider answers.

The configuration has two layers. The models are configured once, as connections and the models they offer. Each feature then takes one of them for each of its uses, once an administrator turned the feature on: configuring a model turns nothing on. A service that belongs to one feature only, as a machine translation service does, is configured with that feature (section 1, "Dedicated services").

## 1. Four things an administrator manages

| Thing | Is | Holds |
| --- | --- | --- |
| Connection | One account with a provider, one relay, or one model server of the company's own | Its kind, address, key (a secret setting, sealed, never read back), region, whether data leaves the company through it, the provider's declared retention, concurrency, rate limits and timeouts |
| Model | A model that a connection offers | Its id there, a name to show, what it can do (chat, tools, images in, structured output, reasoning, embeddings, transcription, speech, reranking, translation), its context length, its price, whether it runs on the company's own machines |
| Use | One place in one module that needs a model, declared in that module's manifest | What it needs, a model and its fallbacks, its own limits |
| Feature | What an administrator turns on: one or more uses of a module that make one thing people know, such as Copilot or translation in Chat | Its name, what it does, what it sends, whether it runs when asked or by itself, whether it is on |
| Policy | What the organization allows | The models allowed, where data may go, budgets and quotas, whether people choose their own model |

**Kinds of connection.** Presets fill in the address and the model list: OpenAI, Anthropic, Google Gemini, Azure OpenAI, Amazon Bedrock, OpenRouter, DeepSeek, Alibaba Qwen (Bailian), ByteDance Doubao (Volcengine Ark), Zhipu GLM, Moonshot Kimi, MiniMax; a model server of the company's own (vLLM, SGLang, Ollama, Xinference, or this project's optional `services/llm`); and any other service with an OpenAI-compatible API. A model list is fetched from the connection where it publishes one (`/v1/models`), and the capabilities come from a catalog the module keeps, which an administrator may correct.

**Dedicated services.** Some services do one job for one feature and offer no model that another use could take: the machine translation services DeepL, Google Cloud Translation, Microsoft Translator, Baidu Translate and Volcengine Translate are the first. They are not connections of AI models and appear on none of its lists.

| | A connection of AI models | A dedicated service |
| --- | --- | --- |
| Declared by | The `models` module's presets | The feature's module, in its manifest: the kinds of service its uses accept |
| Configured in | Admin › Apps › AI models › Connections | The feature's own page in Admin, for translation Admin › Apps › Translation |
| Taken by | Any use whose needs its models meet | The uses of that feature only |
| Holds | Kind, address, key, region, whether data leaves the company, retention, limits | The same |
| Called through | `ModelService` | `ModelService` |

What a call passes through does not differ: the key is a sealed secret that is never read back, the policy and the budget are checked, the call waits in the service's queue, a failure goes to the use's fallback, and usage is recorded under the use. A use of a feature with a dedicated service chooses between that service and a model, and may name the other as its fallback. The adapters stay inside the `models` module, so that no feature holds a key or names a provider.

A service that uses of several modules can take, as a speech model is taken by Copilot, Chat and transcription, is a model and stays a connection.

## 2. Uses are declared by the modules

A module says in its manifest where it uses a model, as it declares its settings and events, so that Admin lists them without a central list (ADM-02). A use's id starts with its module.

| Module | Uses |
| --- | --- |
| `copilot` | `copilot.chat` (tools, images in), `copilot.fast` (short completions), `copilot.vision`, `copilot.voice` (speech to text, streaming preferred), `copilot.speech` (reading answers aloud, later), `copilot.autonomous` (the Workspace Agent's proactive runs, tools) |
| `chat` | `chat.voice` (speech to text, streaming preferred), `chat.voiceMessage` (transcripts of voice messages, later), `chat.catchUp` (a reader's catch-up on unread messages, CA5), `chat.spaceSummaries` (a space agent's digests and threads' conclusions, CA5) |
| `translation` | `translation.document`, `translation.message` (automatic translation in Chat, and messages a program names), `translation.caption` (later); each takes a model or the translation service |
| `transcription` | `transcription.speech`, `transcription.speakers` |
| `minutes` | `minutes.summary` (structured output) |
| `office` | `office.writing` (Docs and Slides), `office.formula` (explaining and writing formulas), `office.data` (analysis in Sheets and smart tables) |
| `knowledge` | `knowledge.embedding`, `knowledge.rerank`, `knowledge.extract` (structured output), `knowledge.answer` ([decision 0031](../decisions/0031-knowledge.md)) |
| `automation` | `automation.step` (AI steps in flows, structured output), `automation.document` (documents a flow has written), `automation.research` (research in flows), `automation.draft` (a flow drafted from words, structured output) |
| `sites` | `sites.generate` |
| `models` | `models.voiceTidy` (tidying a spoken text, later) |

Each use needs some capabilities (`minutes.summary` needs structured output; `knowledge.embedding` needs embeddings), and Admin offers only the models that have them.

**Models by role ([decision 0078](../decisions/0078-ai-features-follow-role-models.md)).** The eight model kinds are presented to administrators as named **roles**: **Main model** (`chat`, the secretary's), **Fast model** (`fast`), **Images in** (`vision`, hidden when the main model accepts images), **Embeddings** (`embedding`), **Voice input** (`transcription`), **Reading aloud** (`speech`), **Images out** (`image`), and **Translation** (`translation`, alongside dedicated translation services). Point 1 of [decision 0054](../decisions/0054-ai-features-are-turned-on.md) stands unchanged: configuring a connection or role model turns nothing on, and each feature keeps its own switch. Superseding point 2 of decision 0054, turning a feature on proposes **"follows the main model"** (or its role), and once confirmed each use **references its role dynamically** rather than holding a static copy of a model ID. Changing a role's model updates every use following that role in one act, emitting one audit record and one `models.use.changed` event, while preserving explicit per-use overrides (and task-level specialist overrides). Role fallbacks are configured on the role and inherited by following uses. Role bindings belong to an organization's AI configuration release (BP59), so department rollouts, sandbox replays and random A/B arms resolve roles per release without a separate manual per-department role table. On upgrade, existing uses matching their kind's default move to follow their role while uses pointing elsewhere stay explicit overrides. Translation's uses follow the translation service where one is configured, else the `translation` role (or the main/fast role where appropriate).

**Features.** A module groups its uses into features in its manifest ([decision 0054](../decisions/0054-ai-features-are-turned-on.md)). A use belongs to exactly one.

| A feature declares | For |
| --- | --- |
| A name and a sentence on what it does | The list in Admin, in the administrator's language |
| Its uses | The models to confirm when it is turned on |
| What it sends: messages, documents, recordings, what a person typed, file contents for an index | The administrator's decision, and the policy on where data may go |
| When it runs: when a person or a program asks, or by itself | The same; a feature that runs by itself is never proposed ticked |
| Whether the quick set-up proposes it ticked | The first set-up only |

A feature is off until an administrator turns it on, in the list or through the quick set-up of section 6. A module installed later, or an upgrade that adds a feature, leaves it off and notifies the administrators. A feature that is off, or on with no model available, is offered neither to people nor to programs: its capabilities answer with its `availability` (AI-03).

**Fallbacks.** A use has a model and an ordered list of fallbacks. A request goes to the next when the current one is unavailable, fails, times out, or is rate-limited past the use's waiting budget. A fallback must satisfy the same policy: a request that may not leave the company never falls back to an outside service.

## 3. Three levels

| Level | Who | Sets |
| --- | --- | --- |
| Deployment | The deployment's administrators | Connections and their keys, which models exist, defaults by kind, which features an organization may turn on, the most any organization may use |
| Organization | The organization's administrators, once W4 brings organizations | Within the deployment's: the models allowed, which features are on, the model of each use, budgets, whether people choose their own model |
| Person | Each person, where the organization allows it | Their own model for Copilot and writing help, among those allowed (COP-07) |

Each level only narrows the one above it (CFG-04). Until W4, the organization is the workspace, as for every setting today.

## 4. One call

```ts
// What a module sees: no provider, no key, no SDK type.
interface ModelService {
  generate(input: GenerateInput, ctx: ExecutionContext): Promise<GenerateResult>;  // or a stream
  embed(input: { use: string; values: string[] }, ctx: ExecutionContext): Promise<Embeddings>;
  transcribe(input: { use: string; audio: ResourceRef | AudioBytes; language?: string; hints?: string[] }, ctx: ExecutionContext): Promise<TranscriptResult>;
  streamTranscribe(input: { use: string; format: AudioFormat; language?: string; hints?: string[]; signal: AbortSignal }, ctx: ExecutionContext): Promise<TranscriptStream>;
  translate(input: { use: string; texts: string[]; from?: string; to: string; glossary?: string }, ctx: ExecutionContext): Promise<string[]>;
  available(use: string, ctx: ExecutionContext): Availability;    // not configured, not enabled, over budget, ...
}
interface GenerateInput {
  use: string;                          // "minutes.summary"
  messages: Message[];
  tools?: ToolDefinition[];
  output?: JsonSchema;                  // structured output, checked
  priority?: "interactive" | "batch";
}
```

1. The use is resolved for the caller: its feature is on for the organization, then the person's choice where allowed, else the model the organization confirmed for the use.
2. The policy is checked: the model is allowed, the data may go to that connection's region and owner (GLB-056, GLB-057), the budget holds. A refusal says why, with the standard errors.
3. The request waits in the queue of its connection (W14): its concurrency and rate limits, `Retry-After` honored, interactive before batch, a person waiting shown as waiting.
4. The Vercel AI SDK calls the provider, streaming where asked; on a failure the next fallback is tried under the same policy.
5. Usage is recorded: organization, person, module, use, model, connection, tokens in and out, the estimated cost, time, outcome and request id. Prompts and answers are not kept unless an organization turns that on for a limited time, for diagnosis.

Voice input calls `streamTranscribe` for as long as a person speaks, holding a slot on its connection's queue, and is served to the page and the apps over a WebSocket of the module's own: [design/voice-input.md](voice-input.md).

Keys never leave the server and never reach the browser (NFR-02). What reaches a model has been filtered by the caller's permissions first (AUTH-09, AG-05); a model's answer grants nothing.

## 5. The SDK

The `models` module's server uses the Vercel AI SDK (`ai`, version 7 when this was written, Apache-2.0) behind the `ModelService` above, which is the workspace's own contract: no AI SDK type leaves the module, so the SDK can be replaced in one place. It gives one interface for text with tools and structured output, embeddings, transcription and speech, and providers for OpenAI, Anthropic, Google, Azure, Bedrock and others; `@openrouter/ai-sdk-provider` for OpenRouter; `@ai-sdk/openai-compatible` for DeepSeek, Qwen, Doubao, Zhipu, Kimi, MiniMax and every model server with an OpenAI-compatible API. The machine translation services have small adapters of the module's own. Provider packages are installed with the module, all from the public registry ([decision 0005](../decisions/0005-public-releases-only.md)), and pinned together.

## 6. Admin › Apps › AI models

Following where Google's Admin console keeps its generative AI settings, under Apps:

| Page | Shows and does |
| --- | --- |
| Roles | First tab of Admin › Apps › AI models ([decision 0078](../decisions/0078-ai-features-follow-role-models.md)): each of the eight named roles (`Main model`, `Fast model`, `Images in`, `Embeddings`, `Voice input`, `Reading aloud`, `Images out`, `Translation`) with its active model, fallback, count of features following it, explicit overrides departing from it, and the month's spend. Changing a role's model previews affected features and estimated 30-day cost impact and, once BP59 is installed, offers "Replay first" as the default way to save |
| Connections | Each connection with its kind, region, whether data leaves the company, health and errors. Adding one: pick a preset, enter the key or the address, test the connection (an action of its own, ADM-05), and the models are fetched. Adding one turns no feature on; after the first, the page offers the quick set-up |
| Models | The models of every connection, turned on or off, with their names, capabilities, prices and whether they are private |
| Features | Every feature of every installed module: its switch, what it does, what it sends, whether it runs when asked or by itself, whether each use follows its role or overrides it, its fallback and usage. Turning a feature on proposes "follows the main model" (or its role), which the administrator confirms so the feature references the role dynamically. Advanced overrides are shown as "overrides its role" with who set them and why, and also listed beneath the role they depart from. A feature with a dedicated service shows it as one more choice, with a link to the feature's page. New features since the last visit are marked |
| Quick set-up | One screen, offered after the first connection and from Roles/Features at any time: sets the roles first, then lists every feature with a checkbox (ticked where its module proposes it and it does not run by itself) bound to follow its role. Confirming turns the ticked ones on exactly as the list would, each recorded in the audit log. It is a shortcut through the list, not another state |
| Policies | The models allowed, where data may go, budgets and quotas by organization, person and use, whether people choose their own model, and how long traces may be kept for diagnosis |
| Usage | Calls, tokens, cost, failures and waiting, by module, use, person and model, over time |
| Learning | One dashboard for the learning loop (BP54, BP59, [decision 0077](../decisions/0077-learning-data-never-evaluates-individuals.md)): capture switches by department (with regional EU/APPI duty confirmation), samples gathered this month, aggregate confirmation/edit/discard rates (enforcing `organization.privacy.minimumGroupSize`), pending skill/flow proposals, task readiness cards, datasets/review queue/exports, and recent releases linking to Releases — never showing per-person figures |
| Releases | Whole-AI configuration releases (BP59): role bindings, overrides, skills, agent/pending-change/attention rules, diffs between releases, sandbox replay scores, department rollouts with guardrails, advanced A/B arms and one-step rollback |

The connection's key is shown only as set or not set. Changing a use or a policy names the version it was read at, like every setting.

A feature with a dedicated service has a page of its own beside this one. **Admin › Apps › Translation** shows: automatic translation in Chat, with the value in effect, its source and its lock; the translator of each use, a model or the translation service, with its fallback; the translation service, added from a preset with its key and region, tested like a connection, its key shown only as set or not set; and the organization's glossaries.

## 7. Private models

A company that keeps its data on its own machines has two ways, and they can be mixed with outside services by use:

1. **Its own model servers**, the usual way for a company: vLLM or SGLang on GPU machines, Ollama, Xinference. A connection of the kind "a model server of the company's own" takes the address, fetches the models, and is marked private, so a policy can say that some data goes only to private connections.
2. **The optional local model service**, `services/llm`, for a small deployment without a GPU server or one that is offline. It runs node-llama-cpp (npm, MIT, prebuilt for CPUs, Apple silicon, CUDA and Vulkan) behind the same OpenAI-compatible API, for chat and embeddings; `open-workspace add llm` installs it, fetches the chosen models with a command that records their source, version and license, and adds it as a private connection. Its catalog offers only models whose license allows commercial use, Apache-2.0 or MIT first; a model under terms that forbid it is never offered ([decision 0019](../decisions/0019-licenses.md), [licenses.md](../licenses.md#models)). It follows [decision 0016](../decisions/0016-heavy-work-optional-and-queued.md) like the local speech service, `services/speech`, which is a private connection for transcription.

## 8. Translation

The `translation` module offers two things, and each of its uses takes a language model or the translation service of section 1. Neither changes what a person wrote (GLB-006).

**Documents, when asked.** A person or a flow asks for a document, sheet or presentation in another language. It is translated through Univer's content, so formatting, formulas and layout stay; the result is a new file or a new version, never a silent change.

**Messages in Chat, automatically, for the reader who turned it on** (CHAT-016, [decision 0053](../decisions/0053-automatic-translation-and-dedicated-services.md)), as Google Chat does ([ui/chat.md](../ui/chat.md#with-a-second-person-measured-on-2026-11-23)).

| Setting | Level | Value | Default |
| --- | --- | --- | --- |
| `translation.automatic` | Deployment, then organization, then person | On or off; the deployment and the organization each give the default for the level below and may lock it | Off |

- **What a reader sees.** With the setting on, a message in a language other than the reader's interface language shows translated in its place. Under it a control shows the original and names its language, and shows the translation again. The reader's own messages, code, mentions and links are not translated. Previews in lists, in Mentions, in search results and in notifications stay as written.
- **By hand.** A message that is not shown translated keeps "Translate message" among its actions, with the setting on or off, so a reader who leaves the setting off still reads one message in their language. The result shows the same way, with the same control.
- **Who sees it.** Only that reader. The message as posted, what others see, the search index and events do not change. Access to the message is checked when the translation is asked for, when the call is admitted to its queue and when the answer is given.
- **How it is asked.** The page names the messages it shows to `translation.message.translate`, several at once; the translator detects each one's language and answers with the translation and the language found, or says the message needs none. A program calls the same capability for messages it may read.
- **What is kept.** A translation is kept with the message's revision, the target language and the glossary's version, so that a second reader of the same language costs no second call; it is served only after that reader's own access check. Editing or removing the message removes it, and it is never kept longer than the message (CHAT-071).
- **Without a translator.** Until an administrator turned "Translation in Chat" on and confirmed its translator, a translation service or a model, `available("translation.message")` says so, and people see neither the action nor the switch. A model that merely exists as a default does not count. Admin › Apps › Translation says what is missing.
- **When a call is refused.** A policy that keeps the conversation's data from the translator, or a budget reached: the original shows, and the reason is given once, not on every message.

**Glossaries.** An organization's terms, shared with the glossary of the interface's own translations (GLB-023), go to both kinds of translator where they accept one.

Machine translation is cheaper and faster for volume, which automatic translation is; a language model is better at tone and terms. A use may have one as its fallback for the other.

## 9. Where it runs, and what it costs

Calls that a person waits for, Copilot or writing help, go out from `api` machines as interactive tasks; long work, transcription, minutes, translating a document, indexing for search, from `worker` machines as batch tasks. Both pass through the same queues and limits ([design/cluster.md](cluster.md)). Budgets are checked before a call with an estimate and settled after it with the provider's count; an organization may set a soft limit that warns and a hard one that refuses.

## 10. Packages

| Id | Package | Needs |
| --- | --- | --- |
| A1 | The `models` module: its contracts, connections with their presets, model lists and capabilities, uses declared in manifests, defaults by kind, fallbacks, the Vercel AI SDK inside, usage records, the queue, Admin › Apps › AI models | W6, W14 |
| A2 | Policies and budgets: models allowed by organization, people choosing their own, where data may go by region and owner, budgets and quotas, prompts kept for diagnosis | A1, W4, W5, G9 |
| A3 | Translation: the module and its uses, documents through Univer's content, messages, glossaries; the machine translation services | A1, T1 |
| A4 | Private models: the preset for model servers of the company's own, and `services/llm` on node-llama-cpp | A1, N0 |
| A5 | Automatic translation in Chat: the setting at three levels, the translated message with its original, kept translations, the action on one message shown only where a translator is configured; dedicated services, with the machine translation services moved to Admin › Apps › Translation | A3, M1, A6 |
| A6 | Features an administrator turns on: features declared in manifests with what they send and when they run, off by default, a default as a proposal, the Features page and the quick set-up, the notice for a new feature, and the move that keeps what a deployment uses | A1 |

Copilot (C1), transcription and minutes (R6, R7), voice input (V1 to V5, [design/voice-input.md](voice-input.md#10-packages)), flows' AI steps and search build on A1.

| Id | Scenario | What must be observed | Package |
| --- | --- | --- | --- |
| AI-01 | One connection is added and tested, and role models are chosen; then the quick set-up is confirmed as proposed | After adding the connection and setting role models, no feature is on and none is offered (decision 0054 point 1). After confirming quick set-up, the ticked features turn on following their role dynamically, the ones that run by themselves stay off, and each is in the audit log; the key is never shown again | A1, A6, BP61 |
| AI-02 | The model of a use fails, then rate-limits | The fallback answers; `Retry-After` is honored; usage records both | A1 |
| AI-03 | A feature is turned off | The module does not offer it, or shows it disabled with the reason where a person had it before; its capability is not offered | A1, A6 |
| AI-04 | A policy keeps documents on private connections, and the private server is down | Requests wait or fail with the reason; none goes to an outside fallback | A1, A2 |
| AI-05 | An organization's hard budget is reached | New batch work is refused with the reason, interactive work warns first, both as configured | A2 |
| AI-06 | A person picks their own Copilot model, then the organization removes it from the allowed list | The person's choice falls back to the organization's, and says so | A2 |
| AI-07 | A document is translated by a language model, then by DeepL | Formatting and formulas stay; the result is a new file or version; the glossary's terms are used | A3 |
| AI-08 | `open-workspace add llm` on a machine without a GPU | A private connection appears with its models; `copilot.fast` works through it offline | A4 |
| AI-09 | DeepL is added in Admin › Apps › Translation and chosen for `translation.message`, with a language model as its fallback; then DeepL fails | It is on no list of AI models and no other module's use can take it; its key is never shown again; the fallback answers under the same policy; usage records both under the use | A5 |
| AI-10 | An existing deployment with Copilot, Mail writing and minutes on upgrades to roles (decision 0078); a new module with an AI feature is installed; then the organization changes its Main model role once | On upgrade, uses matching their kind's default follow their role with no override while any use on another model stays an explicit override and no live traffic changes model; the new module's feature starts off and notifies administrators; changing the Main model role updates every following feature in one act with one audit record and one `models.use.changed` event while keeping explicit overrides untouched; and a candidate release with another main model rolls out to one department (or A/B arm) without affecting others and rolls back in one step | A6, BP61, BP59 |

## Open

- How a deployment file declares connections, and where it takes their keys from, for deployments configured without Admin. Proposal: connections in the file, each key from a variable it names, declared so the loader does not report it as unknown.
- Settled with A1: its presets are OpenAI, Anthropic, Google Gemini, OpenRouter, DeepSeek, Qwen and any server with an OpenAI-compatible API; the others follow as presets of the same kind.
