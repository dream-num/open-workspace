import { createHash, randomUUID } from "node:crypto";
import { buffer } from "node:stream/consumers";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { VOICE_AUDIO, type VoiceState } from "@open-workspace/core/voice";
import { COPILOT_VOICE_USE } from "@open-workspace/copilot-contracts";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ModelService } from "@open-workspace/server-core/models";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import { personalAgentSession, requirePrivateChat } from "./conversation.ts";
import type { CopilotRepository } from "./repository.ts";
import type { Runs } from "./runs.ts";

export interface RecordedMessage { session: string; generation?: number; id: string; audio: string; mediaType: "audio/wav"; language?: string }
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

const workspacePrefix = (workspace: string) => digest(workspace).slice(0, 24);

function samples(input: RecordedMessage, seconds: number) {
  const invalid = () => new WorkspaceError("invalid_input", "Send a complete mono 16 kHz PCM WAV recording within the voice time limit.");
  if (input.mediaType !== "audio/wav" || typeof input.audio !== "string" ||
      input.audio.length > 4 * Math.ceil((44 + seconds * VOICE_AUDIO.bytesPerSecond) / 3)) throw invalid();
  const b = Buffer.from(input.audio, "base64");
  if (b.length <= 44 || (b.length - 44) % 2 || b.toString("base64") !== input.audio ||
      b.toString("ascii", 0, 4) !== "RIFF" || b.readUInt32LE(4) !== b.length - 8 || b.toString("ascii", 8, 16) !== "WAVEfmt " ||
      b.readUInt32LE(16) !== 16 || b.readUInt16LE(20) !== 1 || b.readUInt16LE(22) !== 1 || b.readUInt32LE(24) !== VOICE_AUDIO.sampleRate ||
      b.readUInt32LE(28) !== VOICE_AUDIO.bytesPerSecond || b.readUInt16LE(32) !== 2 || b.readUInt16LE(34) !== 16 ||
      b.toString("ascii", 36, 40) !== "data" || b.readUInt32LE(40) !== b.length - 44 || b.length - 44 > seconds * VOICE_AUDIO.bytesPerSecond) throw invalid();
  return b;
}

export function voiceFiles(repository: CopilotRepository, blobs: BlobStorage) {
  return {
    remove: (_workspace: string, key: string) => blobs.remove(key),
    async sweep(workspace: string, before: number) {
      const prefix = workspacePrefix(workspace) + ".";
      for await (const object of blobs.list()) {
        if (!object.key.startsWith(prefix) || object.modifiedAt >= before) continue;
        const run = await repository.run(workspace, object.key.split(".")[1]);
        if (run?.voiceBlob !== object.key) await blobs.remove(object.key);
      }
      await blobs.abandon(before);
    },
    async send(input: RecordedMessage, context: ExecutionContext, registry: CapabilityRegistry, models: ModelService, runs: Runs) {
      requirePrivateChat(context, input.session);
      if (!/^[A-Za-z0-9_-]{8,100}$/.test(input.id)) throw new WorkspaceError("invalid_input", "A voice message needs a stable id.");
      const run = "voice-" + digest(JSON.stringify([context.workspace, context.actor.id, input.id]));
      const voice = await registry.execute("models.voice.get", { use: COPILOT_VOICE_USE }, context) as VoiceState;
      if (voice.state !== "ready" || voice.engine !== "server") throw new WorkspaceError("unavailable", "Server transcription is unavailable for this conversation.");
      const bytes = samples(input, voice.maxSeconds);
      const fingerprint = digest(bytes);
      const existing = await repository.run(context.workspace, run);
      if (existing) {
        if (existing.session !== input.session || existing.user !== context.actor.id || !existing.voiceBlob?.endsWith("." + fingerprint))
          throw new WorkspaceError("conflict", "This voice message id already names a different recording.");
        return runs.read(run, context);
      }
      // Pin this incarnation of the conversation before the external speech call.
      const session = await repository.atomically(async store => {
        const work = await store.work(context.workspace, context.actor.id);
        if ((work?.conversationClearedAt ?? 0) !== (input.generation ?? 0))
          throw new WorkspaceError("conflict", "This recording belongs to a conversation that was cleared.");
        const previous = await store.session(context.workspace, input.session);
        if (previous) return previous;
        const now = Date.now();
        const first = { workspace: context.workspace, id: input.session, user: context.actor.id, title: "Workspace Agent", createdAt: now, updatedAt: now };
        await store.putSession(first);
        return first;
      });
      if (session.user !== context.actor.id) throw new WorkspaceError("not_found", "There is no such private conversation of yours.");
      const heard = await models.transcribe({ use: COPILOT_VOICE_USE, audio: { bytes, mediaType: input.mediaType }, language: input.language ?? voice.language, priority: "interactive" }, context);
      if (!heard.text.trim()) throw new WorkspaceError("invalid_input", "No speech could be recognized in this recording.");
      const key = [workspacePrefix(context.workspace), run, randomUUID(), fingerprint].join(".");
      const pending = await blobs.begin(key);
      try {
        await pending.write([bytes], { final: true });
        await pending.commit({ size: bytes.length, sha256: fingerprint });
      } catch (error) {
        await pending.abort().catch(() => undefined);
        throw error;
      }
      try {
        return await runs.start({ session: input.session, prompt: heard.text, input: "voice", language: input.language ?? voice.language }, context, undefined, undefined, { run, key, digest: fingerprint, sessionCreatedAt: session.createdAt });
      } finally {
        // A simultaneous retry may have won with its own immutable object. Never remove its recording.
        const kept = await repository.run(context.workspace, run);
        if (kept?.voiceBlob !== key) await blobs.remove(key).catch(() => undefined);
      }
    },
    async get(run: string, context: ExecutionContext) {
      requirePrivateChat(context);
      const owned = async () => {
        const row = await repository.run(context.workspace, run);
        if (!row?.voiceBlob || row.session !== personalAgentSession(context.actor.id) || row.user !== context.actor.id)
          throw new WorkspaceError("not_found", "There is no such voice message of yours.");
        return row.voiceBlob;
      };
      const key = await owned();
      const bytes = await buffer(await blobs.read(key));
      if (await owned() !== key) throw new WorkspaceError("not_found", "The recording was removed.");
      return { mediaType: "audio/wav", audio: bytes.toString("base64") };
    },
  };
}
