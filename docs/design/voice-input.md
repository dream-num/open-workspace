# Voice input in Copilot and Chat

How the workspace turns what a person says into a message that is sent: one voice input that every composer shares, engines that are uses of the models module, one protocol for the page and the native apps. It answers VOI-001 to VOI-054 of [requirements-voice-input.md](../requirements-voice-input.md) and is the detail of [architecture section 27](../architecture.md#27-models) for speech. Its choices are recorded in [decision 0025](../decisions/0025-voice-input.md). The shared contract, server recognition and web composer are implemented in the V1 stack, and the engines on the device in V4 (section 5). Copilot's composer holds it since V2 (section 7), and Chat's since V3, with voice messages (section 8). Tidying transcripts and reading Copilot's answers aloud are built in V5 (sections 2, 4 and 7). The comparison with Google's products is in [ui/voice-input.md](../ui/voice-input.md), and the listening states follow the design standard by [decision 0063](../decisions/0063-voice-listening-states-follow-the-design-standard.md). The [client plan](../../platform/client-core/PLAN.md#v1-shared-voice-input) records the Orca and AT-SPI keyboard qualification.

## 1. The parts

```
 composer (Copilot, Chat, later comments, mail)
   │  onText(text, how: "send" | "review")
 VoiceInput  ── platform/client-core/src/voice/ ── loaded when a composer that has it is shown
   │  device engine?  ── Web Speech on the device; iOS and Android recognizers in the apps
   │  server engine:   WebSocket /workspace-api/models/voice   (or POST for a whole recording)
 models module ── the voice endpoint, tickets, policy, queue, usage, audit
   │  ModelService.streamTranscribe / transcribe
 engines ── AI SDK transcription where its provider has the mode; adapters of the module's own otherwise
   │
 a cloud speech API, an OpenAI-compatible service, the company's own server, services/speech (sherpa-onnx)
```

| Part | Owns | Where |
| --- | --- | --- |
| The protocol | The frames, the session's start and its answers, the errors; versioned and published with the OpenAPI description, for the apps (VOI-041) | `platform/core/src/voice.ts` |
| `VoiceInput` | The microphone button, the listening composer, the waveform and the timer, the live text, Send, Stop and Cancel, the language menu, the shortcut, the phone gestures, the states, the device engines in the page | `platform/client-core/src/voice/` |
| The voice endpoint | Starting a session, checking it, streaming to the engine, ending it, usage and audit | `modules/models/server/voice.ts` |
| Engines | One adapter per kind of service, behind `ModelService` | `modules/models/server/engines/` |
| The composers | Where the text goes and what sending means | `modules/copilot/client`, `modules/chat/client` |

The composers give `VoiceInput` a use and a function; they know nothing of engines. A module that wants voice input declares a use of the kind `speech-to-text` in its manifest and puts the component in its composer (VOI-001).

## 2. Uses, kinds and settings

The models module ([design/models.md](models.md)) gains:

| Use | Declared by | Kind | Needs |
| --- | --- | --- | --- |
| `copilot.voice` | copilot | speech to text, interactive | Streaming preferred; text at the end accepted |
| `chat.voice` | chat | speech to text, interactive | The same |
| `chat.voiceMessage` | chat | speech to text, batch | Any transcription |
| `models.voiceTidy` | models | fast text | Tidying a transcript (VOI-013); P1 |
| `copilot.speech` | copilot | text to speech | Reading answers aloud (VOI-022); P1 |

A model's capabilities, as the Models page lists them, add `streaming transcription` (partial text while audio arrives) beside `transcription`, and `speech` for text to speech. A use that prefers streaming takes a model without it, and the person then sees "transcribing" at the end instead of live words (VOI-003). The default model of the kind "speech", which the models design already has, serves every speech use not assigned one by one.

**The device as an engine.** Two connections exist without being added: *on the person's device*, which never leaves it and so meets every policy, and *the browser's or phone's vendor service*, which leaves the company to a region nobody configured and so meets none that restricts either. The deployment decides whether either may be offered; an organization allows them per use; the Uses page lists them with the server models. The server calls neither: when one is chosen, the session's start tells the client to recognize on its own.

**Settings**, through the configuration service, with sources, versions and locks like every other (VOI-040):

| Setting | Level | Value | Default |
| --- | --- | --- | --- |
| `copilot.voiceInput`, `chat.voiceInput` | Organization | On or off. Built as the switch of the module's use, `copilot.voice` or `chat.voice`, in Admin › Apps › AI models › Uses | On where a speech model is configured |
| `chat.voiceMessages` | Organization | On or off. Transcripts have a switch of their own, the use `chat.voiceMessage` | On; without a speech model a voice message is its recording alone ([Chat's design](../../modules/chat/DESIGN.md#open)) |
| `chat.voiceRecordingDays` | Organization | How long a voice message's recording is kept; its transcript stays with the message. Not built: the provider cannot remove media yet ([Chat's design](../../modules/chat/DESIGN.md#open)) | As long as the message |
| `models.voice.engines` | Deployment, then organization | Which of `server`, `device`, `vendor` may be offered: a limit, which an organization may only shorten | `server`, `device` |
| `models.voice.onDevice` | Organization | The switch for recognizers on the person's device; a limit, so a deployment that turns it off turns it off for everyone | On |
| `models.voice.vendorService` | Organization | The switch for the browser's or phone's vendor service (VOI-007). It takes effect only where the deployment's `models.voice.engines` lists `vendor` | Off |
| `models.voice.ending` | Organization, then person | `send` or `review` | `send` |
| `models.voice.silence` | Organization, then person | Off, or 1 to 10 seconds | Off |
| `models.voice.maxSeconds` | Deployment, then organization, per use | Seconds | 120 for voice input, 600 for voice messages |
| `models.voice.tidy` | Organization | The uses whose transcripts are tidied, by their ids (V5). The fast model's own switch is the use `models.voiceTidy` | None |
| `models.speech.voice`, `models.speech.maxCharacters` | Organization | The speech model's voice, and the most characters read aloud at once, a limit (V5) | The selected speech model's default (Zephyr for OpenRouter Gemini, alloy otherwise); 4096, what one request of OpenAI's speech API takes |
| `copilot.readAloud` | Organization, then person | Whether each new answer of Copilot is read aloud as it arrives (V5) | Off |
| `models.voice.language` | Person | A language tag, or the interface language | The interface language |
| `models.voice.engine` | Person | One of the engines the organization allows, where it lets people choose | The organization's |
| `models.voice.shortcut` | Person | Global hold-to-talk shortcut for quick voice summon (`AltRight`, `ShiftRight`, a modifier combination such as `Alt+Space`, or `off`) | `AltRight` |

A module turned off (decision 0024) has no voice input, whatever these say.

## 3. One session

```
client                                   models module                         engine
  │ tap the microphone: AudioContext starts, frames buffered locally
  │ POST /workspace-api/models/voice/sessions {use, language?, hints?, encrypted?}
  │ ───────────────────────────────────▶ resolve the use for the caller; policy; budget;
  │                                      module on; at most 2 sessions open (VOI-052)
  │ ◀─ {engine: "server", ticket, partials, maxSeconds, silence, ending}
  │    or {engine: "device", language, maxSeconds, silence, ending}
  │    or a refusal with its reason (VOI-010)
  │ WebSocket /workspace-api/models/voice
  │ {type: "start", ticket, format}  ──▶ ticket checked (single use, 60 s, this person)
  │                                      a slot on the connection's queue (interactive)
  │                                      streamTranscribe(...)  ──────────────────────▶
  │ ◀─ {type: "ready"}                   buffered frames flushed to the engine
  │ binary audio frames ──────────────▶  ──────────────────────────────────────────────▶
  │ ◀─ {type: "partial", segment, text}  ◀────────────────────────────── partial results
  │ ◀─ {type: "final", segment, text}    ◀────────────────────────────── a segment ends
  │ Send / Stop / silence / the limit
  │ {type: "stop"} ───────────────────▶  end of audio ─────────────────────────────────▶
  │ ◀─ {type: "final", ...}              ◀────────────────────────────── the last segment
  │ ◀─ {type: "done", text, seconds}     usage recorded, audit written, socket closed
  │ onText(text, "send")  → the composer sends it as a typed message would be sent
```

1. **Nothing is lost at the start.** Capture begins on the tap; frames wait in the page until the server says `ready`, and the server holds them until the engine is ready, up to 5 seconds. A person can begin speaking at once.
2. **The start is an HTTP call.** It does every check with the ordinary guards (`allow`, the module on, the policy, the budget), so the WebSocket only redeems a ticket. The ticket travels in the first frame, not the address, and is bound to the person, the organization, the use and the engine chosen.
3. **One protocol whatever the engine.** With an engine that only answers at the end, the server keeps the audio in memory, sends no partials (`partials: false` in the answer to the start), and on `stop` calls `transcribe` with all of it; the page shows "transcribing" meanwhile. An OpenAI-compatible service that streams text back while transcribing (`stream=true`) answers in `final` pieces.
4. **Ending.** Send, the microphone tapped again, Enter, a hold released, and silence when it is on, all end with `send`; Stop ends with `review`; Cancel sends `{type: "cancel"}`, closes and drops anything that still arrives (VOI-005). The longest duration ends with `review` and says why, so a person who talked past the limit decides what to send (VOI-004).
5. **Silence is measured in the page.** The capture worklet measures the level of each frame; when "send when I stop speaking" is on and the level stays under the threshold for the chosen seconds after speech, the page ends with `send`. The engine's own endpointing only closes segments. One rule for every engine, the device's included.
6. **The composer sends.** The text goes through the composer's own path: Copilot's run with the same context and delegation (VOI-020), Chat's message to the same room or thread (VOI-030). Voice input grants nothing and sends nothing itself, so what a spoken message may do is exactly what a typed one may.
7. **Failures.** A refusal at the start, a lost socket, an engine that fails or a budget reached mid-way end the session with an error frame or a closed socket; whatever was recognized, the finals and the last partial, goes into the composer unsent with the reason (VOI-010, VAT-08). The socket is not reopened in the middle of an utterance (VOI-051). A fallback model of the use is tried only before `ready`, never mid-stream.

**Frames.** Text frames are JSON; audio frames are binary.

| From | Frame | Fields |
| --- | --- | --- |
| Client | `start` | `ticket`, `format` (`pcm16` at 16 kHz mono; `opus` later), `version` |
| Client | binary | 20 to 100 ms of audio; at most 64 KiB |
| Client | `stop`, `cancel` | |
| Server | `ready` | `sessionId` |
| Server | `partial` | `segment` (a number), `text`: replaces the segment's earlier partial |
| Server | `final` | `segment`, `text`, `start` and `end` in milliseconds where the engine gives them |
| Server | `done` | `text` (the finals joined by the language's rule), `seconds` |
| Server | `error` | `code` from the standard error set (`unavailable`, `not_enabled`, `quota_exceeded`, `limit`, `engine_failed`, `invalid`), `message` for the person, in their language |

Audio is 16-bit PCM at 16 kHz, mono, from an AudioWorklet: what streaming engines accept or resample from, 32 KB a second. The server resamples for an engine that wants another rate (24 kHz for OpenAI's realtime sessions) and wraps the audio as WAV for one that wants a file. Opus is a later option for poor networks.

**Joining the text.** Finals are joined with a space in languages that space their words and with nothing in Chinese, Japanese and Korean, by the language of the session (VOI-009); an engine's own punctuation is kept.

**The whole-recording route.** `POST /workspace-api/models/voice/transcriptions` takes a recording and the same start fields and answers with the text, for a client that cannot keep a WebSocket open and for the apps' fallback. It is subject to the same checks and limits.

## 4. The models module

`ModelService` ([design/models.md, section 4](models.md#4-one-call)) changes in two places:

```ts
interface ModelService {
  // audio may now be bytes in memory, for voice input; a ResourceRef stays for recordings in Drive.
  transcribe(input: { use: string; audio: ResourceRef | AudioBytes; language?: string; hints?: string[] }, ctx: ExecutionContext): Promise<TranscriptResult>;
  // new: a stream in both directions, for voice input and later for live captions.
  streamTranscribe(input: { use: string; format: AudioFormat; language?: string; hints?: string[]; signal: AbortSignal }, ctx: ExecutionContext): Promise<TranscriptStream>;
  // V5: the audio says how many characters of the text it reads and whether that is all, since an organization limits what is read at once.
  speak(input: { use: string; text: string; language?: string; voice?: string }, ctx: ExecutionContext): Promise<AudioBytes & { characters: number; complete: boolean }>;
  // ...generate, embed, translate, available as before
}
interface TranscriptStream {
  write(audio: Uint8Array): void;
  end(): void;
  events: AsyncIterable<{ type: "partial" | "final"; segment: number; text: string; start?: number; end?: number }>;
}
```

The session is resolved, checked and queued like every call (section 4 of the models design): the person's engine where allowed, else the organization's, else the default of the kind; the policy (model allowed, region and owner of the data, budget); a slot on the connection's queue as interactive work, held for the length of the session, so a connection's concurrency is respected; and "busy" after 3 seconds without a slot, rather than listening into a queue (VOI-008). Usage is recorded in seconds of audio, which is how speech is priced.

**Engines.** The module's server uses the Vercel AI SDK's transcription (`experimental_transcribe`, and `experimental_streamTranscribe` where a provider streams) for the providers the SDK covers, and adapters of its own for the rest, each one file behind one interface. Which presets come first is open (below).

| Engine | How it is reached | Partials | Notes |
| --- | --- | --- | --- |
| OpenAI realtime transcription | WebSocket session with a transcription model (gpt-realtime-whisper, gpt-4o-transcribe) | Yes | Its turn detection off; the page decides when to end |
| Any OpenAI-compatible `/audio/transcriptions` | HTTP with the whole audio; text streamed back where `stream=true` is supported | No | Groq, the company's own Whisper servers (vLLM, speaches), many Chinese providers' compatible endpoints |
| Deepgram (Nova-3, Flux), AssemblyAI (Universal realtime, and its Dictation API, which answers with the text already cleaned), ElevenLabs (Scribe realtime) | Their streaming APIs | Yes | Presets in V1, beside OpenAI's |
| Google Cloud Speech-to-Text (Chirp), Azure Speech, Gladia, Speechmatics, Cartesia | Their streaming APIs | Yes | Presets after V1 |
| Alibaba Cloud (Paraformer and Fun-ASR realtime), Volcengine, iFlytek | Their WebSocket APIs | Yes | Presets for deployments in China; adapters of the module's own |
| `services/speech` on sherpa-onnx | Its WebSocket server, streaming Zipformer or Paraformer models for Chinese and English | Yes | The optional local speech service (Apache-2.0), a private connection, also used by meetings (R6) |
| On the device | Not called by the server | Yes | Section 5 |

**Any engine is a model connection.** A preset only fills in a provider's address, its kinds of model and how it streams; any other service is added as a connection like every model ([design/models.md](models.md)), and one that speaks OpenAI's transcription API needs no adapter. Dictation products for end users, such as Typeless, are applications with no API to connect; what they do, speech made into finished text, is a speech model followed by tidying (VOI-013), or a provider that does both, as AssemblyAI's Dictation API does.

Keys never leave the server (NFR-02): the page talks only to the workspace, and the workspace to the provider. Letting a page connect straight to a provider with a short-lived token, which some realtime APIs offer, would save a hop but bypass the queue, the policy and the audit; it is not done (decision 0025).

## 5. Engines on the device

| Where | Recognizer | Counts as |
| --- | --- | --- |
| Chrome 139 and later, Edge | The Web Speech API with `processLocally` set; the language pack checked with `SpeechRecognition.available` and fetched with `install` when the person agrees | On the device |
| The same API without `processLocally`, Safari where it does not run locally | The browser vendor's service | The vendor's, off unless allowed (VOI-007) |
| The iOS app | `SFSpeechRecognizer` with `requiresOnDeviceRecognition` | On the device |
| The Android app | The on-device `SpeechRecognizer` (Android 12 and later) | On the device |
| Firefox, older browsers | None | The microphone says why (VOI-054) |

The device engine in the page is an adapter of `VoiceInput` with the same events as the server's frames, so the composer cannot tell them apart. The server still starts the session (the checks, the limits, the audit) but sees no audio and no text; the client reports how it ended, and that is what the audit holds. A recognizer in WebAssembly (sherpa-onnx's web build) could make every browser an on-device engine; it is a later step, for the size of its models.

### 5.1 Who decides

An engine on the device is offered where three things agree, asked in this order:

1. **The deployment** lists it in `models.voice.engines` (`WORKSPACE_MODELS_VOICE_ENGINES`). The default lists `server` and `device`: the vendor's service is not offered anywhere until a deployment adds it.
2. **The organization** has its switch on: `models.voice.onDevice`, on unless turned off, and `models.voice.vendorService`, off unless turned on (VOI-007). Both are in Admin › Apps › Models with the other voice settings, and are settings like every other: read and changed through `admin.setting.list` and `admin.setting.change`, over HTTP, MCP and the command line.
3. **The client** says it has the recognizer, in `recognizers` of the session's start and of `models.voice.get`. A client names `device` only when it can keep both audio and text on the device for the session's language, now; a recognizer whose language pack would first have to be fetched is not one yet.

The server then takes the first engine, in the order the person and the organization prefer, that passes all three, and for the server's own engine the use's switch, the policy and the budget (section 3). Two rules narrow it further, whatever the settings say: an end-to-end encrypted conversation (`encrypted: true`) is given `device` or refused with `device_only`, never `server` or `vendor`; and an organization that keeps speech in the company (`models.voice.companyOnly`) is never given `vendor`.

### 5.2 A session on the device

```
client                                              models module
  │ which recognizers are here for the language?     (SpeechRecognition.available, the phone's own check)
  │ POST /workspace-api/models/voice/sessions {use, language?, encrypted?, recognizers: ["device"]}
  │ ───────────────────────────────────────────────▶ the same checks as for the server's engine;
  │                                                  the session counts as one of the person's two
  │ ◀─ {engine: "device", session, language, maxSeconds, silenceSeconds, ending}      (no ticket)
  │ recognize with the device's recognizer, held to the device
  │ show partial and final text; apply the silence rule and maxSeconds; Send, Stop, Cancel
  │ POST /workspace-api/models/voice/sessions/<session>/end {outcome, seconds, error?}
  │ ───────────────────────────────────────────────▶ one audit record: who, the use, engine "device",
  │                                                  seconds, the ending; the session is closed
  │ onText(text, "send")  → the composer sends, as after a session of the server's engine
```

- **Nothing heard crosses.** There is no ticket, so the WebSocket cannot be opened for the session. The end's body is at most 1 KiB and holds an outcome, a number and an error code; any other field is dropped where the request is read. The whole-recording route refuses an encrypted conversation before reading its body.
- **The limits are the server's.** `maxSeconds`, `silenceSeconds` and `ending` come with the start and the client keeps to them; the session counts against the two a person may have open (VOI-052). The audit holds no more seconds than the session was open and than `maxSeconds`. A session whose end never comes is closed by the server 60 seconds after its longest duration, as `failed`. Recognition on the device calls no model, so it is no usage and counts against no budget.
- **The outcome** is one of `sent`, `reviewed`, `cancelled`, `failed`, `limit`. For `failed`, `error` is one of the standard error codes (`forbidden` for a refused permission, `unsupported` for a recognizer that cannot stay on the device, `unavailable` otherwise); anything else is recorded as `unavailable`, since a recognizer's own message may repeat what was said.
- **No trading.** A session granted as `device` runs on the device or fails; a client never continues it with the vendor's service or with the server's engine. What was recognized before a failure stays in the composer, unsent (VOI-010).

### 5.3 The page

`platform/client-core/src/voice/device.ts` adapts the Web Speech API. It asks `SpeechRecognition.available({ langs, processLocally: true })` for the session's language: `available` makes the browser a `device` recognizer; `downloadable` and `downloading` do not, and the voice input's settings menu then offers to fetch the pack with `SpeechRecognition.install`, which is the person's agreement to the download. Every browser with the API is a `vendor` recognizer. A session granted as `device` sets `processLocally`, which makes the browser fail with `service-not-allowed` rather than reach its maker's service; `vendor` leaves it unset.

The recognizer runs continuously with interim results, and its results become `partial` and `final` messages, its start `ready`, its end after `stop` `done`. A recognizer that ends by itself on a long pause is started again and its segments follow the earlier ones, so that a pause does not end listening (VOI-004). The capture worklet of section 3 still runs: it gives the timer, the meter, the silence rule and the longest duration, exactly as with the server's engine, and its samples are not kept or sent. The status line says where the person is heard: "Listening on this device", or "Listening with this browser's speech service".

### 5.4 The native apps

An iOS or Android app uses the same three calls with its OAuth bearer token ([clients.md](clients.md), section 2), described by the OpenAPI document and by `platform/core/src/voice.ts`: `models.voice.get` to show the microphone enabled or disabled with its reason, the session's start, and the session's end. Nothing here is specific to one platform, and an app needs no second protocol.

| Step | iOS | Android |
| --- | --- | --- |
| Is there a `device` recognizer for the language? | `SFSpeechRecognizer(locale:)` exists, `isAvailable` and `supportsOnDeviceRecognition` are true, and speech recognition is authorized | `SpeechRecognizer.isOnDeviceRecognitionAvailable(context)` on Android 12 (API 31) and later; the language checked with `checkRecognitionSupport` on Android 13 and later |
| Is there a `vendor` recognizer? | `SFSpeechRecognizer` is available without on-device support: Apple's servers | `SpeechRecognizer.isRecognitionAvailable(context)`: the system's recognition service, which may be its maker's |
| Start | `POST …/voice/sessions` with `recognizers`, `language`, `encrypted` for an encrypted room | The same |
| Granted `device` | A request with `requiresOnDeviceRecognition = true` and `shouldReportPartialResults = true` | `SpeechRecognizer.createOnDeviceSpeechRecognizer(context)` with `EXTRA_PARTIAL_RESULTS`; never `createSpeechRecognizer` |
| Granted `vendor` | The same request without `requiresOnDeviceRecognition` | `createSpeechRecognizer(context)` |
| Granted `server` | The WebSocket of section 3 with the ticket, or the whole-recording route | The same |
| While listening | Partial results replace the segment's text; final results are kept; the app measures the level for the silence rule and stops at `maxSeconds` with the outcome `limit` | The same |
| End | `POST …/voice/sessions/<session>/end` once, also when the app goes to the background or the person cancels | The same |

The rules of 5.2 are the app's too: `device` is named only when recognition and its language stay on the phone; a session granted as `device` never continues with another engine; the text is sent through the conversation's own path, encrypted by the app where the room is; the audit receives the outcome and the seconds and nothing said. The gestures and the states are those of section 6, drawn natively (VOI-012). The protocol's version is `VOICE_VERSION`; within it fields are only added, and an app ignores what it does not know ([clients.md](clients.md), section 3).

## 6. The interface

Measured against the references of [requirements section 2](../requirements-voice-input.md#2-what-googles-products-do-as-the-reference) by the rules of [ui/references.md](../ui/references.md) when built: the Gemini web app's prompt box, Google Chat's composer on the web and on Android. What was read, and what could not be, is in [ui/voice-input.md](../ui/voice-input.md).

- **Idle.** A microphone icon button in the composer's row, its tooltip naming the shortcut. On a phone, in Chat, the send button shows the microphone while the composer is empty (VOI-031). Disabled with the reason as its tooltip when voice input cannot run (VOI-010).
- **Listening.** The text field gives way to a waveform with the elapsed time, the live text above or in place of it, and three controls: Cancel (×), Stop (a square), and Send, the filled primary button, as in the Gemini app. The text typed before is kept, and the speech lands at the cursor (VOI-002).
- **Transcribing.** With an engine without partials, after the end: a short progress state, Send disabled until the text comes.
- **Phones.** Tap toggles. Press and hold listens until release, which sends; sliding left past a mark cancels, sliding up locks it open, after which Send ends it (VOI-012, VAT-15).
- **Language.** A menu on the microphone (a long press on a phone): the session's language, remembered as `models.voice.language`; "send when I stop speaking" where the organization allows the person to choose.
- **Keyboard and screen readers.** Ctrl+Shift+S, ⌘+Shift+S on a Mac, starts and ends with the person's ending; Escape cancels; Enter sends. The button is a toggle with `aria-pressed`; a polite live region announces listening, transcribing, sent and each error; the live words are not read out word by word. The shortcut is checked against the editors' own before it is fixed.
- **Messages.** Every label and error is a message of client-core's catalog (`workspace.voice.*`), in every interface language.
- **Size.** The component, its worklet and the device adapter are a chunk of their own, fetched when a composer with voice input is shown; nothing in the first script (VOI-053).

## 7. Copilot

The Copilot panel's composer ([design/copilot.md](copilot.md)) puts `VoiceInput` with the use `copilot.voice`. A spoken prompt is a user message with `input: "voice"` in its metadata, which the conversation shows as a small microphone mark (VOI-020). Speaking during a run is allowed, and what Send does then is what Send does for typed text at that moment (VOI-021). Built in V2 ([modules/copilot](../../modules/copilot/DESIGN.md)): Copilot keeps a prompt and its answer as one run, so the mark is `input: "voice"` on the run, given on `copilot.run.start` and `copilot.run.steer` by the page and by any program that wrote down what a person said; the model is given the words alone.

Reading answers aloud (P1) goes through `speak` with the use `copilot.speech`, or the device's own speech synthesis where an organization prefers it, and stops when the person speaks or types. Built in V5 ([modules/copilot](../../modules/copilot/DESIGN.md), [modules/models](../../modules/models/DESIGN.md)): `models.speech.get` says what may read, by the engines of section 5.1, so `device` is a voice the browser says works on the device and `vendor` one of its maker's service, behind the same two switches as for listening; `copilot.run.speak` has the speech model read a run's answer, of which the server takes the text alone; the page speaks with the device's voice itself, and no text reaches the server for that. Reading starts by the button under an answer or by the person's saved choice `copilot.readAloud`, and ends on the stop control, a new prompt, typing or speaking, and leaving the conversation.

Tidying (VOI-013, P1) is built in V5 too: the shared voice input hands a composer the words that were said and whether the organization tidies the use; Copilot's composer sends those words alone to `models.voice.tidy` and holds the answer as a proposal, the tidied words in the field and the words as said above it, until the person sends or undoes it. The models module takes an answer only when it adds no word. Chat's composer does not tidy yet.

**Hold to talk.** In Admin › Apps › AI & knowledge › AI models and policies, assign a server transcription model to Voice input and enable Voice input in Copilot. The assistant must also be enabled and the person’s Workspace Agent active. When `models.voice.get` reports a ready server engine for `copilot.voice`, the header star shows the shortcut in its tooltip.

Hold the star or the right Option / Alt key for 220 ms to see the live transcript and the current selection. Release to send the prompt with `input: "voice"`. Space keeps listening after release, Enter sends while locked and Escape cancels. Losing focus during an unlocked recording cancels it. A duration limit leaves the transcript for review. A person can change or disable the shortcut in Personal settings › Voice & speech or through `models.voice.set`. Disabling the keyboard shortcut leaves the star available.

The browser synthesizes cues for listening, sending and cancelling using the pack chosen in Admin › Account › Brand. Voice and call cues have separate mute preferences on each device.

**Workspace Agent calls (VOI-023).** The employee controls in-workspace calls in their private Chat thread. They choose a one-time callback in their selected time zone, optionally associated with a readable calendar event, or a rule for a new proposal that needs their decision. A private change event wakes the header. The header also checks the current invitation on entry and reconnect. The owner accepts, declines or ends the invitation through `copilot.agent.call.respond`.

Accepting opens the same private thread used for typed replies. The server derives the opening for `copilot.agent.call.speak` from the owner's invitation. For each spoken turn the client uses the normal voice grant, microphone and transcription. A pause ends a turn hands-free. A review setting retains the text for the person to edit before sending. Both voice and text reach `copilot.run.start` or steer the current run. Tool execution and confirmations stay in that run. The agent reads completed replies with the configured speech engine. Beginning to speak, typing in Chat, or pressing the interrupt control stops playback. Microphone failure leaves the text conversation available. Hang-up releases the local microphone and playback immediately; reloading a tab requires an explicit resume.

The call keeps its media in memory and the thread keeps the sent transcript. A person who explicitly records and sends a private voice message also sends an audio attachment for replay, with the thread's owner access and deletion. The workspace does not record an entire call.

## 8. Chat

Chat is built on Matrix ([its design](../../modules/chat/DESIGN.md), package M1); the composer is the Chat client's.

- **Dictation** (V3) is available when the organization's `chat.voice` model is ready. The composer offers it in a split button with audio recording and remembers the chosen action on this device. The client requests review even on silence or touch release, regardless of a saved send preference. The composer inserts the words into the current draft. Sending that draft posts `m.room.message` with `msgtype: m.text` (VOI-030). A mark for those who want others to know, a field of the workspace's own namespace that other Matrix clients ignore, is not built.
- **Encrypted rooms.** Where the conversation is encrypted, the composer asks the start with `encrypted: true`, and the server offers only the device engine or refuses with the reason (VOI-032, VAT-11). The server never receives that audio. Chat has no encrypted conversations yet; its contract carries the flag and its composer honours it.
- **Voice messages** (V3, with voice input) follow what other Matrix clients send and play: an `m.audio` event with the voice flag and waveform of MSC3245 and MSC1767. The page records 16-bit PCM as a WAV file with the voice input's own capture, not Opus from `MediaRecorder`: the models module transcribes PCM and refuses compressed audio, every browser plays WAV, and no converter is part of the install. The Chat module transcribes it in the background through `chat.voiceMessage` on the batch queue and has the provider write the transcript as a related event of the workspace's own, which the client shows under "View transcript", search indexes, and retention removes with the message (VOI-033). In an encrypted room, the transcript would be made by the sender's device engine and travel inside the encrypted event, or there is none; that waits for encrypted conversations. The recording is kept in the provider's media store, with its message, not in Drive: a recording means little on its own, and what matters is its transcript, which is the message's searchable text, read by search, by agents and by programs through Chat's capabilities under the caller's access ([decision 0026](../decisions/0026-chat-files-and-guests.md)). Keeping recordings for less time than messages is not built, since the provider has no call to remove media. The detail and what is open are in [Chat's design](../../modules/chat/DESIGN.md#voice).
- Chat stays independent of Copilot (SUP-01): it depends on client-core and on the models module's endpoint, as Copilot does.

## 9. Security, privacy and audit

- **Audio retention.** Dictation and agent calls hold audio in memory for the session and release it afterwards (VOI-011). An explicitly sent voice message retains its audio as an attachment. Access and deletion follow the message.
- **What crosses the socket is checked.** The page's origin for a socket opened with the session's cookie; a ticket used once, within 60 seconds, by the person it was made for; frames of at most 64 KiB; audio arriving faster than twice real time refused; a session closed after 10 seconds without audio or at its longest duration.
- **Policy before engine.** Where data may not leave the company or a region (GLB-055 to GLB-057), the start offers only engines that keep to it; a fallback never crosses the policy, and an engine never changes mid-session.
- **Audit.** Each session writes one record through the audit log: the person, the organization, the app (the grant, for a native app), the use, the engine and connection, seconds, the ending (`sent`, `reviewed`, `cancelled`, `failed`, `limit`) and the error, never the audio or the words (VAT-16). The message that is sent is recorded where messages are recorded, as any message is.
- **Programs.** The session's start is a route of the page and the apps, not a capability offered over MCP; a program cannot listen for a person (VOI-042). The settings are read and changed through the configuration service's capabilities like every setting.

## 10. Packages

| Id | Package | Needs | Must pass |
| --- | --- | --- | --- |
| V1 | The shared voice input: the protocol, the models module's voice endpoint with tickets, streaming and the whole-recording route, `streamTranscribe` and `transcribe` with bytes, the OpenAI realtime and OpenAI-compatible engines, the settings, usage in seconds and the audit; `VoiceInput` in client-core with Send, Stop, Cancel, the live text, the silence rule, the states, the shortcut and its messages | A1, W14 | VAT-03, VAT-05 to VAT-08, VAT-10, VAT-12 to VAT-14, VAT-16, VAT-18 |
| V2 | Copilot's voice input: the composer, the spoken mark, speaking during a run | V1, C1 | VAT-01, VAT-02 |
| V3 | Chat's voice input and voice messages: the composer, the microphone in place of Send on a phone, hold, slide and lock, encrypted rooms on the device only; recording, playing, transcripts in the background, search by transcript, a split button for dictation and recording | V1, M1 | VAT-04, VAT-09, VAT-11, VAT-15, VAT-17 |
| V4 | Engines on the device: the Web Speech API on the device, the vendor's service behind its switch, the device's sessions in the audit; the protocol's description for the iOS and Android apps (section 5) | V1 | VAT-11 with a device engine: `apps/api/src/voice.test.ts` on both databases, `tests/voice-device.spec.ts` in the browser |
| V5 | P1: tidying transcripts, reading Copilot's answers aloud | V1, A1 | Scenarios of its own, V5-01 to V5-10: [modules/models/PLAN.md](../../modules/models/PLAN.md#v5-tidying-and-reading-aloud) and [modules/copilot/PLAN.md](../../modules/copilot/PLAN.md#v5-tidied-transcripts-and-answers-read-aloud) |

`services/speech` comes with R6; whichever of V1 and R6 is built first builds it, and the other uses it. More engines are presets of the same interface and can come at any time after V1.

## Settled

The owner's answers of 2026-11-21:

- **Ending on a pause** is off by default in composers, including on phones. A live call the employee accepts uses hands-free turn taking and honors their review setting.
- **Voice messages** come with voice input in Chat (V3), not later.
- **Tidying** is off by default.
- **Engines.** OpenAI's realtime and OpenAI-compatible engines, Deepgram, AssemblyAI and ElevenLabs come as presets in V1; Google, Azure, Gladia, Speechmatics, Cartesia and the providers for China follow; any other is a model connection.
- **Audio always goes through the workspace's server**; a page never connects to a provider.
- **A voice message's recording** is kept in the message provider's media store with its message, not in Drive; its transcript is the message's text, which search, agents and programs read by conversation.

## Open

- **Opus on the wire.** Proposed later, if PCM's 32 KB a second proves too much on phones' networks.
- **The device per use.** Section 2 says an organization allows the device's engines per use and that the Uses page lists them with the server's models. What is built is one pair of switches for the organization, in Admin › Apps › Models; a use's own allowance and its row on the Uses page are not.
- **Two ways to take the device away.** An organization can turn `models.voice.onDevice` off or shorten `models.voice.engines`; either is enough. Whether the list should be the deployment's alone, now that the switches exist, is the owner's choice; removing the organization's scope from it would change a published setting.
- **One capture for meter and recognizer.** In the page the Web Speech API opens the microphone itself while the capture worklet measures the level, so the microphone is opened twice. Chrome's `SpeechRecognition.start()` can be given a `MediaStreamTrack`; using the capture's own track would make it one, and was left until it can be tried in the browsers that have it.
- **Safari.** Its recognizer may run on the device, and the page cannot tell; it counts as the vendor's, so an encrypted conversation has no voice input there.
