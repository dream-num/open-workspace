# Private speech recognition and synthesis

The optional service transcribes a recording entirely on the machine where the operator installed its CPU model. Admin can list the model through an OpenAI-compatible connection and select it for voice input or meeting transcription. All requests require the connection's bearer key. Recordings and transcripts are discarded after the request. To read conventional MP4 files, FFmpeg uses its private temporary seek cache over the bounded input pipe. It unlinks the cache on opening where the OS allows it, otherwise on close.

The main workspace install carries no recognition runtime or weights. The separate service uses Node 24, the platform-specific sherpa-onnx 2.0.3 native addon and an operator-installed FFmpeg. Install the optional service's dependencies in this directory:

```sh
pnpm install --frozen-lockfile
```

For English, obtain the [English Whisper tiny model and upstream reference recordings](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-tiny.en.tar.bz2). The qualified archive is 118,071,777 bytes, SHA-256 `2bd6cf965c8bb3e068ef9fa2191387ee63a9dfa2a4e37582a8109641c20005dd`, measured from that download. After checking the digest, extract the two `tiny.en-*.int8.onnx` files and `tiny.en-tokens.txt` into a model directory. The reference recordings are needed only for the model tests.

For multilingual transcription, obtain the [multilingual Whisper tiny archive](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-tiny.tar.bz2). The qualified archive is 116,204,861 bytes with SHA-256 `c46116994e539aa165266d96b325252728429c12535eb9d8b6a2b10f129e66b1`. Extract the two `tiny-*.int8.onnx` files and `tiny-tokens.txt` together. For a second multilingual option, the [Whisper base archive](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-base.tar.bz2) is 207,557,382 bytes, SHA-256 `911b2083efd7c0dca2ac3b358b75222660dc09fb716d64fbfc417ba6c99ff3de`. Its quantized encoder, decoder and tokens occupy 160,609,290 bytes. All three use the [MIT-licensed Whisper weights](https://github.com/openai/whisper#license) and the same CPU runtime. Supply the chosen archive per service. When several are present the installer prefers tiny.en, then tiny, then base.

Set `WORKSPACE_SPEECH_MODEL_DIRECTORY` to that directory and `WORKSPACE_SPEECH_SECRET` to a secret of 32 or more bytes from the deployment's credentials. Start with `pnpm start`. The default address is `127.0.0.1:3050`; `PORT`, `HOST` and `WORKSPACE_FFMPEG` select the listener and decoder. In Admin, use the private OpenAI-compatible connection at `http://127.0.0.1:3050/v1` with the same key. Test the connection and select the advertised `sherpa-whisper-tiny.en` or `sherpa-whisper-tiny` for a Tiny service, or `sherpa-whisper-base` for a Base service. Choose its allowed transcription use. A worker on another machine requires a protected service address it can reach.

The service accepts one WAV, Ogg, WebM or MP4 recording at a time, up to 25 MiB and 30 minutes of decoded audio. Queued callers can retry a busy response. Longer recordings must be split at the source. It returns text in the spoken language and timestamps in seconds. The multilingual variant detects a language per recognition window. A pause of two seconds below −60 dBFS starts another window. A recording with multiple detected languages has the tag `mul`, and each passage carries its own language. An explicit language hint applies to the whole request. Without optional speaker models, each passage has an unknown speaker. The [optional models below](#anonymous-speaker-labels) can distinguish voices on a shared microphone. This model returns text after capture ends; streaming, separating simultaneous words, rapid language changes without a pause and evaluation on representative meeting recordings remain open in [R6](https://github.com/dream-num/open-workspace/issues/46).

`pnpm test` checks discovery, key validation, limits and the transcription endpoint. With the model and its `test_wavs` directory configured, it also recognizes upstream speech as WAV, as an Opus recording whose second passage begins after 32 seconds, and as a conventional AAC MP4 with its sample table at the end.

## Optional local voice for Meet (MA3, AGH-120, AGH-300)

The speech service can also run a single Mandarin and English voice with the same native runtime. It is disabled by default. Download `model.onnx`, `lexicon.txt`, `tokens.txt`, `number.fst` and `LICENSE` from the [pinned MeloTTS conversion](https://huggingface.co/csukuangfj/vits-melo-tts-zh_en/tree/a0d5c6a264c0ef92d70d8661d8cc502d79627cd6) to a private directory. The full precision model is 170,429,550 bytes with SHA-256 `bf30582eb1b012250a35b1a4a80e7dfbcf8485e7bb9de0d95efbbeef0e4ad86d`. Verify the download before enabling it. The optional service never downloads these files.

Set `WORKSPACE_SPEECH_TTS_DIRECTORY` to that directory alongside the recognizer path. Run `node main.ts --check-model` and `node --test speech.test.ts` with that environment. Restart the service, retest the private connection in Admin and choose `sherpa-melo-tts` for Meet agent speech. Leave the voice name empty. Keep the current transcription and chat models or select the private recognizer and [local chat service](../llm/README.md) separately.

The authenticated `POST /v1/audio/speech` accepts JSON with the model id, `input` (up to 4096 characters, the workspace reading limit), `response_format` set to `pcm`, and an optional English or Chinese language tag. The default voice accepts the compatibility alias `alloy`. It streams 44.1 kHz mono signed 16-bit little-endian audio by sentence. A private worker keeps the model in memory and discards native output that could contain words from the request. Synthesis occupies a separate slot from recognition. An interrupted native call is terminated and the next request reloads its voice. Concurrent voice requests receive HTTP 429.

Evaluate the voice with representative names and numbers. English words missing from the [model lexicon](https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/vits.html) can be dropped. English numbers are read digit by digit. Audio quality and time to the first audible answer depend on the host and answer length. The first turn includes the mandatory introduction.

## Install beside the workspace

Build the private service package with `node apps/server/build-service.mjs speech` and `npm pack ./services/speech/dist`. On a connected staging machine, fetch the exact npm archives and model for the target CPU. For a macOS ARM64 target:

```sh
mkdir -p speech-assets
npm pack --ignore-scripts --pack-destination ./speech-assets sherpa-onnx-node@2.0.3 sherpa-onnx-darwin-arm64@2.0.3
curl --fail --location --output ./speech-assets/sherpa-onnx-whisper-tiny.en.tar.bz2 https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-tiny.en.tar.bz2
```

For Linux use `sherpa-onnx-linux-x64` or `sherpa-onnx-linux-arm64`; macOS Intel uses `sherpa-onnx-darwin-x64` and Windows uses `sherpa-onnx-win-x64` or `sherpa-onnx-win-arm64`. For a multilingual service download the multilingual archive above in place of the English archive. Copy the workspace package and these three archives to the private host. Its installer checks both npm integrity digests and the model's recorded SHA-256, loads the recognizer and checks FFmpeg before enrollment. Only the two quantized model files and token list are installed. The target does not need npm or an internet connection. Follow [the server installation instructions](../../apps/server/README.md) to start the service and select the connection.

## Anonymous speaker labels

For a shared microphone, place both files in the offline assets directory before running the same installation command:

- [pyannote segmentation 3.0](https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2), 6,958,444 bytes, [MIT model license](https://huggingface.co/pyannote/segmentation-3.0).
- [3D-Speaker ERes2Net](https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx), 39,593,762 bytes, [Apache-2.0 model license](https://modelscope.cn/models/iic/speech_eres2net_base_sv_zh-cn_3dspeaker_16k).

The installer verifies both digests. The same sherpa-onnx CPU runtime clusters one microphone at a time, without a supplied speaker count. The public [sherpa-onnx diarization guide](https://k2-fsa.github.io/sherpa/onnx/speaker-diarization/models.html) describes the two models. Recognition windows split at the change between two distinct, non-overlapping turns. Recognition assigns a passage to an estimated voice when one turn covers more than half its duration and no other voice overlaps it. Ambiguous detected turns carry the passage mark `uncertainSpeaker`. Two distinct speakers whose detected turns overlap within the passage also produce `overlap`. Without a detected turn the speaker stays unknown. This adapter produces neither inaudibility estimates nor Whisper verbose probability fields. The service discards the computed voice embeddings after the request. Meet numbers estimates within each microphone. Only a person's explicit correction links words to a workspace member.

Set `WORKSPACE_SPEECH_MULTILINGUAL_DIRECTORY` to the installed multilingual model directory and `WORKSPACE_SPEECH_DIARIZATION_SAMPLE` to the upstream [four-speaker Mandarin WAV](https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/0-four-speakers-zh.wav) (SHA-256 `bedf036caed208386c67b4ef4b11f83d74dd0d420b102163a1c33cd09cde7010`) to run the service qualification. The fixture covers one shared microphone and cannot establish recognition accuracy on other meetings.

The existing FFmpeg input path also accepts native FLAC windows from the private recorder under the same request size and duration limits as recorded Ogg audio.
