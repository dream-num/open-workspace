# 0054 An AI feature works once an administrator turned it on

Date: 2026-11-23. Status: accepted (point 2 superseded on 2026-12-06 by [decision 0078](0078-ai-features-follow-role-models.md); point 1 stands). Supersedes point 2 of [decision 0018](0018-models.md) where it lets a default model for each kind make every use work.

## Context

[Decision 0018](0018-models.md) gave each kind of use a default model, "so that one connection is enough to begin", and A1 built it that way: a use is on unless an administrator turns it off, and without an assignment it takes its kind's default (AI-01). An administrator who adds one connection and picks the defaults has thereby started every AI feature of every installed module, among them ones that send data without anyone asking, such as indexing for search or transcripts of voice messages, and a module installed later starts its own the same way.

Asked on 2026-11-23 whether translation should count as configured as soon as any default model exists ([decision 0053](0053-automatic-translation-and-dedicated-services.md)), the owner said that configuring it explicitly is the more reasonable way: an administrator has to know what is happening, and configuring a model must not switch on many capabilities by itself. The owner accepted the proposal below and added that some features may well be on from the first set-up, with a default model chosen, but as a shortcut for the administrator, not as how Admin is built.

## Decision

1. **Configuring a model turns nothing on.** A connection and its models are what can be chosen. Each AI feature has its own switch, and it is off until an administrator turns it on.
2. **Turning a feature on names its model.** The default of its kind is proposed, by name, and the administrator confirms or changes it. Afterwards the feature holds that model. A default is a proposal when a feature is turned on, never a reason for one to work.
3. **A feature is what an administrator decides about.** A module declares its uses as today and groups them into features, each with a name, a sentence on what it does, what it sends to the model (messages, documents, recordings, what a person typed), and whether it runs when a person asks or by itself. The list of features shows these for every installed module, with each one's state, model, fallback and usage.
4. **The quick set-up is a shortcut.** After the first connection, and again from the page at any time, one screen lists every feature with a checkbox and its proposed model. A module marks which of its features the set-up proposes ticked; features that run by themselves are never proposed ticked. Confirming the screen does the same as turning those features on one by one, and is recorded the same way. Nothing is on because the screen exists.
5. **A feature that arrives later is off.** Installing a module, or an upgrade that adds a feature, leaves it off and tells the administrators that it can be turned on.
6. **An existing deployment keeps what it uses.** The step that introduces the switch turns on, for each organization, the features whose uses were on and resolved to a model at that moment, with that model written down. Nothing people use disappears, and nothing new starts.
7. **Without it, nothing is offered.** A feature that is off, or on without a model that is available, is not offered to people or to programs, as AI-03 has it. For translation this is what "no translator configured" means in CHAT-016.

## Alternatives

- Every use on by default with the default of its kind, as built. Not chosen, for the reason the owner gave.
- No defaults at all: an administrator assigns a model to each use. Not chosen: it is the same decision made twenty times, and the proposal costs nothing since it still has to be confirmed.
- A switch per use and no features. Not chosen: an administrator decides about "Copilot" or "translation in Chat", not about `copilot.fast`; the uses stay visible inside a feature for whoever wants a different model for one of them.

## Consequences

- [design/models.md](../design/models.md): section 2 describes features and the proposal; section 6 replaces the Uses page with Features and adds the quick set-up; AI-01 changes and AI-10 is added; package A6 builds it.
- A6 changes what A1 built: the default of a use's switch, the Admin page, and the tests that relied on a default making a use work. It carries the move of point 6 on both databases.
- Three levels remain: the deployment says which features an organization may turn on at all, the organization turns them on, and a person chooses a model only where the organization allows it.
- A5 follows A6: "Translation in Chat" is a feature, and what CHAT-016 calls configured is that feature turned on.
