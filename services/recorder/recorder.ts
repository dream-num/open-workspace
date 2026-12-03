import type { Writable } from "node:stream";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { createInterface } from "node:readline";
import { fenceWriter, type CaptureWriter } from "./writers.ts";
import { prepareSpeechWindows } from "./speech-windows.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { recorderObjects } from "./objects.ts";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { MediaRtpCodec, MediaRtpParameters, MediaSrtpParameters } from "@open-workspace/core/media-service";
import {
  RECORDER_RPC, recorderRpcMethods,
  type RecorderFinal, type RecorderManifest, type RecorderObject, type RecorderRpc, type RecorderRpcErrorCode, type RecorderRpcMethod, type RecorderSegment, type RecorderSpeechInput, type RecorderSpeechWindows, type RecorderSession, type RecorderTrack,
} from "@open-workspace/core/recorder-service";

/*
 * The recorder (R5; docs/requirements-rtc-meet.md, RTC-038 to RTC-040, section 7.1): one FFmpeg process per track,
 * receiving the RTP a media service's exit sends and writing it in segments without transcoding, then, when asked to
 * finalize, each segment probed, the playable ones joined into one file per track and that file probed again.
 *
 * - A track listens on a pair of ports from the configured range: RTP on the even one, RTCP on the next, as the
 *   SDP it is given says. The workspace resumes the exit only after FFmpeg opens its receiver.
 * - An FFmpeg that stops while its track records is a segment cut short: it is started again on the same ports, its
 *   segments numbered on, and the cut is counted. Segments are kept whatever happens; finalizing decides.
 * - Times are milliseconds from the session's start by this process's clock, as the protocol says.
 */

export class RecorderRefusal extends Error {
  readonly code: RecorderRpcErrorCode;
  constructor(code: RecorderRpcErrorCode, message: string) { super(message); this.code = code; }
}
const invalid = (message: string) => new RecorderRefusal("invalid_request", message);
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const idOf = (value: unknown, name: string) => { if (typeof value !== "string" || !ID.test(value)) throw invalid(`${name} is an id of letters, digits, _ and -.`); return value; };

/** What FFmpeg writes for each codec, without transcoding (section 7.1). */
const containers: Record<string, { encoding: (codec: MediaRtpCodec) => string; format: string; extension: string; mediaType: string }> = {
  "audio/opus": { encoding: (codec) => `opus/${codec.clockRate ?? 48000}/${codec.channels ?? 2}`, format: "ogg", extension: "ogg", mediaType: "audio/ogg" },
  "video/vp8": { encoding: (codec) => `VP8/${codec.clockRate ?? 90000}`, format: "webm", extension: "webm", mediaType: "video/webm" },
  "video/h264": { encoding: (codec) => `H264/${codec.clockRate ?? 90000}`, format: "matroska", extension: "mkv", mediaType: "video/x-matroska" },
};

export interface RecorderOptions {
  /** Where sessions write; each session is a folder of its own. */
  directory: string;
  /** The address tracks are received at, as the media service is told to send to it. */
  receiveIp: string;
  /** The ports tracks are received on: `[first, last]`, two a track. */
  ports: [number, number];
  segmentSeconds: number;
  ffmpeg: string;
  ffprobe: string;
  capacity: { sessions: number; tracks: number };
  log?(line: string): void;
  now?(): number;
  prepareSpeechWindows?: typeof prepareSpeechWindows;
}

interface Run { startNumber: number; startedMs: number; writer?: CaptureWriter; ended?: "stopped" | "cut" }
interface Track {
  trackId: string; kind: "audio" | "video"; state: RecorderTrack["state"]; port: number; reason?: string;
  codec?: MediaRtpCodec; container?: (typeof containers)[string]; sdp?: string; process?: ChildProcess; bound?: boolean; starting?: Promise<void>; stopping?: Promise<void>;
  prepareSpeech?: boolean; firstPacketMs?: number; endMs?: number; runs: Run[]; interrupted: number;
}
interface Session {
  recordingId: string; workspace: string; mode: string; openedAt: number; state: RecorderSession["state"]; stoppedMs?: number;
  tracks: Map<string, Track>; folder: string; opening?: Promise<void>; writing?: Promise<void>; final?: Promise<RecorderManifest>; failed?: string; manifest?: RecorderManifest; discarding?: Promise<void>;
}

const writerList = (folder: string, track: string, token: string) => join(folder, `${track}.${token}.csv`);
const segmentPattern = (folder: string, track: string, extension: string) => join(folder, `${track}.%06d.${extension}`);

export function createRecorder(options: RecorderOptions) {
  const now = options.now ?? Date.now;
  const directory = resolve(options.directory);
  const objectOf = recorderObjects(options.ffprobe);
  const shutdown = new AbortController();
  const prepare = options.prepareSpeechWindows ?? prepareSpeechWindows;
  const bootId = randomUUID();
  const sessions = new Map<string, Session>();
  const preparations = new Set<Promise<void>>();
  const operations = new Map<string, { method: string; answer: unknown }>();
  const elapsed = (session: Session) => now() - session.openedAt;
  const log = options.log ?? (() => undefined);

  // Only capture metadata is checkpointed. Exit addresses, SRTP keys and the private SDP never enter this record.
  const checkpointName = "capture.json";
  function snapshot(session: Session, manifest = session.manifest) {
    return {
      version: 1, ...(manifest && { manifest }), workspace: session.workspace, mode: session.mode, openedAt: session.openedAt, elapsedMs: elapsed(session), stoppedMs: session.stoppedMs,
      tracks: [...session.tracks.values()].filter(track => track.codec && track.runs.length).map(track => ({
        id: track.trackId, kind: track.kind, codec: { mimeType: String(track.codec!.mimeType), clockRate: Number(track.codec!.clockRate), channels: track.codec!.channels },
        prepareSpeech: track.prepareSpeech, firstPacketMs: track.firstPacketMs, endMs: track.endMs, runs: track.runs, interrupted: track.interrupted,
      })),
    };
  }
  function checkpoint(session: Session, manifest?: RecorderManifest) {
    const content = JSON.stringify(snapshot(session, manifest));
    const path = join(session.folder, checkpointName);
    session.writing = (session.writing ?? Promise.resolve()).catch(() => {}).then(async () => {
      await writeFile(path + ".tmp", content, { mode: 0o600 });
      await rename(path + ".tmp", path);
    });
    return session.writing;
  }
  async function restore() {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && /^\.speech-[A-Za-z0-9]{6}$/.test(entry.name)) {
        await rm(join(directory, entry.name), { recursive: true, force: true });
        continue;
      }
      if (!entry.isDirectory() || !ID.test(entry.name)) continue;
      const folder = join(directory, entry.name);
      try {
        const saved: ReturnType<typeof snapshot> = JSON.parse(await readFile(join(folder, checkpointName), "utf8"));
        if (saved.version !== 1 || !Number.isFinite(saved.openedAt) || !Number.isFinite(saved.elapsedMs) || !Array.isArray(saved.tracks)) continue;
        const tracks = new Map<string, Track>();
        let duration = saved.elapsedMs;
        for (const track of saved.tracks) {
          const container = containers[track.codec.mimeType.toLowerCase()];
          if (!container || !ID.test(track.id) || !track.runs.length || !track.runs.every(run => Number.isSafeInteger(run.startNumber) && Number.isFinite(run.startedMs))) throw invalid("Invalid capture metadata.");
          for (const run of track.runs) {
            if (!run.ended && run.writer) {
              if (!/^[a-f0-9-]{36}$/.test(run.writer.token)) throw invalid("Invalid capture writer token.");
              const original = run.writer.directory ?? folder;
              try { await fenceWriter(run.writer, writerList(original, track.id, run.writer.token), segmentPattern(original, track.id, container.extension)); }
              catch { throw new RecorderRefusal("unavailable", "The previous capture writer could not be safely stopped."); }
            }
          }
          const cut = track.runs.some(run => !run.ended);
          const runs = track.runs.map(run => ({ ...run, ended: run.ended ?? "cut" as const }));
          tracks.set(track.id, { ...track, trackId: track.id, state: "stopped", port: 0, container, runs, interrupted: track.interrupted + Number(cut) });
          await rm(join(folder, track.id + ".sdp"), { force: true });
        }
        if (saved.stoppedMs === undefined) {
          for (const file of await readdir(folder, { withFileTypes: true })) {
            const part = /^([A-Za-z0-9_-]+)\.\d{6,}\./.exec(file.name);
            if (file.isFile() && part && tracks.has(part[1])) duration = Math.max(duration, (await stat(join(folder, file.name))).mtimeMs - saved.openedAt);
          }
        }
        const stoppedMs = saved.stoppedMs ?? Math.max(0, Math.round(duration));
        const manifest = saved.manifest?.recordingId === entry.name && Array.isArray(saved.manifest.tracks) ? saved.manifest : undefined;
        sessions.set(entry.name, { recordingId: entry.name, workspace: saved.workspace, mode: saved.mode, openedAt: saved.openedAt, folder, tracks, stoppedMs,
          state: manifest ? "finalized" : "stopped", manifest });
      } catch (error) {
        if (error instanceof RecorderRefusal && error.code === "unavailable") throw error;
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") log("A recording checkpoint could not be recovered: " + entry.name);
      }
    }
  }
  let loading: Promise<void> | undefined;
  const load = () => loading ??= restore().catch(error => { loading = undefined; throw error; });

  const portsInUse = () => new Set([...sessions.values()].flatMap((session) => [...session.tracks.values()].filter((track) => track.state !== "stopped" && track.state !== "failed").map((track) => track.port)));
  function port() {
    const used = portsInUse();
    for (let candidate = options.ports[0] + (options.ports[0] % 2); candidate + 1 <= options.ports[1]; candidate += 2) if (!used.has(candidate)) return candidate;
    throw new RecorderRefusal("capacity", "Every receiving port is taken.");
  }
  const sessionOf = (value: unknown) => {
    const session = sessions.get(idOf(value, "recordingId"));
    if (!session || session.discarding) throw new RecorderRefusal("not_found", "There is no such session.");
    return session;
  };
  const trackOf = (session: Session, value: unknown) => {
    const track = session.tracks.get(idOf(value, "trackId"));
    if (!track) throw new RecorderRefusal("not_found", "There is no such track.");
    return track;
  };
  const view = (session: Session): RecorderSession => ({
    recordingId: session.recordingId, state: session.state, elapsedMs: session.stoppedMs ?? elapsed(session),
    tracks: [...session.tracks.values()].map((track) => ({ trackId: track.trackId, kind: track.kind, state: track.state, segments: track.runs.length ? track.runs.length : 0,
      interrupted: track.interrupted, ...(track.firstPacketMs !== undefined ? { firstPacketMs: track.firstPacketMs } : {}), ...(track.reason ? { reason: track.reason } : {}) })),
  });
  /** The SDP FFmpeg reads the track's RTP by: the codec the exit sends, on the track's ports, with SRTP where given (RTC-038). */
  function sdpOf(track: Track, parameters: MediaRtpParameters, srtp?: MediaSrtpParameters) {
    const codec = parameters.codecs?.[0];
    const container = codec && containers[String(codec.mimeType).toLowerCase()];
    if (!codec || !container || typeof codec.payloadType !== "number") throw new RecorderRefusal("unsupported", "This recorder writes Opus, VP8 and H.264, sent with a payload type.");
    const fmtp = Object.entries(codec.parameters ?? {}).map(([key, value]) => `${key}=${String(value)}`).join(";");
    track.codec = codec;
    track.container = container;
    return [
      "v=0", `o=- 0 0 IN IP4 ${options.receiveIp}`, "s=open-workspace recording", `c=IN IP4 ${options.receiveIp}`, "t=0 0",
      `m=${track.kind} ${track.port} ${srtp ? "RTP/SAVP" : "RTP/AVP"} ${codec.payloadType}`, `a=rtcp:${track.port + 1}`,
      `a=rtpmap:${codec.payloadType} ${container.encoding(codec)}`, ...(fmtp ? [`a=fmtp:${codec.payloadType} ${fmtp}`] : []),
      ...(srtp ? [`a=crypto:1 ${srtp.cryptoSuite} inline:${srtp.keyBase64}`] : []), "a=recvonly", "",
    ].join("\r\n");
  }
  async function capture(session: Session, track: Track, restarting = false) {
    let startNumber = 0;
    if (track.runs.length) {
      startNumber = track.runs.at(-1)!.startNumber + 1;
      for (const name of await readdir(session.folder)) {
        const number = name.startsWith(track.trackId + ".") && /\.(\d{6,})\./.exec(name);
        if (number) startNumber = Math.max(startNumber, Number(number[1]) + 1);
      }
    }
    const run: Run = { startNumber, startedMs: elapsed(session) };
    track.runs.push(run);
    if (track.stopping || session.state !== "open") throw new RecorderRefusal("conflict", "This track stopped.");
    const token = randomUUID();
    const pattern = segmentPattern(session.folder, track.trackId, track.container!.extension);
    const child = spawn(options.ffmpeg, ["-stdin", "-hide_banner", "-nostats", "-loglevel", "verbose", "-stats_period", "0.25", "-progress", "pipe:1", "-protocol_whitelist", "pipe,udp,rtp,srtp,crypto",
      // SDP already specifies Opus's sample rate and channels. Probe briefly so a short microphone take survives a prompt stop.
      ...(track.kind === "audio" ? ["-analyzeduration", "100000", "-probesize", "32768"] : []),
      "-f", "sdp", "-i", "pipe:3", "-map", "0", "-c", "copy", "-f", "segment", "-segment_time", String(options.segmentSeconds),
      "-segment_format", track.container!.format, "-segment_start_number", String(startNumber), "-segment_list", writerList(session.folder, track.trackId, token),
      "-segment_list_type", "csv", "-reset_timestamps", "1", pattern], { stdio: ["pipe", "pipe", "pipe", "pipe"] });
    // The muxer reports output time after copying packets, including while a long segment is still buffered.
    createInterface({ input: child.stdout }).on("line", line => {
      if (track.firstPacketMs !== undefined || track.stopping || session.state !== "open") return;
      const us = /^out_time_us=(\d+)$/.exec(line)?.[1];
      if (!us || Number(us) === 0) return;
      track.firstPacketMs = Math.max(run.startedMs, Math.round(elapsed(session) - Number(us) / 1000));
      track.state = "receiving";
      void checkpoint(session).catch(() => log("A first-packet checkpoint could not be written."));
    });
    const input = child.stdio[3] as Writable;
    input.on("error", () => {}); // The encoder may exit while its SDP is still waiting for the checkpoint.
    track.process = child;
    track.bound = false;
    child.stdin.on("error", (error: NodeJS.ErrnoException) => { if (error.code !== "EPIPE") log(error.message); });
    await new Promise<void>((resolve, reject) => {
      let bound = false, tail = "";
      const fail = (message: string) => reject(new RecorderRefusal("unavailable", message));
      const timeout = setTimeout(() => { fail("FFmpeg did not open this track's receiver in time."); child.kill("SIGKILL"); }, 8000);
      // SDP's RTP demuxer reports the jitter buffer after it has opened the RTP and RTCP sockets, before any packet.
      // Do not forward verbose FFmpeg output: it may include the SRTP key from the private SDP.
      child.stderr.on("data", (chunk: Buffer) => {
        if (bound) return;
        const text = tail + chunk.toString();
        if (/(?:^|\n)\[sdp @ [^\]]+\] setting jitter buffer size to \d+\r?\n/.test(text)) {
          bound = true;
          track.bound = true;
          clearTimeout(timeout);
          resolve();
        }
        tail = text.slice(-160);
      });
      child.once("error", () => fail("FFmpeg could not start for this track."));
      if (child.pid) {
        run.writer = { pid: child.pid, owner: process.pid, token, directory: session.folder };
        // A crash before this write closes the empty input pipe. That child cannot bind or record untracked media.
        void checkpoint(session).then(() => {
          if (track.stopping || session.state !== "open") child.kill("SIGKILL");
          else input.end(track.sdp);
        }, () => { child.kill("SIGKILL"); fail("The capture writer could not be checkpointed."); });
      }
      child.once("close", code => {
        clearTimeout(timeout);
        if (track.process !== child) return;
        track.process = undefined;
        track.bound = false;
        if (!bound) fail("FFmpeg stopped before it opened this track's receiver.");
        if (track.stopping || session.state !== "open") {
          run.ended = code === 0 ? "stopped" : "cut";
          if (run.ended === "cut") track.interrupted++;
          return;
        }
        run.ended = "cut";
        track.interrupted++;
        if ((!bound && !restarting) || track.interrupted > 20) {
          track.state = "failed";
          track.reason = bound || restarting ? "FFmpeg kept stopping." : "FFmpeg could not open this track's receiver.";
          return;
        }
        // Preserve prior segments and restart on the same ports for an exit already sending to this track.
        setTimeout(() => {
          if (session.state === "open" && !track.stopping && track.state !== "failed") {
            void capture(session, track, true).catch(error => log(error.message));
          }
        }, 500).unref();
      });
    });
  }
  async function startTrack(session: Session, track: Track, parameters: MediaRtpParameters, srtp?: MediaSrtpParameters) {
    track.sdp = sdpOf(track, parameters, srtp);
    if (track.stopping) throw new RecorderRefusal("conflict", "This track stopped.");
    try { await capture(session, track); }
    catch (error) {
      if (!track.stopping) { track.state = "failed"; track.reason = "FFmpeg could not open this track's receiver."; }
      throw error;
    }
    if (track.stopping) throw new RecorderRefusal("conflict", "This track stopped.");
    track.state = track.firstPacketMs === undefined ? "ready" : "receiving";
  }
  function halt(session: Session, track: Track, at: number) {
    if (track.stopping) return track.stopping;
    if (track.state === "stopped") return Promise.resolve();
    track.endMs = at;
    const child = track.process;
    // A quiet SDP input can take FFmpeg's default ten-second read timeout to return and write the last container trailer.
    const exited = new Promise<void>((resolve) => {
      if (!child || child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
      const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
      child.once("close", () => { clearTimeout(timer); resolve(); });
      child.stdin?.write("q\n");
    });
    track.stopping = Promise.all([exited, track.starting?.catch(() => undefined)]).then(() => {
      if (track.state !== "failed") track.state = "stopped";
      if (track.runs.length) return checkpoint(session);
    });
    return track.stopping;
  }

  async function joinSegments(folder: string, inputs: string[], output: string, format: string) {
    const list = join(folder, `${output}.list`);
    await writeFile(list, inputs.map((name) => `file '${join(folder, name).replaceAll("'", "'\\''")}'`).join("\n"));
    return new Promise<string | undefined>((resolve) => {
      const child = spawn(options.ffmpeg, ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-f", format, join(folder, output)],
        { stdio: ["ignore", "ignore", "pipe"] });
      const errors: Buffer[] = [];
      child.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
      child.once("error", (error) => resolve(error.message));
      child.once("exit", (code) => resolve(code === 0 ? undefined : Buffer.concat(errors).toString().trim().slice(0, 300) || `FFmpeg ended with ${code}.`));
    });
  }
  /** Probes every segment, joins the playable ones of each track and probes the result (RTC-040). */
  async function finish(session: Session): Promise<RecorderManifest> {
    const names = await readdir(session.folder);
    const tracks = [];
    for (const track of session.tracks.values()) {
      if (!track.container) continue;
      const files = names.filter((name) => name.startsWith(track.trackId + ".") && name.endsWith("." + track.container!.extension) && /\.\d{6,}\./.test(name)).sort();
      const segments: RecorderSegment[] = [];
      const cursor = new Map<number, number>();
      for (const [position, name] of files.entries()) {
        const number = Number(/\.(\d{6,})\./.exec(name)![1]);
        const run = [...track.runs].reverse().find((candidate) => candidate.startNumber <= number) ?? track.runs[0];
        const object = await objectOf(session.folder, name, track.container.mediaType);
        const startMs = cursor.get(run.startNumber) ?? Math.max(run.startedMs, track.firstPacketMs ?? run.startedMs);
        const endMs = startMs + object.durationMs;
        cursor.set(run.startNumber, endMs);
        const nextRun = track.runs[track.runs.indexOf(run) + 1];
        const nextFile = files[position + 1];
        const last = !nextFile || (!!nextRun && Number(/\.(\d{6,})\./.exec(nextFile)![1]) >= nextRun.startNumber);
        // FFmpeg opens the next segment at a boundary; when capture was stopped on purpose that last one may hold no
        // media at all. It is no loss, and is not listed.
        if (!object.playable && object.durationMs === 0 && last && run.ended === "stopped") continue;
        const state: RecorderSegment["state"] = !object.playable || object.size === 0 ? "invalid" : last && run.ended === "cut" ? "interrupted" : "valid";
        segments.push({ index: segments.length, startMs, endMs, state, ...(state !== "invalid" ? { object } : { reason: "FFmpeg's probe found nothing that plays in it." }),
          ...(state === "interrupted" ? { reason: "Its input stopped, and capture went on in a new segment." } : {}) });
      }
      const playable = segments.filter((segment) => segment.object).map((segment) => segment.object!.name);
      const outputName = `${track.trackId}.${track.container.extension}`;
      let output: RecorderObject | undefined, muxError: string | undefined;
      if (playable.length) {
        muxError = await joinSegments(session.folder, playable, outputName, track.container.format);
        if (!muxError) {
          output = await objectOf(session.folder, outputName, track.container.mediaType);
          if (!output.playable) { muxError = "The joined file does not play."; output = undefined; }
        }
      }
      const continuous = segments.length > 0 && segments.every((part, index) => part.state === "valid" && (index === 0 || part.startMs === segments[index - 1].endMs));
      const speechWindows = !shutdown.signal.aborted && track.prepareSpeech && track.interrupted === 0 && track.runs.length === 1 && continuous && output
        ? await prepare(options.ffmpeg, session.folder, output, objectOf, shutdown.signal).catch(() => undefined) : undefined;
      tracks.push({ trackId: track.trackId, kind: track.kind, ...(speechWindows?.entries.length && { speechWindows }), ...(track.codec ? { codec: { mimeType: String(track.codec.mimeType), clockRate: Number(track.codec.clockRate),
        ...(typeof track.codec.channels === "number" ? { channels: track.codec.channels } : {}) } } : {}),
        ...(track.firstPacketMs !== undefined ? { firstPacketMs: track.firstPacketMs } : {}), segments, ...(output ? { output } : {}), ...(muxError ? { muxError } : {}) });
    }
    return { recordingId: session.recordingId, stoppedMs: session.stoppedMs ?? elapsed(session), tracks };
  }

  function stopAll(session: Session) {
    if (session.stoppedMs === undefined) {
      session.stoppedMs = elapsed(session);
      session.state = "stopped";
    }
    const stoppedMs = session.stoppedMs;
    return Promise.all([...session.tracks.values()].map(track => halt(session, track, stoppedMs)));
  }
  const once = async <T>(operationId: unknown, method: string, work: () => Promise<T>): Promise<T> => {
    const id = idOf(operationId, "operationId").slice(0, 64);
    const known = operations.get(id);
    if (known) { if (known.method !== method) throw new RecorderRefusal("conflict", "This operation id belongs to another request."); return known.answer as T; }
    const answer = await work();
    operations.set(id, { method, answer });
    if (operations.size > 8192) operations.delete(operations.keys().next().value!);
    return answer;
  };

  const handlers: { [Method in RecorderRpcMethod]: (request: Record<string, unknown>) => Promise<RecorderRpc[Method]["response"]> } = {
    async "node.describe"() {
      return { protocol: RECORDER_RPC.version, nodeId: "recorder", bootId, engine: { name: "ffmpeg", version: await version() }, segmentSeconds: options.segmentSeconds,
        formats: [{ kind: "audio", codec: "audio/opus", mediaType: "audio/ogg" }, { kind: "video", codec: "video/VP8", mediaType: "video/webm" }, { kind: "video", codec: "video/H264", mediaType: "video/x-matroska" }],
        sessions: sessions.size, tracks: [...sessions.values()].reduce((sum, session) => sum + session.tracks.size, 0), capacity: options.capacity };
    },
    async "session.open"(request) {
      const recordingId = idOf(request.recordingId, "recordingId");
      const known = sessions.get(recordingId);
      if (known?.discarding) throw new RecorderRefusal("conflict", "This recording is being discarded.");
      if (known) {
        if (known.workspace !== request.workspace || known.mode !== (request.mode ?? "audio")) throw new RecorderRefusal("conflict", "This recording belongs to another session.");
        await known.opening;
        return view(known);
      }
      if (sessions.size + preparations.size >= options.capacity.sessions) throw new RecorderRefusal("capacity", "This recorder records as many sessions as it may.");
      const folder = join(directory, recordingId);
      const session: Session = { recordingId, workspace: String(request.workspace ?? ""), mode: String(request.mode ?? "audio"), openedAt: now(), state: "open", tracks: new Map(), folder };
      sessions.set(recordingId, session);
      try {
        // An unknown legacy or corrupt directory can still contain private files. Never overwrite it with a new take.
        session.opening = mkdir(folder, { mode: 0o700 }).then(() => checkpoint(session));
        await session.opening;
      } catch (error) {
        sessions.delete(recordingId);
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new RecorderRefusal("conflict", "This recording already has an unrecovered directory.");
        throw error;
      }
      return view(session);
    },
    "track.add"(request) {
      return once(request.operationId, "track.add", async () => {
        const session = sessionOf(request.recordingId), trackId = idOf(request.trackId, "trackId");
        if (session.state !== "open") throw new RecorderRefusal("conflict", "This session stopped.");
        let track = session.tracks.get(trackId);
        if (!track) {
          if ([...sessions.values()].reduce((sum, other) => sum + other.tracks.size, 0) >= options.capacity.tracks) throw new RecorderRefusal("capacity", "This recorder receives as many tracks as it may.");
          track = { trackId, kind: request.kind === "video" ? "video" : "audio", state: "allocated", prepareSpeech: request.kind === "audio" && request.prepareSpeech === true, port: port(), runs: [], interrupted: 0 };
          session.tracks.set(trackId, track);
        }
        return { target: { ip: options.receiveIp, port: track.port, rtcpPort: track.port + 1 } };
      });
    },
    async "track.start"(request) {
      const session = sessionOf(request.recordingId), track = trackOf(session, request.trackId);
      if (session.state !== "open" || track.stopping) throw new RecorderRefusal("conflict", "This track stopped.");
      if (track.state === "failed") throw new RecorderRefusal("unavailable", track.reason ?? "This receiver failed.");
      if (track.state !== "allocated") {
        if (track.bound) return { ready: true };
        throw new RecorderRefusal("unavailable", "This receiver is restarting.");
      }
      const parameters = request.rtpParameters as MediaRtpParameters;
      if (!parameters || typeof parameters !== "object") throw invalid("rtpParameters is an object.");
      track.starting ??= startTrack(session, track, parameters, request.srtp as MediaSrtpParameters | undefined)
        .finally(() => { track.starting = undefined; });
      await track.starting;
      return { ready: true };
    },
    async "track.stop"(request) {
      const session = sessionOf(request.recordingId), track = trackOf(session, request.trackId);
      if (track.stopping || track.state === "failed") return { stopped: false };
      void halt(session, track, elapsed(session)).catch(() => log("A stopped track could not be checkpointed."));
      return { stopped: true };
    },
    async "session.get"(request) { return view(sessionOf(request.recordingId)); },
    async "session.stop"(request) { const session = sessionOf(request.recordingId); void stopAll(session).catch(() => log("A stopped session could not be checkpointed.")); return view(session); },
    async "session.finalize"(request): Promise<RecorderFinal> {
      const session = sessionOf(request.recordingId);
      const stopped = stopAll(session);
      if (session.manifest) return { state: "done", manifest: session.manifest };
      if (session.failed) return { state: "failed", reason: session.failed };
      if (!session.final) {
        session.state = "finalizing";
        session.final = stopped.then(() => finish(session)).then(async manifest => {
          // A workspace that received this manifest can finish copying its objects after the recorder restarts.
          await checkpoint(session, manifest);
          return manifest;
        });
        session.final.then((manifest) => { session.manifest = manifest; session.state = "finalized"; }, (error: Error) => { session.failed = error.message; });
      }
      // Answered now when it is quick; otherwise the workspace's queue asks again.
      const quick = await Promise.race([session.final.then(() => true, () => true), new Promise<false>((resolve) => setTimeout(() => resolve(false), 2000))]);
      if (quick && session.manifest) return { state: "done", manifest: session.manifest };
      if (quick && session.failed) return { state: "failed", reason: session.failed };
      return { state: "running" };
    },
    async "session.discard"(request) {
      const session = sessions.get(idOf(request.recordingId, "recordingId"));
      if (!session) return { discarded: false };
      session.discarding ??= stopAll(session).then(async () => {
        await session.final?.catch(() => undefined);
        await rm(session.folder, { recursive: true, force: true });
        sessions.delete(session.recordingId);
      }).finally(() => { session.discarding = undefined; });
      await session.discarding;
      return { discarded: true };
    },
  };
  let known: string | undefined;
  async function version() {
    known ??= await new Promise<string>((resolve) => {
      const child = spawn(options.ffmpeg, ["-version"], { stdio: ["ignore", "pipe", "ignore"] });
      const parts: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => parts.push(chunk));
      child.once("error", () => resolve("missing"));
      child.once("exit", () => resolve(/ffmpeg version (\S+)/.exec(Buffer.concat(parts).toString())?.[1] ?? "unknown"));
    });
    return known;
  }

  return {
    bootId,
    isMethod: (method: string): method is RecorderRpcMethod => (recorderRpcMethods as readonly string[]).includes(method),
    async handle<Method extends RecorderRpcMethod>(method: Method, request: unknown): Promise<RecorderRpc[Method]["response"]> {
      if (shutdown.signal.aborted) throw new RecorderRefusal("unavailable", "The recorder is shutting down.");
      if (!request || typeof request !== "object" || Array.isArray(request)) throw invalid("The request is an object.");
      await load();
      return handlers[method](request as Record<string, unknown>);
    },
    /** The request alone owns its temporary directory. It cannot be opened through the playback/object endpoint. */
    async prepareStored(input: RecorderSpeechInput, bytes: AsyncIterable<Uint8Array>, requestSignal: AbortSignal,
      send: (folder: string, windows: RecorderSpeechWindows, signal: AbortSignal) => Promise<void>) {
      await load();
      const signal = AbortSignal.any([requestSignal, shutdown.signal, AbortSignal.timeout(10 * 60_000)]);
      signal.throwIfAborted();
      if (sessions.size + preparations.size >= options.capacity.sessions) throw new RecorderRefusal("capacity", "The recorder has no free preparation slot.");
      const work = (async () => {
        const folder = await mkdtemp(join(directory, ".speech-"));
        try {
          const name = "microphone.ogg";
          await pipeline(bytes, createWriteStream(join(folder, name), { flags: "wx", mode: 0o600 }), { signal });
          const source = await objectOf(folder, name, "audio/ogg");
          if (source.size !== input.size || source.sha256 !== input.sha256) throw new RecorderRefusal("conflict", "The microphone bytes do not match the original recording.");
          if (!source.playable || Math.abs(source.durationMs - input.durationMs) > 120) throw new RecorderRefusal("unsupported", "The original microphone duration cannot be verified.");
          const windows = await prepare(options.ffmpeg, folder, { ...source, durationMs: input.durationMs }, objectOf, signal);
          if (!windows?.entries.length) throw new RecorderRefusal("unsupported", "The historical Opus microphone could not be decoded into complete speech windows.");
          signal.throwIfAborted();
          await send(folder, windows, signal);
        } finally { await rm(folder, { recursive: true, force: true }); }
      })();
      preparations.add(work);
      try { await work; } finally { preparations.delete(work); }
    },
    /** Where a finished object of a session is, when it is one the manifest names. */
    async objectPath(recordingId: string, name: string): Promise<string | undefined> {
      await load();
      const session = sessions.get(recordingId);
      if (!session?.manifest || session.discarding) return undefined;
      const named = session.manifest.tracks.some((track) => track.output?.name === name || track.segments.some((segment) => segment.object?.name === name) ||
        track.speechWindows?.entries.some(window => window.object.name === name));
      return named && /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/.test(name) && name !== checkpointName && !name.endsWith(".sdp") ? join(session.folder, name) : undefined;
    },
    async close() {
      shutdown.abort();
      await loading;
      await Promise.allSettled([...preparations]);
      for (const session of sessions.values()) {
        await stopAll(session);
        await session.final?.catch(() => undefined);
      }
    },
  };
}
export type Recorder = ReturnType<typeof createRecorder>;
