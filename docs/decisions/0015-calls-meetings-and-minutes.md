# 0015 Calls, meetings and minutes

Date: 2026-11-21. Status: accepted. Adds to [0006](0006-chat-and-meet-built-here.md) for Meet, and replaces package M2 of the roadmap. Item 3 is replaced by [0016](0016-heavy-work-optional-and-queued.md), which also makes the media process of item 2 an optional service, `services/media`. The `ModelProvider` its consequences name is the models module of [0018](0018-models.md), package A1. [0019](0019-licenses.md) settles its open FFmpeg build as an LGPL one, and the licenses of the speech models.

## Context

The owner of the project brought a requirements draft for calls in Chat, Meet, the real-time communication (RTC) they share, and recording, transcription and minutes written by a model: 54 requirements, 30 acceptance scenarios and 9 work packages, in Chinese. Reviewed against the project's records, it was sound in its model (layered states, business ids apart from media ids, revocation that reaches connected media, artifacts each authorized on its own, minutes with evidence) and differed from them in places:

- It put the media in a Rust service on the mediasoup crate. [Decision 0006](0006-chat-and-meet-built-here.md) chose the mediasoup npm package because `pnpm install` fetches its worker prebuilt. The crate builds that C++ worker from source on every build, with Python and pip, a C++ toolchain and network. The worker forwards the media in both cases, so the choice is only about the control layer.
- It proposed faster-whisper, a Python service, for speech recognition. Decision 0006 says an engine comes with the one install and nobody sets up a second service for it.
- It did not mention the native apps, which [decision 0013](0013-clients.md) puts in repositories of their own on published protocols.
- Its environment variables used `UVW_`, its packages C01 to C09 (C1 is Copilot's), and its capability ids did not all start with the module that owns them, which the registry requires.

The owner answered on 2026-11-21.

## Decision

1. **The requirements govern calls, Meet and meeting records**: [requirements-rtc-meet.md](../requirements-rtc-meet.md), version 1.1, written in English from the draft with the answers below, and with its differences from the draft listed at its start.
2. **mediasoup from npm, in a media process of its own.** The media process is TypeScript on the mediasoup npm package, started as its own process (`apps/media`) and reached by the API over an internal RPC; the API never hosts mediasoup workers. It sits behind `RtcProvider`, so a Rust implementation on the mediasoup crate, or another engine, stays possible. mediasoup's C++ worker stays the exception 0006 recorded.
3. **sherpa-onnx is the default speech recognition**, through its npm package with prebuilt binaries, Apache-2.0, in the worker process: SenseVoice or Paraformer for Chinese, Whisper for other languages, and its diarization for mixed audio, chosen by evaluating real recordings. Model files are fetched by an administrator's command that records their source, version and license. A second provider speaks an OpenAI-compatible transcription API, for a company's own speech recognition. sherpa-onnx is C++ on onnxruntime, so it is a second recorded exception to item 4 of 0006: no Rust engine for speech recognition installs with npm.
4. **Calls in the native apps are in scope.** The signaling protocol is published and versioned with the other client protocols, with a conformance kit. The apps use libmediasoupclient, mediasoup's C++ client, through a wrapper their repositories choose and pin. Incoming calls reach a closed phone through the notifications module: a VoIP push reported to CallKit on iOS, a time-sensitive notification on iOS in mainland China, where apps may not use CallKit, a high-priority message and the system's call screen on Android, and the phone maker's push service where Google's messaging is not available.
5. **Modules and processes.** `rtc` (contracts, the control plane in the API, the client, and the media implementation), `recording`, `transcription` and `minutes`, each a feature chosen at install: Meet requires RTC, recording requires RTC, transcription requires recording, minutes require transcription, and Chat uses RTC when it is there. Processes: the API, the media process, the recorder (`apps/recorder`) and the worker.
6. **Names follow the project.** Environment variables are `WORKSPACE_` and the module's namespace, declared in manifests, with secrets as sealed settings; capability and event ids start with their module; interfaces carry no `I` prefix.
7. **Packages R1 to R10 replace M2.** M1 keeps Chat's text.

## Consequences

- K3, notifications and push, carries VoIP pushes for iOS and providers for the phone makers' push services, besides APNs and FCM.
- R5 needs private storage behind `BlobStorage` (W11) and the outbox (W7); R7 needs the `ModelProvider` that Copilot's C1 builds, and the public document commands.
- A deployment opens media ports: with a WebRtcServer, a UDP and a TCP port per worker. The container setup gains a media service, and the recorder needs FFmpeg, which the deployment provides and the image includes; that is an exception to the one install, recorded here.
- The places of the four new modules are made by R1, when their first package starts.

## Open

- Which FFmpeg build the image ships, LGPL or GPL, and how its license is met. To settle in R5.
- Which iOS and Android wrapper of libmediasoupclient the app repositories start from, or whether they write their own. To settle in R10, by the app repositories.
- Which sherpa-onnx models are the defaults for Chinese and English. To settle in R6, by the evaluation of 9.3 in the requirements.
