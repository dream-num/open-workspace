# 0053 Automatic translation in Chat, and dedicated services configured with their feature

Date: 2026-11-23. Status: accepted. Supersedes point 7 of [decision 0018](0018-models.md), and its points 2 and 3 where they place machine translation services among the connections of AI models.

## Context

[Decision 0018](0018-models.md) made translation something a person always asks for, and A3 built it that way in Chat: an action on a message that translates it for the reader. On 2026-11-23 Google Chat was read with a second account writing in another language ([ui/chat.md](../ui/chat.md#with-a-second-person-measured-on-2026-11-23)). It has no such action. Translation there is one setting, off by default, that shows every incoming message in the reader's language, with a control under the message to see the original.

The same decision also made the machine translation services (DeepL, Google Cloud Translation, Microsoft Translator, Baidu Translate, Volcengine Translate) connections like any provider of models, listed in Admin › Apps › AI models, with "a translation service" among the defaults by kind.

Shown the comparison, the owner said the same day:

1. Make it like Google's: automatic translation, off by default, set by the deployment's administrators, an organization's administrators and each person.
2. The translator is also an administrator's setting, and it may be a model.
3. Models are configured in two layers: the models are configured once, and each feature then chooses a model. An API that belongs to one feature is configured in that feature.

## Decision

1. **Chat translates automatically, for the reader who turned it on** (CHAT-016). The default client has no action that translates one message. A message in another language shows in the reader's interface language, and a control under it shows the original and names its language. Previews in lists, in Mentions and in notifications stay as written.
2. **One setting, three levels, off by default.** `translation.automatic` is set by the deployment's administrators, by an organization's administrators and by each person, each with a default for the level below and a lock, as the configuration service gives every setting. A lower level never opens what a higher one locked off (CFG-04).
3. **GLB-006 holds.** It forbids changing what people wrote. A translation is a view for one reader: the message as posted, its search index and what other readers see do not change, and the translation is not sent to anyone else.
4. **Two layers for models, as decision 0018 has them.** An administrator configures connections and their models once; a feature's use then takes one of them, or the default of its kind. Translation's uses can take any text model this way.
5. **A dedicated service is configured with its feature.** A service that does one job for one feature, and is not a model another use could take, is not a connection of AI models. The feature's module declares which such services it accepts, and its own page in Admin holds the service's kind, address, key and region. The machine translation services are the first: they move to Admin › Apps › Translation.
6. **One way out, still.** A dedicated service is called through the `models` module like a model: its key is a sealed secret, the policy on where data may go and the budget are checked, the call waits in a queue and is recorded as usage, and a model may be its fallback under the same policy. Only where it is configured and what may use it differ.
7. **Documents are unchanged.** An Office file is translated when a person or a flow asks, into a new file, as A3 built it.

## Alternatives

- Keeping the action on one message beside the setting. Not chosen: the owner asked for Google's behavior, and two ways to the same result need two explanations. Programs keep the capability that translates named messages.
- Letting the feature call its service itself, with its own key, queue and usage. Not chosen: the rules on residency, budgets and secrets would then be written once per feature.
- Leaving the machine translation services among the connections and only hiding them from other uses. Not chosen: an administrator would still meet a "model" that no feature but one can take.

## Consequences

- The requirements on Chat become version 1.2 with CHAT-016 and CAT-44 and CAT-45.
- [design/models.md](../design/models.md) gains dedicated services, loses "a translation service" among the defaults by kind, and describes automatic translation in section 8, with AI-09.
- Package A5 joins the roadmap: automatic translation in Chat, and the translation services' settings in Admin › Apps › Translation. Until it is built, the action A3 added stays in the default client.
- A deployment that already added DeepL as a connection keeps working: A5 moves the connection to the Translation page as stored data, on both databases.
- The rule of point 5 holds for later features. A service several uses of several modules can take, as the speech models are, stays a model.

## Open

- Whether a reader may name languages that are never translated for them, beyond their interface language. Proposed: not in A5.
- Conversations whose text the server cannot read are not translated by it. Whether the reader's device may translate them is left to the package that brings such conversations.
