import { randomUUID } from "node:crypto";
import { formatMeetingAnnouncement } from "@open-workspace/core/ai-disclosure";
import { personInPerson, type AgentDelegation } from "@open-workspace/core/agent-delegation";
import { CALL_RESOURCE } from "@open-workspace/core/call";
import { callAgentCapabilities, isAttendeeSpeechAllowed, type CallAnswerStatus, type CallSourceCitation } from "@open-workspace/core/call-agent";
import type { Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";
import { appointmentMark, type AgentDelegations } from "@open-workspace/server-core/agent-delegations";
import { readableNow, type Audiences } from "@open-workspace/server-core/audiences";
import type { AiDisclosurePort } from "@open-workspace/server-core/ai-disclosure";
import { LIVE_VOICE_FALLBACK, LIVE_VOICE_USE, liveQuestionOf, spokenPrefixOf, type CallAgents } from "@open-workspace/server-core/call-agents";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ModelService } from "@open-workspace/server-core/models";
import type { AgentAppointmentRecord, CallAnswerRecord, MeetingRecord } from "./repository.ts";

/*
 * Speech by a meeting's hosting agent (MA3; AGH-120, AGH-124, AGH-010, AGH-011; docs/design/agent-host.md,
 * sections 4, 6, 9 and 11). `meet.agent.say` is a capability like the agent's other acts, so appointment checks,
 * audience checks, model policies, budgets and audit apply to speech just as to muting or posting a message.
 *
 * - Only the appointed agent's own run or the person who appointed it may call it.
 * - Every named source is checked against everyone currently present in the call (AX2 `readableNow`) before
 *   synthesizing AND re-checked in `speakStream`'s `authorize` callback before bytes leave the workspace.
 * - Voice and language follow the appointment's settings and the meeting's language (AGH-124, HAT-37).
 */

/** The model use for synthesizing a hosting agent's speech into a call. */
export const MEET_AGENT_SPEECH_USE = "meet.agentSpeech";

export interface SayCapabilityInput {
  call: string;
  text: string;
  delegation?: string;
  passOn?: boolean;
  sources?: ResourceRef[];
  audience?: string;
  language?: string;
  interrupt?: boolean;
  answer?: {
    question: string;
    askedBy?: { id: string; name: string };
    status?: CallAnswerStatus;
    citations?: CallSourceCitation[];
    offeredOpenQuestion?: boolean;
  };
}

export interface SpeechCapabilityOptions {
  agents(): CallAgents | undefined;
  models(): ModelService | undefined;
  audiences(): Audiences | undefined;
  delegations?(): AgentDelegations | undefined;
  disclosure?(): AiDisclosurePort | undefined;
  inForce(workspace: string, call: string): Promise<{ row: AgentAppointmentRecord; delegation: AgentDelegation; meeting?: MeetingRecord } | undefined>;
  attendeeUpdate?(workspace: string, call: string, person: string): Promise<{ update?: string; personName?: string } | undefined>;
  onAttendeeSpoke?(workspace: string, call: string, person: string, spokenText: string): Promise<void>;
  recordAnswer?(context: ExecutionContext, record: CallAnswerRecord): Promise<CallAnswerRecord>;
  now?: () => number;
}

function hostIntroduction(name: string, owner: string, locale?: string): string {
  if (locale?.toLowerCase().startsWith("zh")) return `\u6211\u662f${owner}\u7684 AI \u52a9\u624b${name}\u3002`;
  return `I'm ${name}, ${owner}'s AI assistant.`;
}

export function speechCapabilities(options: SpeechCapabilityOptions): { capabilities: Capability[]; forgetCall(workspace: string, call: string): void } {
  const now = options.now ?? Date.now;
  // Tracks which (workspace, call, delegation) voice agent has already spoken its mandatory first-speech AI self-announcement (W.1).
  const announced = new Set<string>();
  const forgetCall = (workspace: string, call: string) => {
    const prefix = `${workspace}:${call}:`;
    for (const key of announced) {
      if (key.startsWith(prefix)) announced.delete(key);
    }
  };

  async function availability(context: ExecutionContext): Promise<Availability> {
    const agents = options.agents();
    if (!agents) return { state: "not_configured", reason: "Calls are not installed, so an agent cannot speak into a call." };
    const speaking = await agents.speakingAvailable?.(context);
    if (speaking && speaking.state !== "ready") return speaking;
    const models = options.models();
    if (!models) return { state: "not_configured", reason: "Speaking into a call needs the models module." };
    return models.available(MEET_AGENT_SPEECH_USE, context);
  }

  async function executeSay(
    context: ExecutionContext,
    input: SayCapabilityInput,
    signal?: AbortSignal,
  ): Promise<{ utterance: string; answerId?: string; playedMs?: number; announced?: boolean; spokenText?: string; interrupted?: "voice" | "held" | "stopped" | "replaced" }> {
    const agents = options.agents();
    if (!agents) throw new WorkspaceError("not_configured", "Calls are not installed, so an agent cannot speak into a call.");
    const models = options.models();
    if (!models) throw new WorkspaceError("not_configured", "Speaking into a call needs the models module.");
    const current = await options.inForce(context.workspace, input.call);
    let delegation: AgentDelegation;
    let row: AgentAppointmentRecord | undefined;
    let meeting: MeetingRecord | undefined;
    const requestedDelegation = input.delegation ?? appointmentMark(context);
    const isAttendeeTurn = Boolean(requestedDelegation && requestedDelegation !== current?.delegation.id);
    if (isAttendeeTurn) {
      const inForceAll = await options.delegations?.()?.inForce(context.workspace, { type: CALL_RESOURCE, id: input.call }) ?? [];
      const found = inForceAll.find((d) => d.id === requestedDelegation && d.role === "attendee");
      if (!found) throw new WorkspaceError("not_found", "There is no active attending agent appointment with that id in this call.");
      delegation = found;
      meeting = current?.meeting;
    } else {
      if (!current) throw new WorkspaceError("not_found", "No agent is appointed to this call.");
      row = current.row;
      delegation = current.delegation;
      meeting = current.meeting;
    }

    // Only the appointed agent's own marked run or the appointer acting in person may speak for it (AGH-002, AGH-013).
    const isAppointedAgent =
      appointmentMark(context) === delegation.id &&
      context.actor.agent?.id === delegation.agent.id &&
      context.actor.id === delegation.appointedBy;
    const isAppointer = personInPerson(context) && context.actor.id === delegation.appointedBy;
    if (!isAppointedAgent && !isAppointer) {
      throw new WorkspaceError("forbidden", "Only the appointed agent or the person who appointed it may speak for it.");
    }

    const place = await agents.get(context.workspace, input.call, delegation.id);
    if (!place) throw new WorkspaceError("not_found", "This agent is not in the call.");
    if (place.held) throw new WorkspaceError("conflict", "A host took over from the agent, so it is held and cannot speak.");
    // An attending agent speaks ONLY when explicitly given the floor (AGH-025), and strictly ONLY its person's
    // prepared update verbatim or the fixed pass-on response for a question (AGH-192, HAT-66).
    let attendeeSpeechKind: "update" | "pass_on" | undefined;
    if (delegation.role === "attendee") {
      const activeFloor = await agents.floor?.(context.workspace, input.call);
      if (!activeFloor || activeFloor.delegation !== delegation.id) {
        throw new WorkspaceError("forbidden", "Only the hosting agent speaks on its own; an attending agent may speak only when given the floor (AGH-025).");
      }
      if (input.answer) {
        throw new WorkspaceError("forbidden", "An attending agent cannot publish answers to the call's Sources panel (AGH-192).");
      }
      const plan = await options.attendeeUpdate?.(context.workspace, input.call, delegation.appointedBy);
      // Enforce strict verbatim prepared-update or safe pass-on invariant whenever the attending agent itself speaks,
      // OR whenever a prepared update is configured for this attending session (AGH-192, HAT-66).
      if (isAppointedAgent || plan?.update !== undefined || input.passOn) {
        const verdict = isAttendeeSpeechAllowed(input.text, {
          preparedUpdate: plan?.update,
          personName: plan?.personName ?? place.participant.agent?.forName ?? context.actor.name,
          language: input.language,
          passOn: input.passOn,
        });
        if (!verdict.allowed) {
          throw new WorkspaceError("forbidden", "An attending agent may only read aloud its person's prepared update verbatim or state that it will pass a question on (AGH-192).");
        }
        attendeeSpeechKind = verdict.kind;
      }
    }

    // Include every citation's backing resource and sourceResource (deduplicated) in the AX2 check so nothing unreadable
    // can be spoken or cited (AGH-010, AGH-011).
    const seenSources = new Set<string>();
    const allSources: ResourceRef[] = [];
    const addSource = (ref: ResourceRef | undefined) => {
      if (!ref) return;
      const key = `${ref.workspace}:${ref.type}:${ref.id}`;
      if (seenSources.has(key)) return;
      seenSources.add(key);
      allSources.push(ref);
    };
    for (const ref of input.sources ?? []) addSource(ref);
    for (const c of input.answer?.citations ?? []) {
      addSource(c.resource);
      addSource(c.sourceResource);
    }

    const callRef: ResourceRef = { workspace: context.workspace, type: CALL_RESOURCE, id: input.call };
    const checkAudience = async () => {
      const audiences = options.audiences();
      if (allSources.length) {
        if (!audiences) throw new WorkspaceError("forbidden", "The audience service is unavailable, so sources cannot be checked for everyone in the call.");
        const check = await readableNow(audiences, callRef, allSources);
        if (!check.all) throw new WorkspaceError("forbidden", "Not everyone present in this call may read all named sources.");
      } else if (input.audience !== undefined && audiences) {
        const currentAudience = await audiences.of(callRef);
        if (!currentAudience) throw new WorkspaceError("forbidden", "The call has no active audience.");
      }
    };
    const authorize = async () => {
      if (delegation.role === "attendee") {
        const [inForceAll, activeFloor, livePlace] = await Promise.all([
          options.delegations?.()?.inForce(context.workspace, { type: CALL_RESOURCE, id: input.call }) ?? Promise.resolve([]),
          agents.floor?.(context.workspace, input.call),
          agents.get(context.workspace, input.call, delegation.id),
          checkAudience(),
        ]);
        if (!inForceAll.some((d) => d.id === delegation.id)) {
          throw new WorkspaceError("forbidden", "The attending agent's appointment has ended.");
        }
        if (!activeFloor || activeFloor.delegation !== delegation.id) {
          throw new WorkspaceError("forbidden", "This attending agent no longer holds the speaking floor (AGH-025).");
        }
        if (!livePlace) throw new WorkspaceError("not_found", "This agent is no longer in the call.");
        if (livePlace.held) throw new WorkspaceError("conflict", "A host took over from the agent, so it is held and cannot speak.");
      } else {
        const [still, livePlace] = await Promise.all([
          options.inForce(context.workspace, input.call),
          agents.get(context.workspace, input.call, delegation.id),
          checkAudience(),
        ]);
        if (!still || still.delegation.id !== delegation.id) {
          throw new WorkspaceError("forbidden", "The agent's appointment has ended.");
        }
        if (!livePlace) throw new WorkspaceError("not_found", "This agent is no longer in the call.");
        if (livePlace.held) throw new WorkspaceError("conflict", "A host took over from the agent, so it is held and cannot speak.");
      }
    };

    // Check audience before spending model quota or sending bytes outside (AGH-011); standing & hold were just verified above
    // and `authorize` re-checks all three in parallel right before `models.speakStream` dispatches to the provider.
    await checkAudience();

    if (!models.speakStream) {
      throw new WorkspaceError("unsupported", "This workspace's speech model service does not support streaming speech synthesis.");
    }
    const voice = row?.settings.voice;
    const language = input.language ?? row?.settings.language ?? meeting?.languages?.caption ?? meeting?.languages?.transcription;
    const utteranceId = randomUUID();
    const disclosurePort = options.disclosure?.();
    const disclosurePolicy = await disclosurePort?.effectivePolicy(context.workspace).catch(() => undefined);
    const interactionEnabled = disclosurePolicy?.interactionEnabled ?? true;
    const announceKey = `${context.workspace}:${input.call}:${delegation.id}`;
    // AGH-121 applies to hosting turns even when optional interaction labels are off.
    const hosting = isAppointedAgent && delegation.role === "host";
    const prefix = hosting ? spokenPrefixOf(context) : undefined;
    const first = !prefix && (hosting || interactionEnabled) && !announced.has(announceKey);
    const locale = language ?? context.localization?.uiLocale;
    const announcement = hosting
      ? hostIntroduction(delegation.agent.name, place.participant.agent?.forName ?? context.actor.name, locale)
      : formatMeetingAnnouncement(place.participant.user.name, locale);
    const shouldAnnounce = first && !input.text.trimStart().startsWith(announcement);
    const live = liveQuestionOf(context);
    if (live && (!hosting || first || prefix || input.sources?.length || !input.answer)) {
      throw new WorkspaceError("unavailable", LIVE_VOICE_FALLBACK);
    }
    const pcm = live?.read();
    if (live && !pcm) throw new WorkspaceError("forbidden", "Live hearing has ended.");
    let spokenText = shouldAnnounce ? `${announcement} ${input.text}` : input.text;

    const playback = new AbortController();
    const cancelAudio = () => playback.abort();
    const synthStart = performance.now();
    const synth = await models.speakStream({
      use: live ? LIVE_VOICE_USE : MEET_AGENT_SPEECH_USE,
      ...(pcm ? { liveQuestion: pcm } : {}),
      text: spokenText,
      ...(voice ? { voice } : {}),
      ...(language ? { language } : {}),
      formats: ["opus", "pcm"],
      priority: "interactive",
      signal: signal ? AbortSignal.any([signal, playback.signal]) : playback.signal,
      authorize: async () => {
        await authorize();
        if (live && !live.read()) throw new WorkspaceError("forbidden", "Live hearing has ended.");
      },
    }, context).catch(error => {
      if (live && error instanceof WorkspaceError && ["unavailable", "not_enabled", "not_configured"].includes(error.code)) {
        throw new WorkspaceError("unavailable", LIVE_VOICE_FALLBACK);
      }
      throw error;
    });
    const synthMs = Math.max(0, performance.now() - synthStart);

    // With one synthesis ahead, allow the HTTP body to apply backpressure.
    // Never speak out of order or across a hold, interruption or lost appointment.
    try {
      if (live) await authorize();
      if (prefix) {
        if (!await prefix.completed) throw new WorkspaceError("conflict", "The preceding phrase was interrupted.");
        await authorize();
      }
      signal?.throwIfAborted();
    } catch (error) {
      cancelAudio();
      throw error;
    }
    const format = synth.format === "opus" ? "opus" : "pcm16";
    const spoken = await agents.say(context.workspace, input.call, delegation.id, {
      id: utteranceId,
      format,
      ...(synth.sampleRate !== undefined ? { sampleRate: synth.sampleRate } : {}),
      audio: synth.audio,
      cancelAudio,
      interrupt: input.interrupt,
      ...(live ? { transcript: synth.transcript } : { text: spokenText }),
      ...(language ? { language } : {}),
      synthMs,
    }).finally(cancelAudio);
    if (live) spokenText = synth.transcript?.() ?? "";
    // A cancelled utterance that played no audio cannot count as a disclosure.
    const disclosed = first && spoken.playedMs > 0;
    if (disclosed) {
      if (announced.size > 10_000) announced.clear();
      announced.add(announceKey);
    }
    if (disclosed && interactionEnabled) {
      await disclosurePort?.recordDisclosure({
        workspace: context.workspace,
        resourceType: "rtc.call",
        resourceId: input.call,
        contentKind: "interaction",
        modelUse: MEET_AGENT_SPEECH_USE,
        sourceOrigin: "generated",
        explicitLabel: announcement,
      }).catch(() => undefined);
    }

    if (delegation.role === "attendee" && attendeeSpeechKind === "update" && options.onAttendeeSpoke) {
      await options.onAttendeeSpoke(context.workspace, input.call, delegation.appointedBy, input.text).catch(() => undefined);
    }

    // Publish structured citations to the call's public Sources panel after speech is authorized and queued (MA6; AGH-151).
    let answerId: string | undefined;
    if (spokenText && input.answer && options.recordAnswer && !spoken.interrupted && !signal?.aborted) {
      const status = input.answer.status ?? "answered";
      const record: CallAnswerRecord = {
        id: randomUUID(),
        workspace: context.workspace,
        call: input.call,
        visibility: "public",
        channel: "voice",
        status,
        askedBy: input.answer.askedBy?.id ?? context.actor.id,
        askedByName: input.answer.askedBy?.name ?? context.actor.name,
        agentId: delegation.agent.id,
        agentName: place.participant.user.name,
        question: input.answer.question,
        answer: live ? spokenText : (prefix?.text ?? "") + input.text,
        citations: status === "answered" ? (input.answer.citations ?? []) : [],
        ...(input.answer.offeredOpenQuestion ? { offeredOpenQuestion: true } : {}),
        utteranceId,
        at: now(),
      };
      await options.recordAnswer(context, record);
      answerId = record.id;
    }

    return {
      utterance: utteranceId,
      ...(answerId ? { answerId } : {}),
      playedMs: spoken.playedMs,
      ...(disclosed && shouldAnnounce ? { announced: true } : {}),
      spokenText,
      ...(spoken.interrupted ? { interrupted: spoken.interrupted } : {}),
    };
  }

  const say: Capability<SayCapabilityInput, { utterance: string; answerId?: string; playedMs?: number; announced?: boolean; spokenText?: string; interrupted?: "voice" | "held" | "stopped" | "replaced" }> = {
    definition: callAgentCapabilities.say,
    availability,
    run: (input, context, signal) => executeSay(context, input, signal),
  };

  return { capabilities: [say as unknown as Capability], forgetCall };
}
