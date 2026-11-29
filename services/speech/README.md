# Private speech recognition

The optional service transcribes a recording entirely on the machine where the operator installed its CPU model. Admin can list the model through an OpenAI-compatible connection and select it for voice input or meeting transcription. All requests require the connection's bearer key. Recordings and transcripts are discarded after the request. To read conventional MP4 files, FFmpeg uses its private temporary seek cache over the bounded input pipe. It unlinks the cache on opening where the OS allows it, otherwise on close.

The main workspace install carries no recognition runtime or weights. The separate service uses Node 24, the platform-specific sherpa-onnx 2.0.3 native addon and an operator-installed FFmpeg. Install the optional service's dependencies in this directory:

```sh
pnpm install --ignore-workspace --frozen-lockfile
```

For English, obtain the [English Whisper tiny model and upstream reference recordings](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-tiny.en.tar.bz2). The qualified archive is 118,071,777 bytes, SHA-256 `2bd6cf965c8bb3e068ef9fa2191387ee63a9dfa2a4e37582a8109641c20005dd`, measured from that download. After checking the digest, extract the two `tiny.en-*.int8.onnx` files and `tiny.en-tokens.txt` into a model directory. The reference recordings are needed only for the model tests.

For multilingual transcription, obtain the [multilingual Whisper tiny archive](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-tiny.tar.bz2). The qualified archive is 116,204,861 bytes with SHA-256 `c46116994e539aa165266d96b325252728429c12535eb9d8b6a2b10f129e66b1`. Extract the two `tiny-*.int8.onnx` files and `tiny-tokens.txt` together. Both variants use the [MIT-licensed Whisper weights](https://github.com/openai/whisper#license). Supply one variant per service. When both archives are present the installer selects the English model.

Set `WORKSPACE_SPEECH_MODEL_DIRECTORY` to that directory and `WORKSPACE_SPEECH_SECRET` to a secret of 32 or more bytes from the deployment's credentials. Start with `pnpm start`. The default address is `127.0.0.1:3050`; `PORT`, `HOST` and `WORKSPACE_FFMPEG` select the listener and decoder. In Admin, use the private OpenAI-compatible connection at `http://127.0.0.1:3050/v1` with the same key. Test the connection and select the advertised `sherpa-whisper-tiny.en` or `sherpa-whisper-tiny` for an allowed transcription use. A worker on another machine requires a protected service address it can reach.

The service accepts one WAV, Ogg, WebM or MP4 recording at a time, up to 25 MiB and 30 minutes of decoded audio. Queued callers can retry a busy response. Longer recordings must be split at the source. It returns text in the spoken language and timestamps in seconds. The multilingual variant detects a language per recognition window. A pause of two seconds below −60 dBFS starts another window. A recording with multiple detected languages has the tag `mul`, and each passage carries its own language. An explicit language hint applies to the whole request. It labels the speaker unknown. A meeting can separately identify an individual microphone. This model returns text after capture ends; streaming, overlapping voices, rapid language changes without a pause and evaluation on representative meeting recordings remain open in [R6](https://github.com/dream-num/open-workspace/issues/46).

`pnpm test` checks discovery, key validation, limits and the transcription endpoint. With the model and its `test_wavs` directory configured, it also recognizes upstream speech as WAV, as an Opus recording whose second passage begins after 32 seconds, and as a conventional AAC MP4 with its sample table at the end.

## Install beside the workspace

Build the private service package with `node apps/server/build-service.mjs speech` and `npm pack ./services/speech/dist`. On a connected staging machine, fetch the exact npm archives and model for the target CPU. For a macOS ARM64 target:

```sh
mkdir -p speech-assets
npm pack --ignore-scripts --pack-destination ./speech-assets sherpa-onnx-node@2.0.3 sherpa-onnx-darwin-arm64@2.0.3
curl --fail --location --output ./speech-assets/sherpa-onnx-whisper-tiny.en.tar.bz2 https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-tiny.en.tar.bz2
```

For Linux use `sherpa-onnx-linux-x64` or `sherpa-onnx-linux-arm64`; macOS Intel uses `sherpa-onnx-darwin-x64` and Windows uses `sherpa-onnx-win-x64` or `sherpa-onnx-win-arm64`. For a multilingual service download the multilingual archive above in place of the English archive. Copy the workspace package and these three archives to the private host. Its installer checks both npm integrity digests and the model's recorded SHA-256, loads the recognizer and checks FFmpeg before enrollment. Only the two quantized model files and token list are installed. The target does not need npm or an internet connection. Follow [the server installation instructions](../../apps/server/README.md) to start the service and select the connection.
