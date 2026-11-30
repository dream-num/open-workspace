# Open Workspace supplementary requirements: voice input in Copilot and Chat

Version: 1.1
Date: 2026-11-21
Main document: [Open Workspace architecture requirements](requirements.md) v1.2; [requirements-copilot-sites.md](requirements-copilot-sites.md) for Copilot
For: product, front end and back end, the models module, Copilot, Chat, the native apps, testing

Written in English from the owner's request of 2026-11-21: Copilot and Chat both take voice input; the speech recognition behind it is a model or an API an administrator configures; what is said is sent as soon as the person finishes; where Google's Gemini or Google Chat have the feature, they are the reference. The technical design is [design/voice-input.md](design/voice-input.md).

Version 1.1, of the same day, records the owner's answers: ending on a pause and tidying the transcript stay off by default; voice messages in Chat come together with voice input; engines from abroad are offered as presets, and any other is a model connection like every model; audio always goes through the workspace's server.

What follows are requirements to implement and accept, not a description of code. Ids, names and protocols are proposals and may change as long as their meaning is kept.

## 1 Scope and terms

| Term | Meaning |
|---|---|
| Voice input | Speaking into a composer instead of typing: the speech becomes text, and the text is what is sent. The default meaning of every requirement below |
| Speak and send | Voice input that ends in sending: the person finishes speaking and the message or prompt goes, with no second step (the owner's requirement) |
| Speak and review | Voice input that ends with the text in the composer, to edit and send by hand |
| Voice message | In Chat, a recording sent as audio, with its transcript beside it, as Google Chat has them |
| Engine | What turns speech into text: a speech model reached through the workspace's models module (a cloud provider, a relay, a company's own server, the optional local speech service), or a recognizer on the person's device |
| Use | A place that needs a model, declared by a module, configured in Admin › Apps › AI models ([design/models.md](design/models.md)) |

Out of scope here: transcription of meetings and recordings (RTC-043 to RTC-045), which shares the engines; voice commands that edit a document, as Docs voice typing has.

## 2 What Google's products do, as the reference

Measured and compared when built, by the rules of [ui/references.md](ui/references.md). From their published descriptions:

| Product | Voice input | What we take |
|---|---|---|
| Gemini on the web | A microphone in the prompt box; the words appear in the box as they are spoken; after stopping, the microphone becomes the send button | The microphone in the composer; the live transcript |
| Gemini app on Android, 2026 | While speaking, the text field becomes a waveform with two ways out: Stop, which leaves the transcript in the box for editing (speaking again adds to it), and Send, which sends at once and shows what was said above the answer. It no longer cuts the person off at a pause; a long press keeps the microphone open | Two ways out, Send being the main one; not ending on a pause by default; the lock |
| Gemini app, 2024 | Voice prompts were sent automatically once the person stopped speaking; people with longer prompts asked for a way to keep the microphone open | Ending on silence is an option, not the default |
| Google Chat | On a phone the send button is a microphone while the composer is empty. A recording shows a waveform and a timer, can be heard, recorded again or deleted before sending, and is a message like any other: quoted, reacted to, replied to in a thread. A transcript can be shown under it, in the account's language. On the web the microphone records too | The microphone in place of Send on a phone; voice messages with transcripts (P1) |
| Google Docs | Tools › Voice typing, with a language picker and spoken punctuation; an administrator can turn it off | The language picker; the administrator's switch |
| Gmail, Docs, Keep Live (2026) | Conversations with Gemini by voice that draft and organize | An interruptible conversation with the person’s Workspace Agent (VOI-023) |

Where the reference and these requirements differ, these requirements govern: Google offers no choice of speech engine, and its Chat sends voice messages rather than dictated text.

## 3 Requirements

### 3.1 For every composer

**VOI-001 P0 One voice input, shared**
Copilot's composer and Chat's composer use one voice input: the same button, states, settings, errors and engines. Another module's composer (a comment, a mail later) gets it by declaring a use; nothing is written twice.

**VOI-002 P0 Speak and send by default**
Tapping the microphone starts listening. Finishing ends in sending: tapping Send, tapping the microphone again, pressing Enter, or releasing the button when it is held. A second way out, Stop, leaves the text in the composer to review (speak and review). Whatever was typed before is kept, and the speech is added where the cursor was. Only text the engine has finished is sent; the person sees it in the conversation as an ordinary message from them.

**VOI-003 P0 The person sees what they say**
While listening, the composer shows that it is listening, a level meter or waveform, the time spoken, and the words as they are recognized when the engine gives partial results. With an engine that only answers at the end, the person sees "transcribing" until the text arrives, and sending waits for it.

**VOI-004 P0 Ending on a pause is an option, off by default**
Listening does not end because the person pauses. An organization, and then each person where it allows, may turn on "send when I stop speaking", with the length of the silence that counts as the end (default 2 seconds when on). Listening always ends at the longest duration allowed (VOI-008), with what was said kept.

**VOI-005 P0 The person may change their mind**
Cancel (Escape, the cancel button, sliding away on a phone) ends listening and sends nothing, and puts nothing in the composer. Text that arrives after a cancel is dropped.

**VOI-006 P0 The engine is configured, not built in**
Speech recognition is a use of the models module, so an administrator chooses the model or the API for it as for every other use: a cloud provider's speech model, any service with an OpenAI-compatible transcription API, a company's own speech server, or the optional local speech service. The deployment, the organization and the person each narrow what the level above allows (CFG-04). Changing the engine needs no change in Copilot or Chat and no restart.

**VOI-007 P0 Engines on the person's device are a choice of the administrator**
A recognizer that runs on the person's device (the browser's on-device recognizer, the phone's own) may be allowed as an engine: no audio leaves the device. A recognizer that sends the audio to the browser's or the phone's vendor is a separate choice, off unless an administrator turns it on, since the audio then goes to a service the organization has not configured.

**VOI-008 P0 Limits**
Each use has a longest duration for one utterance (default 120 seconds for speak and send, 10 minutes for a voice message) and counts against the models module's budgets and quotas. Calls wait in the engine's queue as interactive work. A limit that is reached says so; a refusal never sends anything.

**VOI-009 P0 Language**
The engine is asked for the person's interface language unless they pick another in the voice input's language menu, which remembers their choice. An engine that detects the language may be asked to. Hints (the names of the conversation's members, the open file's name, the organization's terms) are passed to engines that take them. Text is written with the punctuation of its language; Chinese, Japanese and Korean get no spaces between words.

**VOI-010 P0 States are explicit**
Each of these has its own message and none sends anything: no microphone; the browser's or the system's permission refused, with how to allow it; voice input turned off by the organization; no engine configured; the engine out of reach or busy; the budget used up; the network lost while listening (what was recognized so far stays in the composer). A disabled microphone says why, as every unavailable command in the default client does.

**VOI-011 P0 Privacy and audit**
Audio from speak and send is streamed through and not kept: not on disk, not in logs, not in events. The text is kept only as the message it becomes. The audit log records that a voice input session ran: who, for which use, with which engine and connection, how long, and how it ended, never the audio or the words. Where the policy says data may not leave a region or the company (A2, GLB-055 to GLB-057), only engines that keep to it are offered and a call to another is refused.

**VOI-012 P0 Keyboard, screen readers, phones**
A shortcut starts and ends voice input in a focused composer (Ctrl+Shift+S on Windows and Linux, ⌘+Shift+S on a Mac, as Docs voice typing). The states are announced to screen readers. On a phone, a short tap toggles listening, a long press holds it until released, which sends, a slide cancels, and a slide up locks the microphone open. The native apps use the same rules (VOI-041).

**VOI-013 P1 Tidying the transcript**
Where an organization turns it on for a use, a fast text model may tidy the transcript before it is sent: remove filler words and false starts, fix punctuation, never change the meaning or add content. Off by default. The person can see the words as spoken.

### 3.2 Copilot

**VOI-020 P0 A spoken prompt is a prompt**
What is said is sent to Copilot as the person's message, with the same context (COP-03) and the same delegation (COP-10) as a typed one, and the run starts at once. The conversation shows the text, marked as spoken.

**VOI-021 P0 Speaking while Copilot works**
The person may speak while an answer is being written. Sending then does what sending a typed message does at that moment; listening itself never stops or cancels a run.

**VOI-022 P1 Reading the answer aloud**
A person may have Copilot's answers read aloud, by a speech model of the models module (a use of its own) or the device's voice. Off by default.

**VOI-023 P2 A live conversation**
An employee can allow their Workspace Agent to call them inside the workspace at a time they choose or when a proposal needs their decision. They can associate a scheduled callback with a calendar event they can read. With calling off, the agent sends private text. An invitation gives the employee a choice to accept or decline. Accepting opens an interruptible spoken conversation in the same private thread as their typed replies. The agent can act through its ordinary tools, including Calendar, subject to the same permission and confirmation rules.

Call audio is transient. The thread retains sent text and transcripts. Only an explicitly sent voice message retains a recording, which the sender can play and delete. Muting, declining, hanging up and leaving the page release the microphone. Reopening the page requires the person to resume an accepted call before it can use the microphone again.

### 3.3 Chat

**VOI-030 P0 A spoken message is a text message**
What is said is sent as an ordinary text message into the conversation or the thread whose composer it was, with the person as its author; readers see a message like any other. Nothing in the message says it was spoken unless the person's setting adds a mark.

**VOI-031 P0 The composer follows Google Chat**
On a phone, the send button is a microphone while the composer is empty and the send button once it has text. On a computer the microphone sits beside the other composer buttons. Speech is added to a draft that has text, and Send sends all of it.

**VOI-032 P0 Encrypted conversations**
In an end-to-end encrypted conversation the server must not hear what is said: only an engine on the person's device may be used, and where none is allowed the microphone is disabled with that reason.

**VOI-033 P0 Voice messages**
A person can send a voice message: record with a waveform and a timer, listen, record again or delete, and send. Recipients play it on every device and form factor, and can show its transcript, made by a use of the models module in the background, in the language of the message. It is a message like any other: quoted, reacted to, replied to in a thread, kept and exported by the retention rules for messages. Its recording is kept with the message in the message provider's media store, encrypted with it in an encrypted conversation and removed with it; an organization may keep recordings for less time than messages, after which the transcript stays as the message's text. The transcript is what the message says: search finds it, and agents and programs read it through Chat's capabilities, by conversation and under the caller's access, like any message's text. An organization may turn voice messages off apart from voice input. In an encrypted conversation the transcript is made on the sender's device or not at all.

**VOI-034 P0 Choosing between the two in Chat**
Where both are on, the person chooses in the voice input's menu whether the microphone sends text (the default) or a voice message, and the choice is remembered.

### 3.4 Administration and settings

**VOI-040 P0 Settings**
| Level | Sets |
|---|---|
| Deployment | The connections and speech models; whether on-device and vendor engines may be offered at all; the longest durations allowed |
| Organization | Voice input on or off for each module (Copilot, Chat) and voice messages apart; the speech model of each use and its fallbacks; which engines are allowed (server, on-device, vendor); the default way to end (VOI-002, VOI-004); tidying (VOI-013); budgets |
| Person | Speak and send or speak and review; ending on a pause, where allowed; their language for voice input; their engine among those allowed, where the organization lets people choose |

Each is a setting of the configuration service, shown in Admin with where its value comes from, and changed against the version it was read at (CFG, ADM).

**VOI-041 P0 One protocol for every client**
The web page, the phones' form factor and the native apps (decision 0013) use one published, versioned protocol for streaming speech to the workspace and receiving text, carried by the same authentication as the HTTP API (K1). A native app may use its platform's on-device recognizer where VOI-007 allows.

**VOI-042 P0 Programs**
The settings and the engines' state are read through capabilities like every setting; a program cannot use voice input on a person's behalf, and the capability that starts a session is not offered over MCP.

## 4 Non-functional requirements

| Id | Requirement |
|---|---|
| VOI-050 | With a streaming engine on a normal network, the first words appear within 1 second of being spoken, and the final text within 1 second of finishing. With an engine that answers at the end, the text of 15 seconds of speech arrives within 3 seconds |
| VOI-051 | Audio is captured at 16 kHz mono (or the engine's rate) and streamed in small frames; a connection that drops is not reopened silently in the middle of an utterance |
| VOI-052 | One person has at most two sessions at once (two tabs); more are refused clearly |
| VOI-053 | Voice input adds nothing to the first script of the page: it loads when a composer that has it is shown (the 100 KB budget) |
| VOI-054 | Works in the browsers the default client supports; where the browser lacks what a mode needs, the microphone is disabled with the reason |

## 5 Acceptance scenarios

| Id | Scenario | What must be observed |
|---|---|---|
| VAT-01 | In Copilot, the person taps the microphone, speaks, and taps Send | The prompt is sent with the open file's context, the run starts, the conversation shows the spoken text, marked as spoken |
| VAT-02 | The same, ending with Stop, then speaking again and editing | The first text stays, the second is added at the cursor, nothing is sent until Send |
| VAT-03 | "Send when I stop speaking" is on, with 2 seconds | After a pause of 2 seconds the message is sent; with it off, a pause of 10 seconds sends nothing |
| VAT-04 | In a Chat thread, the person speaks and finishes | A text message by them appears in that thread for every member, as a typed one would |
| VAT-05 | No speech model is configured | The microphone is disabled with the reason; an administrator adds an OpenAI-compatible endpoint in Admin and the next try works, with no restart |
| VAT-06 | The speech use is moved from a cloud provider to the company's own server | Copilot and Chat work unchanged; usage shows the new connection |
| VAT-07 | The browser's microphone permission is refused | The reason and how to allow it are shown; nothing is sent |
| VAT-08 | The network drops after 10 seconds of speech | What was recognized stays in the composer, unsent, with the reason; no partial message appears in the conversation |
| VAT-09 | The organization turns voice input off for Chat | Chat's microphone is gone or disabled with the reason, Copilot's still works, and a session for Chat is refused by the server |
| VAT-10 | The policy keeps data in the company and the only speech model is a cloud one | Voice input is unavailable with the reason; the cloud engine is never called |
| VAT-11 | An encrypted Chat conversation, with only server engines allowed | The microphone is disabled with the reason; with on-device engines allowed, speech is recognized on the device and no audio reaches the server |
| VAT-12 | The organization's speech budget is used up | Voice input is refused with the reason; typing still works |
| VAT-13 | A person whose language is Chinese speaks Chinese mixed with English terms | The text is right in both, with Chinese punctuation and no spaces between Chinese words |
| VAT-14 | Cancel while speaking, on the computer and by sliding on a phone | Nothing is sent and nothing is left in the composer |
| VAT-15 | On a phone, hold the microphone, speak, release | The message is sent; locking the microphone and releasing does not end it until Send |
| VAT-16 | A voice input session ends | The audit log shows who, the use, the engine, the duration and the outcome, and neither audio nor text |
| VAT-17 | A voice message is recorded, heard, recorded again and sent | Members play it on the web and on a phone, open its transcript, find it by a word of it in search; it is quoted and replied to in a thread |
| VAT-18 | The keyboard shortcut and a screen reader | Listening starts and ends from the keyboard, and each state is announced |
| VAT-19 | An employee enables a scheduled or proposal callback, then accepts or declines it on the web | Declining uses no microphone. Accepting allows speech and typing in the same private thread. Starting to speak interrupts the agent’s audio. A denied or disconnected microphone leaves private text and Hang up available |
| VAT-20 | The employee sends a recording as a private voice message, replays it, then deletes it | Playback checks the owner’s access and deletion removes replay. Dictation and live call turns retain only their sent text |

## 6 Relation to the main requirements

| This supplement | Main requirements |
|---|---|
| VOI-006, VOI-040 | AG-05 (models can be added and replaced), CFG-04, CFG-05, ADM-02 |
| VOI-011 | CFG-05, NFR (audit), GLB-055 to GLB-057 (regions) |
| VOI-020, VOI-021 | COP-03, COP-08, COP-10 |
| VOI-030 to VOI-034 | COM-03, SUP-01 (Chat does not depend on Copilot) |
| VOI-041 | Decision 0013 and [design/clients.md](design/clients.md): published protocols for the native apps |
| Engines | RTC-043: one set of speech engines for meetings and for voice input |

## References

- Gemini app voice input redesign on Android: [9to5Google, 2026-03-19](https://9to5google.com/2026/03/19/gemini-voice-input-redesign/)
- Gemini sending voice prompts by itself: [9to5Google, 2024-02-10](https://9to5google.com/2024/02/10/gemini-voice-send); keeping the microphone open: [Android Authority](https://androidauthority.com/google-gemini-mic-lock-3609163)
- Voice messages in Google Chat: [Workspace Updates, 2024-03-26](https://workspaceupdates.googleblog.com/2024/03/send-voice-messages-in-google-chat.html), [their transcripts, 2024-10-08](https://workspaceupdates.googleblog.com/2024/09/voice-message-transcriptions-google-chat.html), [Chat Help](https://support.google.com/chat/answer/14763931)
- Voice typing in Google Docs: [Docs Help](https://support.google.com/docs/answer/4492226)
- Voice in Gmail, Docs and Keep: [Google blog, 2026-09-03](https://blog.google/products-and-platforms/products/workspace/voice-features-gmail-docs-keep/)
