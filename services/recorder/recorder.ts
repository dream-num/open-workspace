import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MediaRtpCodec, MediaRtpParameters, MediaSrtpParameters } from "@open-workspace/core/media-service";
import {
  RECORDER_RPC, recorderRpcMethods,
  type RecorderFinal, type RecorderManifest, type RecorderObject, type RecorderRpc, type RecorderRpcErrorCode, type RecorderRpcMethod, type RecorderSegment, type RecorderSession, type RecorderTrack,
} from "@open-workspace/core/recorder-service";

/*
 * The recorder (R5; docs/requirements-rtc-meet.md, RTC-038 to RTC-040, section 7.1): one FFmpeg process per track,
 * receiving the RTP a media service's exit sends and writing it in segments without transcoding, then, when asked to
 * finalize, each segment probed, the playable ones joined into one file per track and that file probed again.
 *
 * - A track listens on a pair of ports from the configured range: RTP on the even one, RTCP on the next, as the
 *   SDP it is given says. It is ready once its FFmpeg runs, which is when the workspace resumes the exit.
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
}

interface Run { startNumber: number; startedMs: number; ended?: "stopped" | "cut" }
interface Track {
  trackId: string; kind: "audio" | "video"; state: RecorderTrack["state"]; port: number; reason?: string;
  codec?: MediaRtpCodec; container?: (typeof containers)[string]; sdp?: string; process?: ChildProcess; starting?: Promise<void>; stopping?: Promise<void>;
  firstPacketMs?: number; endMs?: number; runs: Run[]; interrupted: number;
}
interface Session {
  recordingId: string; workspace: string; mode: string; openedAt: number; state: RecorderSession["state"]; stoppedMs?: number;
  tracks: Map<string, Track>; folder: string; final?: Promise<RecorderManifest>; failed?: string; manifest?: RecorderManifest; discarding?: Promise<void>;
}

export function createRecorder(options: RecorderOptions) {
  const now = options.now ?? Date.now;
  const bootId = randomUUID();
  const sessions = new Map<string, Session>();
  const operations = new Map<string, { method: string; answer: unknown }>();
  const elapsed = (session: Session) => now() - session.openedAt;
  const log = options.log ?? (() => undefined);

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
  function capture(session: Session, track: Track) {
    const startNumber = track.runs.reduce((count, run) => Math.max(count, run.startNumber + 1000), 0);
    const run: Run = { startNumber, startedMs: elapsed(session) };
    track.runs.push(run);
    const pattern = join(session.folder, `${track.trackId}.%06d.${track.container!.extension}`);
    const child = spawn(options.ffmpeg, ["-stdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file,udp,rtp,srtp,crypto",
      "-i", join(session.folder, `${track.trackId}.sdp`), "-map", "0", "-c", "copy", "-f", "segment", "-segment_time", String(options.segmentSeconds),
      "-segment_format", track.container!.format, "-segment_start_number", String(startNumber), "-reset_timestamps", "1", pattern], { stdio: ["pipe", "ignore", "pipe"] });
    track.process = child;
    child.stdin.on("error", (error: NodeJS.ErrnoException) => { if (error.code !== "EPIPE") log(error.message); });
    child.stderr?.on("data", (chunk: Buffer) => log(`ffmpeg ${session.recordingId}/${track.trackId}: ${chunk.toString().trim()}`));
    child.once("exit", (code) => {
      if (track.process !== child) return;
      track.process = undefined;
      if (track.stopping || session.state !== "open") {
        run.ended = code === 0 ? "stopped" : "cut";
        if (run.ended === "cut") track.interrupted++;
        return;
      }
      // Its input stopped without being asked to: the segment is cut there, and capture goes on in a new one.
      run.ended = "cut";
      track.interrupted++;
      if (track.interrupted > 20) { track.state = "failed"; track.reason = "FFmpeg kept stopping."; return; }
      setTimeout(() => { if (session.state === "open" && !track.stopping && track.state !== "failed") capture(session, track); }, 500).unref();
    });
  }
  /** Notices a track's first packet by its first segment's first bytes. */
  async function watchFirst(session: Session, track: Track) {
    while (track.firstPacketMs === undefined && session.state === "open" && (track.state === "ready" || track.state === "receiving")) {
      const files = (await readdir(session.folder).catch(() => [] as string[])).filter((name) => name.startsWith(track.trackId + ".") && !name.endsWith(".sdp"));
      for (const name of files) {
        const size = (await stat(join(session.folder, name)).catch(() => undefined))?.size ?? 0;
        if (track.stopping) return;
        if (size > 0) { track.firstPacketMs = elapsed(session); track.state = "receiving"; return; }
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  async function startTrack(session: Session, track: Track, parameters: MediaRtpParameters, srtp?: MediaSrtpParameters) {
    const sdp = sdpOf(track, parameters, srtp);
    await writeFile(join(session.folder, `${track.trackId}.sdp`), sdp, { mode: 0o600 });
    if (track.stopping) throw new RecorderRefusal("conflict", "This track stopped.");
    capture(session, track);
    // Ready once FFmpeg runs and has bound its ports; a quarter of a second covers its start on the light tier's machine.
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (!track.process) throw new RecorderRefusal("unavailable", "FFmpeg did not start for this track.");
    if (track.stopping) throw new RecorderRefusal("conflict", "This track stopped.");
    track.state = "ready";
    void watchFirst(session, track);
  }
  function halt(track: Track, at: number) {
    if (track.stopping) return track.stopping;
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
    });
    return track.stopping;
  }

  async function probe(path: string): Promise<{ playable: boolean; durationMs: number }> {
    return new Promise((resolve) => {
      const child = spawn(options.ffprobe, ["-v", "error", "-show_entries", "format=duration:stream=codec_type", "-of", "json", path], { stdio: ["ignore", "pipe", "ignore"] });
      const parts: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => parts.push(chunk));
      child.once("error", () => resolve({ playable: false, durationMs: 0 }));
      child.once("exit", (code) => {
        try {
          const found = JSON.parse(Buffer.concat(parts).toString()) as { format?: { duration?: string }; streams?: unknown[] };
          const durationMs = Math.round(Number(found.format?.duration ?? 0) * 1000);
          resolve({ playable: code === 0 && (found.streams?.length ?? 0) > 0 && durationMs > 0, durationMs });
        } catch { resolve({ playable: false, durationMs: 0 }); }
      });
    });
  }
  async function objectOf(folder: string, name: string, mediaType: string): Promise<RecorderObject> {
    const path = join(folder, name);
    const { playable, durationMs } = await probe(path);
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of createReadStream(path)) { hash.update(chunk as Buffer); size += (chunk as Buffer).length; }
    return { name, mediaType, size, sha256: hash.digest("hex"), durationMs, playable };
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
      const files = names.filter((name) => name.startsWith(track.trackId + ".") && name.endsWith("." + track.container!.extension) && /\.\d{6}\./.test(name)).sort();
      const segments: RecorderSegment[] = [];
      const cursor = new Map<number, number>();
      for (const [position, name] of files.entries()) {
        const number = Number(/\.(\d{6})\./.exec(name)![1]);
        const run = [...track.runs].reverse().find((candidate) => candidate.startNumber <= number) ?? track.runs[0];
        const object = await objectOf(session.folder, name, track.container.mediaType);
        const startMs = cursor.get(run.startNumber) ?? Math.max(run.startedMs, track.firstPacketMs ?? run.startedMs);
        const endMs = startMs + object.durationMs;
        cursor.set(run.startNumber, endMs);
        const last = !files.slice(position + 1).some((other) => { const next = Number(/\.(\d{6})\./.exec(other)![1]); return next >= run.startNumber && next < run.startNumber + 1000; });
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
      tracks.push({ trackId: track.trackId, kind: track.kind, ...(track.codec ? { codec: { mimeType: String(track.codec.mimeType), clockRate: Number(track.codec.clockRate),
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
    return Promise.all([...session.tracks.values()].map(track => halt(track, stoppedMs)));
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
      if (known) return view(known);
      if (sessions.size >= options.capacity.sessions) throw new RecorderRefusal("capacity", "This recorder records as many sessions as it may.");
      const folder = join(options.directory, recordingId);
      await mkdir(folder, { recursive: true });
      const session: Session = { recordingId, workspace: String(request.workspace ?? ""), mode: String(request.mode ?? "audio"), openedAt: now(), state: "open", tracks: new Map(), folder };
      sessions.set(recordingId, session);
      return view(session);
    },
    "track.add"(request) {
      return once(request.operationId, "track.add", async () => {
        const session = sessionOf(request.recordingId), trackId = idOf(request.trackId, "trackId");
        if (session.state !== "open") throw new RecorderRefusal("conflict", "This session stopped.");
        let track = session.tracks.get(trackId);
        if (!track) {
          if ([...sessions.values()].reduce((sum, other) => sum + other.tracks.size, 0) >= options.capacity.tracks) throw new RecorderRefusal("capacity", "This recorder receives as many tracks as it may.");
          track = { trackId, kind: request.kind === "video" ? "video" : "audio", state: "allocated", port: port(), runs: [], interrupted: 0 };
          session.tracks.set(trackId, track);
        }
        return { target: { ip: options.receiveIp, port: track.port, rtcpPort: track.port + 1 } };
      });
    },
    async "track.start"(request) {
      const session = sessionOf(request.recordingId), track = trackOf(session, request.trackId);
      if (session.state !== "open" || track.stopping) throw new RecorderRefusal("conflict", "This track stopped.");
      if (track.state !== "allocated") return { ready: true };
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
      void halt(track, elapsed(session));
      return { stopped: true };
    },
    async "session.get"(request) { return view(sessionOf(request.recordingId)); },
    async "session.stop"(request) { const session = sessionOf(request.recordingId); void stopAll(session); return view(session); },
    async "session.finalize"(request): Promise<RecorderFinal> {
      const session = sessionOf(request.recordingId);
      const stopped = stopAll(session);
      if (session.manifest) return { state: "done", manifest: session.manifest };
      if (session.failed) return { state: "failed", reason: session.failed };
      if (!session.final) {
        session.state = "finalizing";
        session.final = stopped.then(() => finish(session));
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
      if (!request || typeof request !== "object" || Array.isArray(request)) throw invalid("The request is an object.");
      return handlers[method](request as Record<string, unknown>);
    },
    /** Where a finished object of a session is, when it is one the manifest names. */
    objectPath(recordingId: string, name: string): string | undefined {
      const session = sessions.get(recordingId);
      if (!session?.manifest || session.discarding) return undefined;
      const named = session.manifest.tracks.some((track) => track.output?.name === name || track.segments.some((segment) => segment.object?.name === name));
      return named && !name.includes("/") ? join(session.folder, name) : undefined;
    },
    async close() { for (const session of sessions.values()) await stopAll(session); },
  };
}
export type Recorder = ReturnType<typeof createRecorder>;
