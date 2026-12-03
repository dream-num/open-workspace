import { createHash, randomUUID } from "node:crypto";
import { addAbortSignal, Readable } from "node:stream";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { BlobStorage, PendingBlob } from "@open-workspace/server-core/storage";
import { RecorderError, type RecorderClient } from "./recorder-client.ts";
import type { RecordingRecord, RecordingRepository, StoredObject } from "./repository.ts";
import type { RecordingResidency } from "./residency.ts";
import { verifiedWindows } from "./speech-windows.ts";

export interface HistoricalMicrophone { object: StoredObject; endpoint: string; offset: number; span: number }
export interface HistoricalPreparation {
  originals: BlobStorage; windows: BlobStorage; recorder(): Promise<RecorderClient | undefined>; residency: Pick<RecordingResidency, "refusal">;
}
const incomplete = { detail: { reason: "historical_microphone_incomplete" } };
const changed = () => new WorkspaceError("conflict", "The original microphone is missing, incomplete or no longer matches its verified timeline.", incomplete);
const keyPart = (s: string) => Buffer.from(s).toString("base64url");

/** The running speech task prepares only a single original with a verified, uninterrupted timeline. */
export async function prepareHistoricalMicrophone(context: ExecutionContext, record: RecordingRecord, mic: HistoricalMicrophone,
  options: HistoricalPreparation, repository: RecordingRepository, current: () => Promise<RecordingRecord>, signal: AbortSignal) {
  const source = mic.object, track = mic.object.track;
  if (!track) throw changed();
  const client = await options.recorder();
  if (!client?.prepareSpeech) throw new WorkspaceError("not_configured", "Configure the private recorder to prepare this historical microphone.",
    { detail: { reason: "historical_microphone_recorder" } });
  async function check() {
    signal.throwIfAborted();
    const row = await current();
    const found = row.objects.find(o => o.track === source.track && o.name === source.name && !o.speech);
    if (row.revision !== record.revision || found?.key !== source.key || found.size !== source.size || found.sha256 !== source.sha256) throw changed();
    const refused = await options.residency.refusal(context, row.call);
    if (refused) throw refused;
    if (await options.recorder() !== client) throw new WorkspaceError("unavailable", "The private recorder connection changed during preparation.", { retryable: true });
    return row;
  }
  if (verifiedWindows((await check()).objects, source, track, mic.endpoint, mic.offset, mic.span).length) return;
  // Verify bytes locally before a private transfer. The recorder verifies the second stream before decoding it.
  const hash = createHash("sha256");
  let size = 0;
  async function openSource() {
    try { return addAbortSignal(signal, await options.originals.read(source.key)); }
    catch (error) { if (isWorkspaceError(error) && error.code === "not_found") throw changed(); throw error; }
  }
  const original = await openSource();
  for await (const part of original) {
    const bytes = part as Buffer;
    size += bytes.length;
    if (size > source.size) throw changed();
    hash.update(bytes);
  }
  if (size !== source.size || hash.digest("hex") !== source.sha256) throw changed();
  await check();
  const input = await openSource();
  // Recheck before the first byte and periodically while a large historical upload is in flight.
  const upload = Readable.from((async function* () {
    let untilCheck = 0;
    for await (const part of input) {
      if (untilCheck <= 0) { await check(); untilCheck = 8 * 1024 * 1024; }
      untilCheck -= (part as Buffer).length;
      yield part;
    }
  })());
  const kept: { object: StoredObject; pending: PendingBlob }[] = [];
  let published = false;
  try {
    await client.prepareSpeech({ workspace: record.workspace, recording: record.id, revision: record.revision, track,
      sha256: source.sha256, size: source.size, durationMs: source.durationMs }, upload, signal, async (manifest, windows) => {
      await check();
      const objects = manifest.entries.map(({ startMs, object }, index): StoredObject => {
        if (!object?.playable || !/^[0-9a-f]{64}$/.test(object.sha256)) throw changed();
        return { track, name: source.name + ".speech." + index + ".flac", mediaType: object.mediaType, size: object.size,
          sha256: object.sha256, durationMs: object.durationMs, key: [keyPart(record.workspace), keyPart(record.id), randomUUID()].join("."),
          speech: { historical: true, original: source.sha256, startMs, index, count: manifest.entries.length, sourceDurationMs: manifest.durationMs } };
      });
      if (verifiedWindows(objects, source, track, mic.endpoint, mic.offset, mic.span).length !== objects.length || !objects.length) throw changed();
      for await (const bytes of windows) {
        await check();
        const object = objects[kept.length];
        if (!object) throw changed();
        const pending = await options.windows.begin(object.key);
        kept.push({ object, pending });
        await pending.write([bytes], { final: true });
      }
      if (kept.length !== objects.length) throw changed();
    });
    await check();
    // Each attempt has its own keys. A losing worker can discard them without touching another task's windows.
    for (const { object, pending } of kept) await pending.commit({ size: object.size, sha256: object.sha256 });
    const guarded = repository.withSpeechChecks ?? repository.atomically;
    for (;;) {
      const outcome = await guarded(async store => {
        const row = await check();
        if (verifiedWindows(row.objects, source, track, mic.endpoint, mic.offset, mic.span).length) return "already prepared";
        const prior = row.objects.filter(o => o.speech?.historical);
        return await store.publishSpeechWindows(row.workspace, row.id, record.revision, prior, [...prior, ...kept.map(item => item.object)]) ? "published" : "retry";
      });
      if (outcome !== "retry") { published = outcome === "published"; break; }
    }
  } catch (error) {
    if (error instanceof RecorderError) {
      if (error.code === "conflict" || error.code === "unsupported") throw new WorkspaceError(error.code, error.message, incomplete);
      throw new WorkspaceError("unavailable", "The private recorder could not prepare this microphone. Check its configuration and retry.", { retryable: true });
    }
    throw error;
  } finally {
    upload.destroy();
    input.destroy();
    if (!published) for (const { object, pending } of kept) {
      await pending.abort().catch(() => undefined);
      await options.windows.remove(object.key).catch(() => undefined);
    }
  }
}

/** Recover writes stranded by a killed process, after the ten-minute speech lease has long expired. */
export async function discardAbandonedWindows(windows: BlobStorage, repository: RecordingRepository, before: number) {
  await windows.abandon(before);
  for await (const blob of windows.list()) {
    if (blob.modifiedAt >= before) continue;
    const [workspace, id, attempt] = blob.key.split(".");
    if (!workspace || !id || !attempt) continue;
    const row = await repository.get(Buffer.from(workspace, "base64url").toString(), Buffer.from(id, "base64url").toString());
    if (!row?.objects.some(o => o.speech?.historical && o.key === blob.key)) await windows.remove(blob.key);
  }
}

