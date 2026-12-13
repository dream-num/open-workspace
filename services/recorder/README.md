# Recorder

The optional service that writes calls' recordings ([requirements](../../docs/requirements-rtc-meet.md), RTC-038 to RTC-040, RTC-061, section 7.1; [decision 0016](../../docs/decisions/0016-heavy-work-optional-and-queued.md)). It receives each track a media service's exit sends it over RTP, writes it with [FFmpeg](https://ffmpeg.org/) in segments without transcoding (Opus in Ogg, VP8 in WebM, H.264 in Matroska), and when asked joins each track's playable segments into one file and probes it. The workspace's main install carries none of it. A deployment may use any service that speaks the protocol below instead; which one is the workspace's setting `recording.recorderUrl`.

The workspace decides who may record, which tracks, and where they may be sent ([modules/recording](../../modules/recording/DESIGN.md)); it keeps the recording's manifest and copies the finished files into its own store. This service keeps nothing once the workspace discarded a session.

## Local broadcast rehearsal

The [Meet drill](../../tests/perf/meet-cluster.md#three-local-profiles) uses a separate [in-memory HLS window](live-window.ts) for synthetic browser output. It retains up to twelve complete fragments, one pending fragment and the initialization data. A discontinuity or closure discards the window. The injected [edge cache](live-edge.ts) shares one upstream fetch per part, advances with the window and discards all cached objects on closure. Each test program has its own cache. Only the loopback test harness exposes these bytes. The recorder service has no new endpoint or deployment requirement.

## Install from a tarball

From a checkout with the workspace's development dependencies installed, build the recorder package on its own:

```sh
node apps/server/build-service.mjs recorder
npm pack ./services/recorder/dist
```

Copy the resulting `open-workspace-recorder-service-<version>.tgz` to the recorder machine. With Node 24 and the FFmpeg and ffprobe executables described below installed, install and start it from the directory containing the downloaded tarball:

```sh
npm install --global ./open-workspace-recorder-service-*.tgz
open-workspace-recorder
```

Set `WORKSPACE_RECORDING_SECRET` to the secret configured in the workspace before starting the command. The tarball contains the recorder and its shared protocol. It can be installed offline and carries no FFmpeg binaries.

## What it needs

- Node.js 22 or later, and nothing from npm but the workspace's own `@open-workspace/core`, linked.
- `ffmpeg` and `ffprobe` on the path, or named by `WORKSPACE_FFMPEG` and `WORKSPACE_FFPROBE`, with libopus and libvpx, and an RTP input with SRTP. The image ships an **LGPL** build: configured without `--enable-gpl` and `--enable-nonfree` (RTC-054, [decision 0019](../../docs/decisions/0019-licenses.md)). The Dockerfile takes the build's address and SHA-256 as build arguments and checks that both tools report their version and build configuration, and refuses missing tools and GPL or nonfree builds; the build chosen is recorded in [licenses.md](../../docs/licenses.md).
- UDP ports the media service can reach: two a track, from `WORKSPACE_RECORDING_PORTS`.
- Disk for the segments of the sessions it records at once, until the workspace has copied and discarded them.

The recorder acknowledges each track when the SDP input has opened its RTP and RTCP sockets. A failed launch or bind is reported to the workspace before media starts.

## Run beside the workspace

```sh
cd services/recorder
pnpm install --frozen-lockfile
WORKSPACE_RECORDING_SECRET=… pnpm start
```

Start the workspace with the same secret and the recorder's private address, and the media service with the recorder's receiving address allowed (it is `127.0.0.1` by default on both sides, a recorder on the media service's host):

```sh
WORKSPACE_RECORDING_URL=http://127.0.0.1:3040 WORKSPACE_RECORDING_SECRET=… WORKSPACE_RECORDING_ALLOWED=true pnpm serve
```

| Variable | Meaning | Default |
| --- | --- | --- |
| `WORKSPACE_RECORDING_SECRET` | The secret shared with the workspace, at least 32 bytes. Never printed | Required |
| `HOST`, `PORT` | Where the control endpoint listens. Only the workspace reaches it | `127.0.0.1`, `3040` |
| `WORKSPACE_RECORDING_RECEIVE_IP` | The address tracks are received at, as the media service is told to send them there. It must be in the workspace's `recording.exitAddresses` and the media service's `WORKSPACE_RTC_EXIT_ADDRESSES`; off the media service's host, tracks come with SRTP | `127.0.0.1` |
| `WORKSPACE_RECORDING_PORTS` | The UDP ports tracks are received on, two a track | `52000-52999` |
| `WORKSPACE_RECORDING_DIRECTORY` | Where sessions write | The system's temporary folder |
| `WORKSPACE_RECORDING_SEGMENT_SECONDS` | How long a segment is | `600` |
| `WORKSPACE_RECORDING_SESSIONS`, `WORKSPACE_RECORDING_TRACKS` | The most sessions and tracks at once | `16`, `256` |
| `WORKSPACE_FFMPEG`, `WORKSPACE_FFPROBE` | The programs | `ffmpeg`, `ffprobe` |

In a container, from the repository root: `docker build -f services/recorder/Dockerfile --build-arg FFMPEG_URL=… --build-arg FFMPEG_SHA256=… -t open-workspace-recorder .`, then run it with the secret, the control port on the private network and the RTP ports reachable from the media service only. The [single-host Compose recorder profile](../../docs/guides/installation.md#meet-media-and-recording) uses this Dockerfile, a dedicated volume and the media service's loopback for RTP.

## Protocol

The contract is [`platform/core/src/recorder-service.ts`](../../platform/core/src/recorder-service.ts), version 1. Requests are signed as the media service's are, with the recorder's own signing text; a finished file is read with a signed `GET /objects/<recording>/<name>`, and the workspace believes its bytes only when their SHA-256 is the one the signed manifest named.

| Rule | How it holds |
| --- | --- |
| Only the workspace is answered | Every request signed with the secret, its timestamp within 60 seconds, its nonce once; the answer signed over the nonce |
| A track is received where the workspace allowed | The recorder answers the address and ports; the workspace checks them against `recording.exitAddresses` before it asks the media service for an exit, and the media service checks them again |
| Media starts when the recorder can take it | `track.start` answers when FFmpeg's SDP input opens its RTP and RTCP sockets; only then is the exit resumed |
| Nothing is transcoded | FFmpeg copies the codec it receives into its container |
| A cut is a cut | An FFmpeg that stops while its track records closes that segment, which finalizing reports `interrupted`; capture goes on in a new segment on the same ports |
| Finalizing is checked | Every segment is probed; the playable ones are joined; the joined file is probed again. A track whose joining failed says why, and its playable segments are still delivered |
| Things are made once | `session.open`, `track.add` and `session.finalize` answer the same work when asked again |

## Tests

```sh
node --experimental-strip-types --test recorder.test.ts check-ffmpeg.test.mjs
```

It sends three seconds of Opus over RTP, lets the sender go quiet, then stops the recording. Both one-second segments and the default ten-minute segment must preserve all three seconds in the signed file. Repeated start and stop requests share one capture, and its ports become available after FFmpeg finishes writing. The test requires FFmpeg with libopus. The workspace's API tests use [a recorder fixture](../../tests/support/recorder.ts).

The image check runs with `node check-ffmpeg.mjs` and the candidate archive's binaries on `PATH`. Its Linux test exercises a permitted configuration, a missing ffprobe, a failed tool query and independently disallowed flags on either executable.

## Interrupted capture and private network recording

Keep the recorder's private directory on persistent storage. It checkpoints source metadata when capture starts, when the first segment arrives, and when a track stops. Before sending the private SDP to FFmpeg over an inherited pipe, the recorder checkpoints its PID and unique segment list. A restarted recorder verifies an orphan’s original arguments, stops it and waits for it to leave the capture. It refuses takeover while the original owner is alive or the writer cannot be identified safely. An indexed capture then reopens stopped. Linux uses procfs, macOS uses the system process table and Windows uses the built-in process information provider. The workspace closes its exits and finalization probes its surviving segments. Playable pieces keep their original offsets and the last cut appears in the timeline. A legacy directory without capture metadata is preserved for its operator. A second recorder process must use its own directory.

To verify an encrypted exit, give the recorder its reachable private IPv4 address in `WORKSPACE_RECORDING_RECEIVE_IP`. Allow that exact address on the workspace (`WORKSPACE_RECORDING_EXIT_ADDRESSES`) and the media node (`WORKSPACE_RTC_EXIT_ADDRESSES`). The media node's listen address must route to it. The signed media and recorder control connections carry SRTP key material. Protect these management links with TLS or an encrypted private tunnel between machines. The media node returns its outbound parameters for the receiving track. An incompatible media node leaves the exit closed and the recording reports the reason. The native desktop scenario in [recording-drive.spec.ts](../../tests/recording-drive.spec.ts) starts participant microphones and a camera, plays a selected camera frame and checks the current Drive grant on an old range URL.

## Not here yet

- A composed layout of several tracks (RTC-037: shown only once it is delivered).
- Capacity measured on the target hardware (RTC-036, R9).


## Private one-machine installation

The workspace operator can install the matching recorder tarball with [the server command](../../apps/server/README.md). The server supervises the recorder on loopback and stores its recording files under the workspace data directory. The optional process receives its own signing secret and recording settings. A removed role stops at the next membership heartbeat. Finish active recordings before restarting the workspace.

## Long microphone transcription

When the workspace requests speech preparation, the optional recorder decodes a continuous oversized Opus microphone once at 48 kHz. It writes losslessly compressed FLAC windows covering up to ten minutes each, with thirty seconds of common audio. An encoded window exceeding 25 MB is shortened before submission. The temporary PCM holds at most one ten-minute window, about 82.4 MiB for mono or 164.8 MiB for stereo. The joined microphone and original parts remain playable. A failed preparation or managed service shutdown removes its unfinished windows and PCM before the process exits.

For older recordings the worker streams the verified source to `POST /speech/prepare` using the same private address, secret and placement policy. The HMAC covers the workspace, recording, revision, track, length, SHA-256 and duration in the base64url JSON header `x-workspace-recorder-input`. The recorder verifies its local copy and uses the capture window encoder. A successful reply starts with a four-byte big-endian manifest length and the UTF-8 JSON window manifest. Its HMAC binds this manifest to the request nonce. Raw FLAC objects follow in the signed order and lengths. Both ends bound the manifest to the existing 512 KiB limit. Each request uses a recorder session slot and a ten-minute deadline. Its temporary directory is private for the duration of the exchange. Disconnect, cancellation or shutdown cleans it up, and the next recorder startup removes scratch left by a crash.
