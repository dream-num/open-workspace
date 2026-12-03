import { createHash, randomUUID } from "node:crypto";
import { buffer } from "node:stream/consumers";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { VOICE_AUDIO, VOICE_LIMITS, type VoiceState } from "@open-workspace/core/voice";
import { COPILOT_VOICE_USE, type RunSourceSelection } from "@open-workspace/copilot-contracts";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ModelService } from "@open-workspace/server-core/models";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import { personalAgentSession, personalWork, requirePrivateChat, updatePersonalWork } from "./conversation.ts";
import type { CopilotRepository } from "./repository.ts";
import { mayChooseSources, type Runs } from "./runs.ts";
import { newSelection, requireSelected, sameSelection, selectedAccount, selectedSources } from "./selected-sources.ts";

export interface RecordedMessage { session: string; generation?: number; id: string; audio: string; mediaType: "audio/wav"; language?: string; sourceSelection?: RunSourceSelection[] }
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

const workspacePrefix = (workspace: string) => digest(workspace).slice(0, 24);

// The maximum deadline of a configured model call, including time spent waiting for its queue.
const transcriptionDeadline = 600_000;

function samples(input: RecordedMessage, seconds: number) {
  const invalid = () => new WorkspaceError("invalid_input", "Send a complete mono 16 kHz PCM WAV recording within the voice time limit.");
  if (input.mediaType !== "audio/wav" || typeof input.audio !== "string" ||
      input.audio.length > 4 * Math.ceil((44 + seconds * VOICE_AUDIO.bytesPerSecond) / 3)) throw invalid();
  const b = Buffer.from(input.audio, "base64");
  if (b.length <= 44 || (b.length - 44) % 2 || b.toString("base64") !== input.audio ||
      b.toString("latin1", 0, 4) !== "RIFF" || b.readUInt32LE(4) !== b.length - 8 || b.toString("latin1", 8, 16) !== "WAVEfmt " ||
      b.readUInt32LE(16) !== 16 || b.readUInt16LE(20) !== 1 || b.readUInt16LE(22) !== 1 || b.readUInt32LE(24) !== VOICE_AUDIO.sampleRate ||
      b.readUInt32LE(28) !== VOICE_AUDIO.bytesPerSecond || b.readUInt16LE(32) !== 2 || b.readUInt16LE(34) !== 16 ||
      b.toString("latin1", 36, 40) !== "data" || b.readUInt32LE(40) !== b.length - 44 || b.length - 44 > seconds * VOICE_AUDIO.bytesPerSecond) throw invalid();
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
      if (input.sourceSelection && !mayChooseSources(context)) throw new WorkspaceError("forbidden", "Only the employee may send a voice message with selected sources.");
      if (!/^[A-Za-z0-9_-]{8,100}$/.test(input.id)) throw new WorkspaceError("invalid_input", "A voice message needs a stable id.");
      const generation = input.generation ?? 0;
      const run = "voice-" + digest(JSON.stringify([context.workspace, context.actor.id, generation, input.id]));
      // An already-sent recording can be retried after its organization turns off transcription.
      const previous = await repository.run(context.workspace, run);
      const voice = previous ? undefined : await registry.execute("models.voice.get", { use: COPILOT_VOICE_USE }, context) as VoiceState;
      if (!previous && (voice?.state !== "ready" || voice.engine !== "server"))
        throw new WorkspaceError("unavailable", "Server transcription is unavailable for this conversation.");
      const bytes = samples(input, voice?.maxSeconds ?? VOICE_LIMITS.reportedSeconds);
      const fingerprint = digest(bytes);
      const token = randomUUID();
      const deadline = Date.now() + transcriptionDeadline;
      const existing = await repository.atomically(async store => {
        const now = Date.now();
        const work = await personalWork(store, context, now);
        if ((work.conversationClearedAt ?? 0) !== generation)
          throw new WorkspaceError("conflict", "This recording belongs to a conversation that was cleared.");
        const kept = await store.run(context.workspace, run);
        if (kept) {
          if (kept.session !== input.session || kept.user !== context.actor.id || !kept.voiceBlob?.endsWith("." + fingerprint) ||
              !sameSelection(selectedSources(kept), input.sourceSelection))
            throw new WorkspaceError("conflict", "This voice message id already names a different recording.");
          return true;
        }
        if (work.voiceClaim && work.voiceClaim.expires > now)
          throw new WorkspaceError("conflict", "Your recording is being sent. Retry with the same message id after it finishes.");
        await updatePersonalWork(store, work, { voiceClaim: { token, expires: deadline } });
        const session = await store.session(context.workspace, input.session);
        if (session && session.user !== context.actor.id) throw new WorkspaceError("not_found", "There is no such private conversation of yours.");
        await store.putSession({ id: input.session, workspace: context.workspace, user: context.actor.id, title: session?.title ?? "Workspace Agent", createdAt: session?.createdAt ?? now, updatedAt: now });
        return false;
      });
      if (existing) return runs.read(run, context);
      const key = [workspacePrefix(context.workspace), run, randomUUID(), fingerprint].join(".");
      let committed = false;
      try {
        // Dictation may wait in a queue. Carry the account authorized when the employee sent the recording.
        let sourceSelection = input.sourceSelection;
        if (sourceSelection) {
          const scope = newSelection(sourceSelection);
          await requireSelected(scope, registry, { ...context, channel: "mcp" }, sourceSelection);
          sourceSelection = scope.sourceSelection.map(item => item.kind === "connection" ? { ...item, authorization: selectedAccount(scope, item).authorization } : item);
        }
        if (!voice || Date.now() >= deadline) throw new WorkspaceError("conflict", "The voice message changed before transcription. Retry from the conversation.");
        const language = input.language ?? voice.language;
        const heard = await models.transcribe({ use: COPILOT_VOICE_USE, audio: { bytes, mediaType: input.mediaType }, language, priority: "interactive", signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) }, context);
        if (!heard.text.trim()) throw new WorkspaceError("invalid_input", "No speech could be recognized in this recording.");
        const pending = await blobs.begin(key);
        try {
          await pending.write([bytes], { final: true });
          await pending.commit({ size: bytes.length, sha256: fingerprint });
          committed = true;
        } catch (error) {
          await pending.abort().catch(() => undefined);
          throw error;
        }
        return await runs.start({ session: input.session, prompt: heard.text, input: "voice", language, ...(sourceSelection && { sourceSelection }) }, context, undefined, undefined, { run, key, token });
      } finally {
        await repository.atomically(async store => {
          const work = await store.work(context.workspace, context.actor.id);
          if (work?.voiceClaim?.token === token) await updatePersonalWork(store, work, { voiceClaim: undefined });
        });
        if (committed && (await repository.run(context.workspace, run))?.voiceBlob !== key)
          await blobs.remove(key).catch(() => undefined);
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
