import type { ExecutionContext } from "@open-workspace/core/context";
import { setTimeout as delay } from "node:timers/promises";
import { errorCodes, WorkspaceError } from "@open-workspace/core/errors";
import { VOICE_LIMITS, voiceEngines, voiceOutcomes, type VoiceEngine, type VoiceOutcome } from "@open-workspace/core/voice";
import type { AuditRecord, AuditRepository } from "@open-workspace/server-core/audit";

export const VOICE_AUDIT = "models.voice.session";

/** Identifiers come from the session that was authorized and its resolved model. */
export interface VoiceAuditSession {
  id: string;
  use: string;
  engine: VoiceEngine;
  connection?: string;
  model?: string;
}

/** Project a finished session onto the same operation metadata that Admin reads for other services. */
export async function writeVoiceSessionAudit(store: AuditRepository, context: ExecutionContext, session: VoiceAuditSession,
  end: { outcome: VoiceOutcome; seconds: number; error?: string }, at = Date.now()): Promise<void> {
  if (!voiceEngines.includes(session.engine) || !voiceOutcomes.includes(end.outcome) || !Number.isFinite(end.seconds) || end.seconds < 0 || end.seconds > VOICE_LIMITS.reportedSeconds) {
    throw new Error("Invalid voice session audit metadata.");
  }
  // A recognizer's message can include what the speaker said. Only a public error code belongs in the log.
  const outcome = end.outcome === "failed" ? errorCodes.find((code) => code === end.error) ?? "unavailable" : "done";
  const record: AuditRecord = {
    id: session.id, workspace: context.workspace, actor: context.actor, channel: context.channel, capability: VOICE_AUDIT,
    requestId: context.requestId, at, outcome,
    ...(context.correlationId ? { correlationId: context.correlationId } : {}),
    ...(context.taskId ? { taskId: context.taskId } : {}),
    ...(context.delegation ? { delegation: context.delegation } : {}),
    operation: {
      resource: { workspace: context.workspace, type: VOICE_AUDIT, id: session.id },
      use: session.use, engine: session.engine, seconds: Math.round(end.seconds * 10) / 10, ending: end.outcome,
      ...(session.connection ? { connection: session.connection } : {}), ...(session.model ? { model: session.model } : {}),
    },
  };
  // A transport failure may arrive after a commit. Retry the same stable record ID.
  for (let attempt = 0; ; attempt++) {
    try { await store.add(record, { ifAbsent: true }); return; }
    catch {
      if (attempt === 2) throw new WorkspaceError("unavailable", "The voice session audit could not be recorded.");
      await delay(attempt === 0 ? 50 : 200);
    }
  }
}
