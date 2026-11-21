# 0025 One voice input for every composer; its engines are uses of the models module, reached through the server; speaking ends in sending

Date: 2026-11-21. Status: accepted, by the owner's answers of that day.

## Context

The owner asked on 2026-11-21 that Copilot and Chat both take voice input, that the speech recognition behind it be a model or an API that can be configured, and that what is said be sent as soon as the person finishes, taking Gemini and Google Chat as the reference ([requirements-voice-input.md](../requirements-voice-input.md)). Several things could be built more than one way:

- whether each module builds its own voice input or the platform offers one;
- whether the speech engine is configured in the voice input's own settings or as a use of the models module ([decision 0018](0018-models.md));
- whether audio goes from the page through the workspace to the engine, or straight from the page to the provider with a short-lived token, as some realtime APIs allow;
- whether the browser's own recognizer is used, which in most browsers sends the audio to the browser's vendor;
- how listening ends: by itself on a pause, as Gemini's app did in 2024, or when the person says so, as it does since 2026;
- whether Chat sends what was said as text or as a recording.

## Decision

1. **One voice input.** `VoiceInput` in `platform/client-core` is the button, the states, the gestures, the shortcut and the device engines, and every composer uses it with a use of its own. A published protocol in `platform/core` serves the page and the native apps alike.
2. **Engines are uses of the models module.** `copilot.voice` and `chat.voice` are declared in the manifests and configured in Admin › Apps › AI models like every other use, with the kind "speech", fallbacks, policies, budgets and usage. `ModelService` gains `streamTranscribe` and accepts audio in memory. A provider is added by connection, not by code in Copilot or Chat.
3. **Audio goes through the workspace.** The page opens a session with an HTTP call that does every check, then streams audio over a WebSocket to the models module, which holds the key and calls the engine. A page never talks to a provider, so the queue, the policy, the budget and the audit hold, and no key reaches a browser (NFR-02).
4. **The device is an engine an administrator allows.** A recognizer on the person's device is offered where the deployment and the organization allow it; one that sends the audio to the browser's or phone's vendor is a separate switch, off by default. In an encrypted Chat room only the device may listen.
5. **Speaking ends in sending, when the person says so.** Send is the main way out and sends; Stop leaves the text to review; Cancel drops it. A pause does not end listening unless the organization or the person turns on "send when I stop speaking". The text is sent through the composer's own path, so a spoken message is a typed one in every respect but its origin.
6. **In Chat, voice input sends text, and voice messages come with it.** Recordings with transcripts, as Google Chat has them, are in the same package as voice input and use Matrix's voice message events. Where their recordings are kept is still open.

## Consequences

- Copilot's and Chat's composers do not know which engine answers; changing it is an administrator's change, without a restart.
- `services/speech` on sherpa-onnx, planned for meeting transcripts (R6), also serves voice input as a private connection.
- The models module serves a WebSocket, its first; the session holds a slot on its connection's queue for as long as the person speaks.
- Packages V1 to V5 are added to the roadmap. V1 needs the models module (A1); voice messages are in V3.
- Engines from abroad (OpenAI, Deepgram, AssemblyAI, ElevenLabs) are presets from the first package; any other service is a model connection.
- Straight connections from the page to a provider are not offered. They would be reconsidered only if the hop through the server is measured to miss the latency in VOI-050.
