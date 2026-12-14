import { randomUUID } from "node:crypto";
import { CALL_RESOURCE, hosts, type ParticipantView } from "@open-workspace/core/call";
import { isUtteranceOffTopic, type MeetingAgendaView } from "@open-workspace/core/call-agenda";
import { CALL_AGENT_DEFAULTS, attendeePassOnText, type AttendeeNoteKind, type CallAgentSettings, type CallAnswerStatus, type CallPendingConfirmation, type CallSourceCitation, type Caption } from "@open-workspace/core/call-agent";
import { activePresentationPageId, type CallPresentation } from "@open-workspace/core/call-presentation";
import type { ConfigScope } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";
import { carryAppointment, type HostActs } from "@open-workspace/server-core/agent-delegations";
import { LIVE_VOICE_FALLBACK, withLiveQuestion, withSpokenPrefix, type CallAgentLoop, type CallAgentSession, type CallAttendeeNotes, type CallVoiceSessions } from "@open-workspace/server-core/call-agents";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import type { Documents } from "@open-workspace/server-core/documents";
import type { ModelService } from "@open-workspace/server-core/models";
import type { PlaceMemoryService } from "@open-workspace/server-core/place-memory";
import type { ResolvedRoleSkill, Skills as SkillsPort } from "@open-workspace/server-core/skills";
import { citationFromPassage } from "./call-answers.ts";
import { lectureFileTitle } from "@open-workspace/core/call-presentation";
import { addressedTask } from "@open-workspace/core/wake-name";
import type { CallPresentations } from "@open-workspace/server-core/call-presentations";
import { decideTurn, lectureQuestion, parseSpokenHostCommand, SpeakingTracker } from "./call-turn.ts";
import { roleSkillBlock } from "./prompt.ts";
import type { createRuns } from "./runs.ts";
import type { Heard } from "./shared-place.ts";
import { spokenReplyStream } from "./spoken-reply.ts";
import type { Work } from "./work.ts";

/*
 * The hosting agent's conversational loop inside a call (MA3; requirements-agent-host, AGH-010 to AGH-013,
 * AGH-120 to AGH-125, AGH-300, AGH-301; docs/design/agent-host.md, sections 4, 5, 6 and 9).
 *
 * - Waits for human silence plus `copilot.callTurnPauseMs` (default 700 ms) before taking a turn (AGH-123, HAT-35).
 *   Pause and recognition run concurrently from the speaker's last voice end so we never double-wait (AGH-300).
 * - Runs deterministic rules first (`decideTurn`); only asks `copilot.callTurn` when unaddressed speech is ambiguous.
 * - Executes every turn via `runs.background` with AX1 run binding (`session.started(runId)`) and AX2 `shared`
 *   audience safety (`instructs` is true only when the speaker's user id equals `delegation.appointedBy`).
 * - Speaks through `meet.agent.say` so synthesis, audience re-checking, voice/language settings and audit apply
 *   uniformly. Cancels in-flight generation immediately on barge-in, hold or stop.
 */

export const CALL_TURN_USE = "copilot.callTurn";
export const CALL_HOST_USE = "copilot.callHost";
export const CALL_HOSTING_FEATURE = "copilot.callHosting";

// Meet adds one audited identity disclosure after the audience checks.
const spokenReply = "Meet announces your name, owner and AI role for you. Give only the words to speak, without a self-introduction, speaker label, signature or Markdown.";

const orgScope = { scopes: ["organization"] as ConfigScope[], version: 1, effect: "live" as const };
export const callHostingSettings: ServerConfigDefinition[] = [
  {
    ...orgScope, key: "copilot.callTurnPauseMs", type: "integer", default: CALL_AGENT_DEFAULTS.turnPauseMs, minimum: 100, maximum: 5000,
    label: "Pause before speaking in a call (ms)",
    description: "How long a hosting agent waits after a person stops speaking before starting its turn, in milliseconds.",
  },
  {
    ...orgScope, key: "copilot.callBargeInMs", type: "integer", default: CALL_AGENT_DEFAULTS.bargeInMs, minimum: 50, maximum: 2000,
    label: "Speech duration to interrupt the agent (ms)",
    description: "How long a person's voice must last before it stops the hosting agent's speech, so brief noises do not interrupt it.",
  },
  {
    ...orgScope, key: "copilot.callSpeakingShare", type: "integer", default: CALL_AGENT_DEFAULTS.speakingShare, minimum: 5, maximum: 80,
    label: "Maximum agent speaking share (%)",
    description: "The maximum share of speaking time a hosting agent takes outside presenting, in percent.",
  },
  {
    ...orgScope, key: "copilot.callUnpromptedPerHour", type: "integer", default: CALL_AGENT_DEFAULTS.unpromptedPerHour, minimum: 0, maximum: 120, narrows: true,
    label: "Hosting agent unprompted turns per hour",
    description: "Maximum unprompted spoken turns a hosting agent may take in one call per hour (AGH-032). Direct questions addressed to the agent still answer.",
  },
  {
    ...orgScope, key: "copilot.callUnpromptedCooldownSeconds", type: "integer", default: CALL_AGENT_DEFAULTS.unpromptedCooldownSeconds, minimum: 0, maximum: 600,
    label: "Hosting agent unprompted cooldown (seconds)",
    description: "Minimum seconds between unprompted spoken turns of a hosting agent in a call (AGH-032).",
  },
];

const HISTORY_LIMIT = 20;
const WITHHELD_EN = "I cannot answer that here.";
const WITHHELD_ZH = "\u6211\u65e0\u6cd5\u5728\u8fd9\u91cc\u56de\u7b54\u8fd9\u4e2a\u95ee\u9898\u3002";
const WITHHELD_RE = /\bcannot answer that here\b|\bcan't answer that here\b|\u65e0\u6cd5\u5728\u8fd9\u91cc\u56de\u7b54/iu;
const UNKNOWN_RE = /\b(?:don't know|do not know|no source|don't have a source|do not have a source|none of the .* sources)\b|\u4e0d\u77e5\u9053|\u6ca1\u6709.*?\u6765\u6e90/iu;

export interface CallLoopOptions {
  runs: Pick<ReturnType<typeof createRuns>, "background">;
  registry: Pick<CapabilityRegistry, "execute">;
  models: Pick<ModelService, "available" | "generate">;
  configuration: ConfigurationService;
  documents?: Pick<Documents, "entry">;
  skills?: Pick<SkillsPort, "forRole">;
  work?: Pick<Work, "record">;
  presentations?(): CallPresentations | undefined;
  voiceSessions?(): CallVoiceSessions | undefined;
  hostActs?(): HostActs | undefined;
  placeMemory?: PlaceMemoryService;
  attendeeNotes?(): CallAttendeeNotes | undefined;
  now?(): number;
  log(error: unknown, message: string): void;
}

function classifyAttendeeCaption(text: string, personName: string, agentName: string): AttendeeNoteKind | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  const tokens = [personName, agentName]
    .flatMap((name) => [name.trim().toLowerCase(), name.trim().toLowerCase().split(/\s+/)[0] ?? ""])
    .filter((t) => t.length >= 2);
  const mentions = tokens.some((token) => lower.includes(token));
  const isQuestion = trimmed.includes("?") || trimmed.includes("\uff1f") || /^(?:can|could|will|would|what|when|where|how|did|does|is|are|who)\b/i.test(trimmed);
  if (mentions && isQuestion) return "question";
  if (/\b(?:decided|decision|agreed|approved|confirmed|finalized|resolved)\b/i.test(lower)) return "decision";
  if (mentions && /\b(?:action|assign|assigned|follow up|owner|please|due|todo|deliver|take on|commit|by (?:monday|tuesday|wednesday|thursday|friday|tomorrow|next week))\b/i.test(lower)) {
    return "proposal";
  }
  if (mentions) return "relevant";
  return undefined;
}

export function callAgentLoop(options: CallLoopOptions): CallAgentLoop {
  const { runs, registry, models, configuration, log } = options;

  /**
   * Dedicated attending-agent loop (MA10; AGH-190 to AGH-193, HAT-65 to HAT-67):
   * - Listens to human captions only (never reacts to another agent's captions).
   * - Records private notes strictly for its person (questions, decisions, proposals, relevant mentions).
   * - When explicitly granted the floor, reads ONLY its person's prepared update verbatim, or states that it
   *   will pass a question on. Never improvises, never votes, never accepts commitments.
   */
  async function runAttendeeLoop(session: CallAgentSession): Promise<void> {
    const activeSpeakers = new Set<string>();
    const initialRoster = await session.roster().catch(() => [] as ParticipantView[]);
    const nameByParticipant = new Map(initialRoster.map((p) => [p.id, { id: p.user.id, name: p.user.name }]));
    const agentParticipants = new Set(initialRoster.filter((p) => p.kind === "agent").map((p) => p.id));
    agentParticipants.add(session.participant.id);

    let spokePreparedUpdate = false;
    let speaking = false;
    let pendingPassOn: { language?: string } | undefined;

    const acting = await session.acting();
    const initialMeta = await options.attendeeNotes?.()?.preparedUpdate(session.workspace, session.call.id, session.delegation.appointedBy).catch(() => undefined);
    const personName = initialMeta?.personName ?? acting.actor.name;
    const agentName = session.delegation.agent.name;

    async function maybeSpeakOnFloor() {
      if (session.signal.aborted || session.held() || speaking || activeSpeakers.size > 0) return;
      const activeFloor = await session.floor?.().catch(() => undefined);
      if (!activeFloor || activeFloor.delegation !== session.delegation.id) return;
      const meta = await options.attendeeNotes?.()?.preparedUpdate(session.workspace, session.call.id, session.delegation.appointedBy).catch(() => undefined);
      const ownerName = meta?.personName ?? personName;
      if (pendingPassOn) {
        const { language } = pendingPassOn;
        pendingPassOn = undefined;
        speaking = true;
        try {
          const sayCtx = carryAppointment(acting, { ...acting, requestId: randomUUID() });
          await registry.execute("meet.agent.say", {
            call: session.call.id,
            delegation: session.delegation.id,
            text: attendeePassOnText(ownerName, language),
            passOn: true,
            ...(language ? { language } : {}),
          }, sayCtx, session.signal);
        } catch (error) {
          if (!session.signal.aborted) log(error, "Attending agent pass-on speech failed");
        } finally {
          speaking = false;
        }
        return;
      }
      const prepared = meta?.update?.trim();
      if (prepared && !spokePreparedUpdate) {
        speaking = true;
        try {
          const sayCtx = carryAppointment(acting, { ...acting, requestId: randomUUID() });
          await registry.execute("meet.agent.say", {
            call: session.call.id,
            delegation: session.delegation.id,
            text: prepared,
          }, sayCtx, session.signal);
          spokePreparedUpdate = true;
        } catch (error) {
          if (!session.signal.aborted) log(error, "Attending agent prepared update speech failed");
        } finally {
          speaking = false;
        }
      }
    }

    const watchVoices = (async () => {
      for await (const event of session.voices()) {
        if (session.signal.aborted) break;
        if (agentParticipants.has(event.participant)) continue;
        if (event.speaking) activeSpeakers.add(event.participant);
        else {
          activeSpeakers.delete(event.participant);
          if (activeSpeakers.size === 0) void maybeSpeakOnFloor();
        }
      }
    })();

    const watchCaptions = (async () => {
      for await (const caption of session.captions()) {
        if (session.signal.aborted) break;
        if (!caption.final) continue;
        // Hard invariant (AGH-027, HAT-14): never react to or be triggered by any agent's caption.
        if (caption.byAgent || agentParticipants.has(caption.participant)) continue;
        const roster = await session.roster().catch(() => [] as ParticipantView[]);
        for (const p of roster) {
          nameByParticipant.set(p.id, { id: p.user.id, name: p.user.name });
          if (p.kind === "agent") agentParticipants.add(p.id);
        }
        if (agentParticipants.has(caption.participant)) continue;
        const speaker = nameByParticipant.get(caption.participant);
        const kind = classifyAttendeeCaption(caption.text, personName, agentName);
        if (kind) {
          await options.attendeeNotes?.()?.recordNoteItem(
            session.workspace, session.call.id, session.delegation.appointedBy, session.delegation.id,
            { kind, speaker: speaker?.name, text: caption.text, at: caption.endAt ?? caption.startAt },
          ).catch((error) => log(error, "Recording attending agent caption note failed"));
          if (kind === "question") {
            pendingPassOn = { ...(caption.language ? { language: caption.language } : {}) };
            void maybeSpeakOnFloor();
          }
        }
      }
    })();

    const watchFloor = (async () => {
      while (!session.signal.aborted) {
        await maybeSpeakOnFloor();
        await new Promise<void>((resolve) => {
          if (session.signal.aborted) return resolve();
          const timer = setTimeout(() => { session.signal.removeEventListener("abort", done); resolve(); }, 150);
          timer.unref?.();
          function done() { clearTimeout(timer); resolve(); }
          session.signal.addEventListener("abort", done, { once: true });
        });
      }
    })();

    await Promise.all([watchVoices, watchCaptions, watchFloor]);
  }

  return {
    async run(session: CallAgentSession): Promise<void> {
      if (session.delegation.role === "attendee") {
        return runAttendeeLoop(session);
      }
      session.enableLiveVoice?.();
      const activeSpeakers = new Set<string>();
      const voiceStartedAt = new Map<string, number>();
      const lastVoiceEndAt = new Map<string, number>();
      const tracker = new SpeakingTracker();
      const history: Heard[] = [];
      let introduced = false;
      let expectingReply = false;
      let activity = 0;
      let currentTurnAbort: AbortController | undefined;
      let activeTurnStart: number | undefined;
      let interruptible: { turn: AbortController; delay: number } | undefined;
      let interruption: ReturnType<typeof setTimeout> | undefined;
      const awaitingQuiet = new Set<() => void>();
      // RTC ignores short sounds during playback. Give a phrase about to start
      // the same protection without starting it over a person.
      async function waitForQuiet(signal: AbortSignal) {
        while (activeSpeakers.size && !signal.aborted) {
          await new Promise<void>(resolve => {
            const done = () => {
              awaitingQuiet.delete(done);
              signal.removeEventListener("abort", done);
              resolve();
            };
            awaitingQuiet.add(done);
            signal.addEventListener("abort", done, { once: true });
          });
        }
      }
      let pauseTimer: ReturnType<typeof setTimeout> | undefined;
      let pending: { caption: Caption; receivedAt: number } | undefined;
      const unpromptedTurns: number[] = [];
      let floodNoticedHour: number | undefined;
      let budgetStopped = false;

      const isBudgetExhausted = (error: unknown): boolean => {
        if (!isWorkspaceError(error) || error.code !== "rate_limited") return false;
        const detail = error.toBody().detail;
        return typeof detail === "object" && (detail.state === "budget" || detail.state === "agentBudget");
      };

      async function postNotice(acting: ExecutionContext, text: string) {
        const ctx = carryAppointment(acting, { ...acting, requestId: randomUUID() });
        await registry.execute("meet.message.post", { call: session.call.id, text }, ctx, session.signal).catch((error) => {
          if (!session.signal.aborted) log(error, "Posting call agent limit/budget notice failed");
        });
      }

      async function stopForBudget(acting: ExecutionContext) {
        if (budgetStopped) return;
        budgetStopped = true;
        activeTurnStart = undefined;
        session.state("idle");
        await postNotice(acting, "This meeting's agent budget has been reached. Model replies have stopped for this call; captions and host controls continue.");
      }

      // Seed recent captions if this worker took over an existing call.
      const initialRoster = await session.roster().catch(() => [] as ParticipantView[]);
      const nameByParticipant = new Map(initialRoster.map((p) => [p.id, { id: p.user.id, name: p.user.name }]));
      const agentParticipants = new Set(initialRoster.filter((p) => p.kind === "agent").map((p) => p.id));
      agentParticipants.add(session.participant.id);
      for (const past of await session.captionsAfter(0, HISTORY_LIMIT).catch(() => [] as Caption[])) {
        const who = nameByParticipant.get(past.participant) ?? { id: past.participant, name: "Participant" };
        const fromAgent = Boolean(past.byAgent || agentParticipants.has(past.participant));
        history.push({ by: who, text: past.text, ...(fromAgent ? { agent: true } : {}) });
        if (fromAgent && past.participant === session.participant.id) introduced = true;
      }

      // Measure exact `turn` latency when the first audio frame of our spoken answer hits the stream (AGH-300).
      const stopStages = options.voiceSessions?.()?.onStage?.((event) => {
        if (event.call === session.call.id && event.stage === "play" && activeTurnStart !== undefined) {
          session.timed(event.utterance, "turn", Math.max(0, performance.now() - activeTurnStart));
          activeTurnStart = undefined;
        }
      });

      const clearPause = () => {
        if (pauseTimer) { clearTimeout(pauseTimer); pauseTimer = undefined; }
      };

      async function settingsOf(): Promise<{ bargeInMs: number; pauseMs: number; maxShare: number; unpromptedPerHour: number; unpromptedCooldownSeconds: number }> {
        const places = placesOf(session.workspace);
        const [bargeInMs, pauseMs, maxShare, unpromptedPerHour, unpromptedCooldownSeconds] = await Promise.all([
          configuration.value<number>("copilot.callBargeInMs", places),
          configuration.value<number>("copilot.callTurnPauseMs", places),
          configuration.value<number>("copilot.callSpeakingShare", places),
          configuration.value<number>("copilot.callUnpromptedPerHour", places),
          configuration.value<number>("copilot.callUnpromptedCooldownSeconds", places),
        ]);
        return {
          bargeInMs: bargeInMs ?? CALL_AGENT_DEFAULTS.bargeInMs,
          pauseMs: pauseMs ?? CALL_AGENT_DEFAULTS.turnPauseMs,
          maxShare: maxShare ?? CALL_AGENT_DEFAULTS.speakingShare,
          unpromptedPerHour: unpromptedPerHour ?? CALL_AGENT_DEFAULTS.unpromptedPerHour,
          unpromptedCooldownSeconds: unpromptedCooldownSeconds ?? CALL_AGENT_DEFAULTS.unpromptedCooldownSeconds,
        };
      }

      const now = () => options.now?.() ?? Date.now();
      /** Enforces per-call unprompted turn flood & cooldown limits (AGH-032). Returns false when capped. */
      async function admitUnprompted(acting: ExecutionContext, limits: { unpromptedPerHour: number; unpromptedCooldownSeconds: number }, nowMs = now()): Promise<boolean> {
        while (unpromptedTurns.length && unpromptedTurns[0] < nowMs - 3_600_000) unpromptedTurns.shift();
        const last = unpromptedTurns.at(-1);
        if (last !== undefined && limits.unpromptedCooldownSeconds > 0 && nowMs - last < limits.unpromptedCooldownSeconds * 1000) return false;
        if (unpromptedTurns.length >= limits.unpromptedPerHour) {
          const hour = Math.floor(nowMs / 3_600_000);
          if (floodNoticedHour !== hour) {
            floodNoticedHour = hour;
            await postNotice(acting, "Unprompted remarks paused for this hour after reaching the call limit. Address the agent by name if you need a reply.");
          }
          return false;
        }
        return true;
      }

      async function appointmentSettings(acting: ExecutionContext): Promise<CallAgentSettings | undefined> {
        const answer = await registry.execute("meet.agent.get", { call: session.call.id }, acting, session.signal).catch(() => undefined) as { settings?: CallAgentSettings } | undefined;
        return answer?.settings;
      }

      async function resolveHostingSkill(chosenId?: string): Promise<ResolvedRoleSkill | undefined> {
        if (!options.skills?.forRole) return undefined;
        return (await options.skills.forRole(session.workspace, "host", chosenId).catch(() => undefined))
          ?? (await options.skills.forRole(session.workspace, "host").catch(() => undefined));
      }

      async function currentAgendaView(acting: ExecutionContext): Promise<MeetingAgendaView | undefined> {
        return await registry.execute("meet.agenda.get", { call: session.call.id }, acting, session.signal).catch(() => undefined) as MeetingAgendaView | undefined;
      }

      async function currentPresentation(acting: ExecutionContext): Promise<CallPresentation | undefined> {
        const answer = await registry.execute("meet.present.get", { call: session.call.id }, acting, session.signal).catch(() => undefined) as { presentation?: CallPresentation } | undefined;
        return answer?.presentation;
      }

      function presentationSystemContext(presentation: CallPresentation | undefined): string {
        if (!presentation) return "";
        if (presentation.narration?.lecture) {
          return " Answer briefly using only information available to the audience. Lecture controls are handled separately. Do not narrate or change the presentation.";
        }
        const activePage = activePresentationPageId(presentation.file.kind, presentation.view);
        const byAgent = presentation.presenter.kind === "agent" && presentation.presenter.user === session.delegation.agent.id;
        const lines: string[] = [
          `Active presentation: "${presentation.file.name}" (${presentation.file.kind}, file id ${presentation.file.id}), presented by ${byAgent ? "you" : presentation.presenter.name}.`,
          ...(activePage ? [`Current active slide/page id: ${activePage}.`] : []),
          ...(presentation.narration?.active
            ? [`Spoken narration is currently active on page ${presentation.narration.pageNumber ?? activePage ?? "current"}.`]
            : presentation.narration?.pageNumber
              ? [`Last narrated page: ${presentation.narration.pageNumber}${presentation.narration.totalPages ? ` of ${presentation.narration.totalPages}` : ""}${presentation.narration.ended ? ` (${presentation.narration.ended})` : ""}.`]
              : []),
          "Presentation controls: use meet.present.narrate to explain the current slide/page aloud from speaker notes or content (with advance: true to move to the next slide and narrate it, or action: \"stop\" to stop narration), meet.present.view to switch slides or point, and meet.present.stop to end presenting. If you already called meet.present.narrate in this turn, keep any follow-up text brief or empty so you do not repeat the narration. Between slides, pause cleanly to answer participant questions before moving on.",
        ];
        return " " + lines.join(" ");
      }

      function agendaSystemContext(view: MeetingAgendaView | undefined): string {
        if (!view) return "";
        const { agenda, timekeeping, hands, missing } = view;
        if (!agenda.items.length && !agenda.goal && !agenda.parked.length && !hands.length) return "";
        const current = agenda.items.find((item) => item.id === agenda.currentItemId);
        const lines: string[] = [
          `Meeting agenda phase: ${agenda.phase}.`,
          ...(agenda.goal ? [`Goal: ${agenda.goal}.`] : []),
          ...(current ? [`Current item: "${current.title}" (${current.minutes} min, ${timekeeping.remainingSeconds !== undefined ? `${Math.round(timekeeping.remainingSeconds / 60)} min left` : "not started"}${timekeeping.overrun ? ", OVERRUN" : timekeeping.warningReached ? ", time warning" : ""}).`] : []),
          ...(hands.length ? [`Raised hands in order: ${hands.map((h) => `${h.position}. ${h.user.name}`).join(", ")}. Call meet.hand.next to call the next person and lower their hand.`] : []),
          ...(missing.length ? [`Missing invitees: ${missing.map((m) => m.name).join(", ")}.`] : []),
          ...(agenda.parked.length ? [`Parked items (${agenda.parked.length}): ${agenda.parked.map((p) => p.text).join("; ")}.`] : []),
          "Hosting rules: keep unnamed action owners or due dates open (never guess); when someone corrects a decision or due date, update it with meet.agenda.decide and restate it aloud; when the host extends an item (e.g. 'five more'), call meet.agenda.update with extend; never call rtc.call.end without asking the host.",
        ];
        return " " + lines.join(" ");
      }

      async function shouldSpeakByModel(acting: ExecutionContext, text: string, signal: AbortSignal): Promise<boolean> {
        const avail = await models.available(CALL_TURN_USE, acting).catch(() => ({ state: "unavailable" as const }));
        if (avail.state !== "ready") return false;
        try {
          const result = await models.generate({
            use: CALL_TURN_USE,
            priority: "interactive",
            maxOutputTokens: 64,
            temperature: 0,
            signal,
            messages: [
              { role: "system", content: "You decide whether a meeting's AI host should speak right now. Answer JSON {\"speak\": true} only when the speaker asked a question or hosting action is needed; answer {\"speak\": false} when people are conversing with each other." },
              { role: "user", content: text },
            ],
            output: { type: "object", required: ["speak"], additionalProperties: false, properties: { speak: { type: "boolean" } } },
          }, acting);
          const verdict = (result.output ?? (result.text ? JSON.parse(result.text) : undefined)) as { speak?: boolean } | undefined;
          return verdict?.speak === true;
        } catch (error) {
          if (isBudgetExhausted(error)) await stopForBudget(acting);
          return false;
        }
      }

      async function executeTurn(
        caption: Caption,
        receivedAt: number,
        preloadedLimits?: Awaited<ReturnType<typeof settingsOf>>,
      ) {
        if (session.signal.aborted || session.held() || activeSpeakers.size > 0 || budgetStopped) return;
        // Hard invariant (AGH-027, HAT-14): an agent's caption NEVER triggers any agent turn or model call.
        if (caption.byAgent || agentParticipants.has(caption.participant)) return;
        const turnActivity = activity;
        const [roster, acting, limits] = await Promise.all([
          session.roster().catch(() => [] as ParticipantView[]),
          session.acting(),
          preloadedLimits ? Promise.resolve(preloadedLimits) : settingsOf(),
        ]);
        for (const p of roster) {
          nameByParticipant.set(p.id, { id: p.user.id, name: p.user.name });
          if (p.kind === "agent") agentParticipants.add(p.id);
        }
        const speaker = roster.find((p) => p.id === caption.participant);
        if (!speaker || speaker.kind === "agent" || speaker.admission !== "admitted") return;
        // If the utterance is already guaranteed to speak (addressed by name or expectingReply),
        // fetch appointment settings, presentation, agenda, and default hosting skill in one roundtrip (AGH-300).
        const definitelySpeaks = decideTurn({
          agentName: session.delegation.agent.name,
          caption,
          held: session.held(),
          quiet: true,
          expectingReply,
          presenting: false,
          speakingShare: tracker.share(),
          maxSpeakingShare: limits.maxShare,
        }).action === "speak";
        let appt: CallAgentSettings | undefined;
        let presentation: CallPresentation | undefined;
        let agendaView: MeetingAgendaView | undefined;
        let hostingSkill: ResolvedRoleSkill | undefined;
        if (definitelySpeaks) {
          const [loadedAppt, loadedPres, loadedAgenda, defaultSkill] = await Promise.all([
            appointmentSettings(acting),
            currentPresentation(acting),
            currentAgendaView(acting),
            resolveHostingSkill(undefined),
          ]);
          appt = loadedAppt;
          presentation = loadedPres;
          agendaView = loadedAgenda;
          hostingSkill = appt?.skill && appt.skill !== defaultSkill?.id
            ? await resolveHostingSkill(appt.skill)
            : defaultSkill;
        } else {
          [appt, presentation] = await Promise.all([
            appointmentSettings(acting),
            currentPresentation(acting),
          ]);
        }
        const agentPresenting = Boolean(
          presentation &&
          presentation.presenter.kind === "agent" &&
          presentation.presenter.user === session.delegation.agent.id,
        );
        const decision = decideTurn({
          agentName: session.delegation.agent.name,
          caption,
          held: session.held(),
          quiet: Boolean(appt?.quiet),
          expectingReply,
          presenting: agentPresenting,
          speakingShare: tracker.share(),
          maxSpeakingShare: limits.maxShare,
        });
        if (decision.action === "ignore") return;
        const questionText = decision.action === "speak" ? decision.task : decision.text;
        const continueLecture = presentation?.narration?.lecture === "paused" && presentation.narration.ended === "barge_in"
          && lectureQuestion(questionText) && session.listening?.()
          ? options.presentations?.()?.afterQuestion?.(session.workspace, session.call.id, session.delegation.id)
          : undefined;
        const unprompted = decision.action === "ask_model";
        const turnAt = now();
        if (unprompted && !await admitUnprompted(acting, limits, turnAt)) return;

        currentTurnAbort?.abort("replaced");
        const turnAbort = new AbortController();
        currentTurnAbort = turnAbort;
        const turnSignal = AbortSignal.any([session.signal, turnAbort.signal]);
        const turnId = randomUUID();

        if (decision.action === "ask_model" && !continueLecture) {
          const yes = await shouldSpeakByModel(acting, decision.text, turnSignal);
          if (!yes || turnSignal.aborted || session.held() || activeSpeakers.size > 0) return;
        }

        // Only the appointer's microphone instructs the agent to use its host powers (AGH-013, HAT-08).
        const instructs = speaker?.user.id === session.delegation.appointedBy;
        const turnStart = lastVoiceEndAt.get(caption.participant) ?? receivedAt;
        activeTurnStart = turnStart;
        session.timed(turnId, "endpoint", Math.max(0, performance.now() - turnStart));
        session.state("thinking");

        const callRef: ResourceRef = { workspace: session.workspace, type: CALL_RESOURCE, id: session.call.id };
        const seriesId = session.call.origin?.type === "meet.meeting" ? session.call.origin.id : undefined;
        const hostActIds = new Set(
          (options.hostActs?.()?.of("host") ?? [])
            .map((entry) => entry.capability)
            .filter((id) => id !== "meet.agent.say" && !(presentation?.narration?.lecture && id.startsWith("meet.present."))),
        );
        const before = history.slice(0, -1).slice(-HISTORY_LIMIT);
        const said: Heard = {
          by: { id: speaker?.user.id ?? caption.participant, name: speaker?.user.name ?? "Participant" },
          text: caption.text,
        };
        const chosenLanguage = appt?.language ?? caption.language;
        const languageNote = chosenLanguage ? ` Respond in language ${chosenLanguage}.` : "";
        if (!definitelySpeaks) {
          [agendaView, hostingSkill] = await Promise.all([
            currentAgendaView(acting),
            resolveHostingSkill(appt?.skill),
          ]);
        }
        const agendaNote = agendaSystemContext(agendaView);
        const skillNote = hostingSkill ? roleSkillBlock(hostingSkill, appt?.instructions) : "";
        const roleSkillRef = hostingSkill ? { id: hostingSkill.id, name: hostingSkill.name, source: hostingSkill.source } : undefined;
        const presentationNote = presentationSystemContext(presentation);
        // No opening, timekeeping or closing script is needed for a listener's ordinary question.
        const questionOnly = decision.action === "speak" && decision.addressed && !instructs
          && !agendaNote && !presentation && appt && !appt.instructions
          && hostingSkill?.source === "workspace" && hostingSkill.role === "host";

        // `runs.background` resolves the person's Workspace Agent itself and attaches `actor.agent` to every tool call,
        // while `carryAppointment` preserves the AX1 appointment mark on the run's context.
        const runContext = carryAppointment(acting, {
          ...acting,
          actor: { id: acting.actor.id, name: acting.actor.name, kind: "person" },
          requestId: randomUUID(),
        });

        // Each phrase enters the ordinary capability with its own request id.
        // No synthesis or playback is permitted outside the appointment.
        const speechContext = (run: string) => carryAppointment(acting, {
          ...acting, requestId: randomUUID(), correlationId: `copilot.run:${run}`,
        });
        if (turnSignal.aborted || session.held() || activeSpeakers.size) return;
        // Only this participant's turn is eligible. No tools, history or workspace sources accompany it.
        const question = questionOnly && speaker?.admission === "admitted" && introduced && caption.final && !expectingReply
          ? session.takeQuestion?.(caption.id, caption.participant) : undefined;
        if (question && !question.signal.aborted) {
          interruptible = { turn: turnAbort, delay: limits.bargeInMs };
          try {
            const liveSignal = AbortSignal.any([turnSignal, question.signal]);
            const result = await registry.execute("meet.agent.say", {
              call: session.call.id, text: caption.text,
              ...(chosenLanguage ? { language: chosenLanguage } : {}),
              answer: { question: caption.text, askedBy: said.by, status: "answered", citations: [] },
            }, withLiveQuestion(speechContext(turnId), question), liveSignal) as { spokenText?: string; interrupted?: string };
            if (turnSignal.aborted || session.held() || result.interrupted) return;
            expectingReply = /[?\uff1f]$/.test(result.spokenText ?? "");
            activeTurnStart = undefined;
            session.state("listening");
            return;
          } catch (error) {
            if (isBudgetExhausted(error)) { await stopForBudget(acting); return; }
            if (turnSignal.aborted || question.signal.aborted || session.held() || activeSpeakers.size) return;
            // Only a failure before the first packet can enter the ordinary text + speech path.
            if (!isWorkspaceError(error) || error.code !== "unavailable" || error.message !== LIVE_VOICE_FALLBACK) throw error;
          } finally {
            if (interruptible?.turn === turnAbort) interruptible = undefined;
          }
        }
        let streamError: unknown;
        const stream = questionOnly ? spokenReplyStream(turnSignal, async (run, text, prefix) => {
          if (activeSpeakers.size) await waitForQuiet(turnSignal);
          if (turnSignal.aborted || session.held()) {
            turnAbort.abort("interrupted");
            return;
          }
          const played = await registry.execute("meet.agent.say", {
            call: session.call.id, text, ...(chosenLanguage ? { language: chosenLanguage } : {}),
          }, withSpokenPrefix(speechContext(run), prefix), turnSignal) as { interrupted?: string; playedMs?: number };
          if (played.interrupted || !played.playedMs) turnAbort.abort(played.interrupted ?? "silent");
        }, error => {
          if (!turnSignal.aborted) {
            streamError = error;
            turnAbort.abort("speech failed");
          }
        }) : undefined;
        if (turnSignal.aborted || session.held() || activeSpeakers.size) return;
        if (stream || continueLecture) {
          interruptible = { turn: turnAbort, delay: limits.bargeInMs };
          turnSignal.addEventListener("abort", () => {
            if (interruptible?.turn === turnAbort) interruptible = undefined;
          }, { once: true });
        }
        const thinkStart = performance.now();
        let outcome;
        try {
          outcome = await runs.background({
            prompt: "",
            source: { kind: instructs ? "person" : "conversation", resource: callRef },
            use: CALL_HOST_USE,
            beside: true,
            maxTurns: 4,
            started: (runId) => session.started(runId),
            ...(roleSkillRef ? { roleSkill: roleSkillRef } : {}),
            ...(stream ? { spokenQuestion: { language: chosenLanguage, agent: session.delegation.agent, onDelta: stream.push } } : {}),
            systemExtra: [
              spokenReply,
              "Answer the current speaker's last question directly. Use earlier turns only as context. For a simple question, give one short sentence, then stop.",
              "When answering from a source returned by the sources tool, briefly name its title in a few words.",
              "Never fabricate any organization figure, date or decision from general knowledge; when no source answers, say you do not know and offer to note the question as open for the minutes.",
              ...(agendaNote ? [agendaNote.trim()] : []),
              ...(presentationNote ? [presentationNote.trim()] : []),
              ...(languageNote ? [languageNote.trim()] : []),
              ...(skillNote ? [skillNote] : []),
            ].join("\n\n"),
            shared: {
              turn: { place: callRef, before, said, instructs },
              acts: (entry) => hostActIds.has(entry.id) || entry.id === "copilot.place.memory.add",
              ...(seriesId ? { placeMemory: { kind: "meeting_series" as const, id: seriesId } } : {}),
            },
          }, runContext, turnSignal);
        } catch (error) {
          turnAbort.abort("generation failed");
          if (isBudgetExhausted(error)) { await stopForBudget(acting); return; }
          throw error;
        }
        session.timed(turnId, "think", Math.max(0, performance.now() - thinkStart));
        if (stream && outcome.state !== "done") turnAbort.abort("generation stopped");
        const generated = (outcome.said ?? "").trim();
        const parts = await stream?.finish(generated);
        if (stream && !parts && !turnSignal.aborted) turnAbort.abort("answer revised");
        if (isBudgetExhausted(streamError) || (outcome.state === "failed" && outcome.error && /budget/i.test(outcome.error))) {
          await stopForBudget(acting);
          return;
        }

        if (streamError) log(streamError, "Hosting agent could not stream its reply");
        if (stream && activeSpeakers.size) await waitForQuiet(turnSignal);
        if (turnSignal.aborted || session.held() || activeSpeakers.size > 0 || (stream && !parts)) {
          activeTurnStart = undefined;
          return;
        }

        const isZh = Boolean(chosenLanguage?.toLowerCase().startsWith("zh"));
        let reply = generated;
        let sources = outcome.shared?.checked ?? [];
        const audience = outcome.shared?.revision;
        let status: CallAnswerStatus = "answered";
        let citations: CallSourceCitation[] = [];
        let offeredOpenQuestion = false;

        if (outcome.shared?.withheld && (!reply || (!sources.length && WITHHELD_RE.test(reply)))) {
          reply = isZh ? WITHHELD_ZH : WITHHELD_EN;
          sources = [];
          status = "withheld";
        } else if (outcome.sharedPassages?.length) {
          citations = await Promise.all(outcome.sharedPassages.map((passage) => citationFromPassage(passage, options.documents)));
        }
        if (!reply) {
          turnAbort.abort("empty reply");
          activeTurnStart = undefined;
          session.state("listening");
          return;
        }
        if (status === "answered" && !citations.length && UNKNOWN_RE.test(reply)) {
          status = "unknown";
          offeredOpenQuestion = true;
        }
        introduced = true;
        expectingReply = reply.endsWith("?") || reply.endsWith("\uff1f");

        const answerPayload = {
          question: caption.text,
          askedBy: said.by,
          status,
          citations,
          ...(offeredOpenQuestion ? { offeredOpenQuestion: true } : {}),
        };
        const taskId = `copilot.run:${outcome.id}`;
        const sayContext = speechContext(outcome.id);
        try {
          const played = await registry.execute("meet.agent.say", {
            call: session.call.id,
            text: parts?.prefix ? parts.tail : reply,
            ...(sources.length ? { sources } : {}),
            ...(audience ? { audience } : {}),
            ...(chosenLanguage ? { language: chosenLanguage } : {}),
            answer: answerPayload,
          }, withSpokenPrefix(sayContext, parts?.prefix), turnSignal) as { playedMs?: number; interrupted?: string };
          if (continueLecture && outcome.state === "done" && status === "answered" && !expectingReply &&
              !played.interrupted && (played.playedMs ?? 0) > 0) {
            // A second speaker, lost consent or another turn during the quiet window vetoes continuation.
            setTimeout(() => {
              if (activity === turnActivity && currentTurnAbort === turnAbort && !turnSignal.aborted &&
                  !pending && !activeSpeakers.size && !session.held() && session.listening?.()) continueLecture();
            }, limits.pauseMs).unref();
          }
          if (roleSkillRef && options.work) {
            await options.work.record(runContext, {
              capability: "meet.agent.say", effect: "write", outcome: "done",
              source: { kind: instructs ? "person" : "conversation", resource: callRef },
              run: outcome.id, chain: taskId, request: sayContext.requestId,
              skill: roleSkillRef,
            }).catch(() => undefined);
          }
          if (unprompted) unpromptedTurns.push(turnAt);
        } catch (error) {
          if (isBudgetExhausted(error)) { await stopForBudget(acting); return; }
          // If an unauthorized participant joined right before speaking, withhold cleanly without leaking sources (AGH-011, HAT-05).
          if (!turnSignal.aborted && sources.length > 0 && isWorkspaceError(error) && error.code === "forbidden") {
            const withheldReply = isZh ? WITHHELD_ZH : WITHHELD_EN;
            const fallbackContext = carryAppointment(acting, { ...acting, requestId: randomUUID(), correlationId: taskId });
            await registry.execute("meet.agent.say", {
              call: session.call.id,
              text: withheldReply,
              ...(chosenLanguage ? { language: chosenLanguage } : {}),
              answer: { question: caption.text, askedBy: said.by, status: "withheld", citations: [] },
            }, fallbackContext, turnSignal).catch((fallbackError) => {
              log(fallbackError, "Hosting agent failed to speak withheld notice");
              session.state("listening");
            });
            return;
          }
          activeTurnStart = undefined;
          if (!turnSignal.aborted) {
            log(error, "Hosting agent failed to speak its reply");
            session.state("listening");
          }
        } finally {
          if (interruptible?.turn === turnAbort) interruptible = undefined;
        }
      }

      async function scheduleTurn() {
        clearPause();
        const item = pending;
        if (!item || activeSpeakers.size > 0 || session.signal.aborted || session.held()) return;
        const limits = await settingsOf();
        const { pauseMs } = limits;
        if (pending !== item || activeSpeakers.size > 0 || session.signal.aborted) return;
        const endedAt = lastVoiceEndAt.get(item.caption.participant);
        // Pause and recognition overlap from when the speaker stopped talking (AGH-300).
        const remaining = endedAt !== undefined ? Math.max(0, pauseMs - (performance.now() - endedAt)) : pauseMs;
        const run = () => {
          pauseTimer = undefined;
          if (pending !== item || activeSpeakers.size > 0 || session.signal.aborted) return;
          pending = undefined;
          void executeTurn(item.caption, item.receivedAt, limits).catch((error) => {
            if (!session.signal.aborted) log(error, "Running a call agent turn failed");
          });
        };
        if (remaining <= 0) run();
        else { pauseTimer = setTimeout(run, remaining); pauseTimer.unref?.(); }
      }

      const watchVoices = (async () => {
        for await (const event of session.voices()) {
          if (session.signal.aborted) break;
          // Ignore any voice event attributed to an agent participant (AGH-026, AGH-027).
          if (agentParticipants.has(event.participant)) continue;
          if (event.speaking) {
            activity++;
            activeSpeakers.add(event.participant);
            voiceStartedAt.set(event.participant, performance.now());
            clearPause();
            // RTC handles active playout. Also cancel an outstanding model, a
            // pending synthesis or a gap between utterances on sustained speech.
            const current = interruptible;
            if (current && !interruption) {
              interruption = setTimeout(() => {
                interruption = undefined;
                if (activeSpeakers.size && current.turn === currentTurnAbort) current.turn.abort("voice");
              }, current.delay);
              interruption.unref?.();
            }
          } else {
            activeSpeakers.delete(event.participant);
            const nowPerf = performance.now();
            const started = voiceStartedAt.get(event.participant);
            voiceStartedAt.delete(event.participant);
            if (started !== undefined) tracker.recordHuman(Math.max(0, nowPerf - started));
            lastVoiceEndAt.set(event.participant, nowPerf);
            if (!activeSpeakers.size) {
              clearTimeout(interruption);
              interruption = undefined;
              for (const resume of awaitingQuiet) resume();
              if (pending) void scheduleTurn();
            }
          }
        }
      })();

      const watchSpoken = (async () => {
        for await (const spoken of session.spoken()) {
          if (session.signal.aborted) break;
          tracker.recordAgent(spoken.playedMs);
          if (spoken.interrupted === "voice" || spoken.interrupted === "held" || spoken.interrupted === "stopped") {
            currentTurnAbort?.abort(spoken.interrupted);
            activeTurnStart = undefined;
          }
        }
      })();

      async function executePromptTurn(item: { id: string; prompt: string; kind?: "agenda" | "instruct"; instructs?: boolean }) {
        // Wait while any human participant is actively speaking so the agent takes turns politely (AGH-123).
        while (activeSpeakers.size > 0 && !session.signal.aborted && !session.held()) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 100);
            timer.unref?.();
            session.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
          });
        }
        if (session.signal.aborted || session.held() || budgetStopped) return;
        const acting = await session.acting();
        const limits = await settingsOf();
        const appt = await appointmentSettings(acting);
        if (appt?.quiet && item.kind !== "instruct") return;
        const turnAt = now();
        if (item.kind !== "instruct" && !await admitUnprompted(acting, limits, turnAt)) return;

        currentTurnAbort?.abort("replaced");
        const turnAbort = new AbortController();
        currentTurnAbort = turnAbort;
        const turnSignal = AbortSignal.any([session.signal, turnAbort.signal]);
        session.state("thinking");

        const callRef: ResourceRef = { workspace: session.workspace, type: CALL_RESOURCE, id: session.call.id };
        const hostActIds = new Set(
          (options.hostActs?.()?.of("host") ?? [])
            .map((entry) => entry.capability)
            .filter((id) => id !== "meet.agent.say"),
        );
        const agendaView = await currentAgendaView(acting);
        const agendaNote = agendaSystemContext(agendaView);
        const hostingSkill = await resolveHostingSkill(appt?.skill);
        const skillNote = hostingSkill ? roleSkillBlock(hostingSkill, appt?.instructions) : "";
        const roleSkillRef = hostingSkill ? { id: hostingSkill.id, name: hostingSkill.name, source: hostingSkill.source } : undefined;
        const chosenLanguage = appt?.language;
        const languageNote = chosenLanguage ? ` Respond in language ${chosenLanguage}.` : "";
        const runContext = carryAppointment(acting, {
          ...acting,
          actor: { id: acting.actor.id, name: acting.actor.name, kind: "person" },
          requestId: randomUUID(),
        });

        let outcome;
        try {
          outcome = await runs.background({
            prompt: "",
            source: { kind: "person", resource: callRef },
            use: CALL_HOST_USE,
            beside: true,
            maxTurns: 4,
            started: (runId) => session.started(runId),
            ...(roleSkillRef ? { roleSkill: roleSkillRef } : {}),
            systemExtra: [
              spokenReply,
              `You are hosting a live meeting by its agenda. Keep replies concise and conversational.${agendaNote}${languageNote}`,
              ...(skillNote ? [skillNote] : []),
            ].join("\n\n"),
            shared: {
              turn: {
                place: callRef,
                before: history.slice(-HISTORY_LIMIT),
                said: { by: { id: item.kind === "instruct" ? session.delegation.appointedBy : "meet.agenda", name: item.kind === "instruct" ? acting.actor.name : "Meeting agenda" }, text: item.prompt },
                instructs: item.instructs ?? true,
              },
              acts: (entry) => hostActIds.has(entry.id) || entry.id === "copilot.place.memory.add",
            },
          }, runContext, turnSignal);
        } catch (error) {
          if (isBudgetExhausted(error)) { await stopForBudget(acting); return; }
          throw error;
        }
        if (outcome.state === "failed" && outcome.error && /budget/i.test(outcome.error)) {
          await stopForBudget(acting);
          return;
        }

        if (turnSignal.aborted || session.held() || activeSpeakers.size > 0) return;

        let reply = (outcome.said ?? "").trim();
        let sources = outcome.shared?.checked ?? [];
        const audience = outcome.shared?.revision;
        if (outcome.shared?.withheld && !reply) {
          reply = chosenLanguage?.toLowerCase().startsWith("zh") ? WITHHELD_ZH : WITHHELD_EN;
          sources = [];
        }
        if (!reply) {
          session.state("listening");
          return;
        }
        introduced = true;
        expectingReply = reply.endsWith("?") || reply.endsWith("\uff1f");

        const taskId = `copilot.run:${outcome.id}`;
        const sayContext = carryAppointment(acting, { ...acting, requestId: randomUUID(), correlationId: taskId });
        try {
          await registry.execute("meet.agent.say", {
            call: session.call.id,
            text: reply,
            ...(sources.length ? { sources } : {}),
            ...(audience ? { audience } : {}),
            ...(chosenLanguage ? { language: chosenLanguage } : {}),
          }, sayContext, turnSignal);
          if (roleSkillRef && options.work) {
            await options.work.record(runContext, {
              capability: "meet.agent.say", effect: "write", outcome: "done",
              source: { kind: "person", resource: callRef },
              run: outcome.id, chain: taskId, request: sayContext.requestId,
              skill: roleSkillRef,
            }).catch(() => undefined);
          }
          if (item.kind !== "instruct") unpromptedTurns.push(turnAt);
        } catch (error) {
          if (isBudgetExhausted(error)) { await stopForBudget(acting); return; }
          if (!turnSignal.aborted) {
            log(error, "Hosting agent failed to speak agenda prompt reply");
            session.state("listening");
          }
        }
      }

      async function trackOffTopic(caption: Caption) {
        if (session.signal.aborted || session.held()) return;
        const acting = await session.acting().catch(() => undefined);
        if (!acting) return;
        const view = await currentAgendaView(acting);
        if (!view?.agenda || view.agenda.phase !== "active") return;
        const current = view.agenda.items.find((item) => item.id === view.agenda.currentItemId && item.status === "current");
        if (!current) return;
        const off = isUtteranceOffTopic(caption.text, current, view.agenda.goal);
        if (off && view.agenda.offTopicSince === undefined) {
          const updateCtx = carryAppointment(acting, { ...acting, requestId: randomUUID() });
          await registry.execute("meet.agenda.update", { call: session.call.id, offTopic: true }, updateCtx, session.signal).catch(() => undefined);
        } else if (!off && view.agenda.offTopicSince !== undefined) {
          const updateCtx = carryAppointment(acting, { ...acting, requestId: randomUUID() });
          await registry.execute("meet.agenda.update", { call: session.call.id, offTopic: false }, updateCtx, session.signal).catch(() => undefined);
        }
      }

      const watchPrompts = (async () => {
        const sources = options.voiceSessions?.()?.prompts() ?? [];
        await Promise.all(sources.map(async (source) => {
          try {
            for await (const item of source.prompts(session, session.signal)) {
              if (session.signal.aborted) break;
              await executePromptTurn(item).catch((error) => {
                if (!session.signal.aborted) log(error, `Running prompt from ${source.name} failed`);
              });
            }
          } catch (error) {
            if (!session.signal.aborted) log(error, `Call prompt source ${source.name} failed`);
          }
        }));
      })();

      /**
       * Handles deterministic spoken host commands (Take over, Resume, Stop) and spoken confirmation answers
       * (Yes/No) verified strictly against the speaker's track identity in the call roster (AGH-171, AGH-175, AGH-302).
       * Returns true when the utterance was handled as a host command or confirmation so it does not trigger an LLM turn.
       */
      async function handleSpokenHostCommand(caption: Caption): Promise<boolean> {
        const command = parseSpokenHostCommand(caption.text, session.delegation.agent.name);
        if (!command) return false;
        const roster = await session.roster().catch(() => [] as ParticipantView[]);
        for (const p of roster) nameByParticipant.set(p.id, { id: p.user.id, name: p.user.name });
        const speaker = roster.find((p) => p.id === caption.participant);
        if (!speaker || speaker.kind === "agent" || speaker.admission !== "admitted") return false;
        const isAppointer = speaker.user.id === session.delegation.appointedBy;
        const isHostOrCohost = isAppointer || hosts(speaker.role);
        const personContext: ExecutionContext = {
          workspace: session.workspace,
          actor: { id: speaker.user.id, name: speaker.user.name, kind: "person" },
          scopes: ["read", "write"],
          channel: "page",
          requestId: randomUUID(),
        };
        if (command === "lecture" || command === "pauseLecture" || command === "resumeLecture" || command === "stopLecture") {
          // Never let an unauthorized control fall through to a tool-using model.
          if (!isAppointer || session.held() || !session.listening?.()) return true;
          clearPause();
          pending = undefined;
          currentTurnAbort?.abort("lecture");
          activeTurnStart = undefined;
          const action = { lecture: "lecture", pauseLecture: "pause", resumeLecture: "resume", stopLecture: "stop" }[command];
          await registry.execute("meet.present.narrate", { call: session.call.id, action }, personContext, session.signal).catch(error => {
            if (!session.signal.aborted) log(error, "Spoken lecture control failed");
          });
          return true;
        }
        if (command === "hold") {
          if (!isHostOrCohost) return false;
          clearPause();
          pending = undefined;
          currentTurnAbort?.abort("held");
          activeTurnStart = undefined;
          await registry.execute("meet.agent.hold", { call: session.call.id }, personContext, session.signal).catch((error) => {
            if (!session.signal.aborted) log(error, "Spoken hold command failed");
          });
          return true;
        }
        if (command === "resume") {
          if (!isAppointer || !session.held()) return false;
          await registry.execute("meet.agent.resume", { call: session.call.id }, personContext, session.signal).catch((error) => {
            if (!session.signal.aborted) log(error, "Spoken resume command failed");
          });
          return true;
        }
        if (command === "stop") {
          if (!isHostOrCohost) return false;
          clearPause();
          pending = undefined;
          currentTurnAbort?.abort("stopped");
          activeTurnStart = undefined;
          await registry.execute("meet.agent.stop", { call: session.call.id }, personContext, session.signal).catch((error) => {
            if (!session.signal.aborted) log(error, "Spoken stop command failed");
          });
          return true;
        }
        if ((command === "approve" || command === "decline") && isAppointer && !session.held()) {
          const info = await registry.execute("meet.agent.get", { call: session.call.id }, personContext, session.signal).catch(() => undefined) as { pending?: CallPendingConfirmation[] } | undefined;
          const pendingList = info?.pending ?? [];
          // Only answer unambiguously when exactly one confirmation awaits the appointer (AGH-171).
          if (pendingList.length !== 1) return false;
          const waiting = pendingList[0]!;
          clearPause();
          pending = undefined;
          await registry.execute("workspace.request.decide", {
            id: waiting.id,
            decision: command === "approve" ? "approve" : "decline",
          }, personContext, session.signal).catch((error) => {
            if (!session.signal.aborted) log(error, "Spoken confirmation decision failed");
          });
          return true;
        }
        return false;
      }
      const watchCaptions = (async () => {
        for await (const caption of session.captions()) {
          if (session.signal.aborted) break;
          if (!caption.final) continue;
          if (!caption.byAgent && !agentParticipants.has(caption.participant)) {
            activity++;
            // Selection belongs to the speaker's own picker. Never give the model a file request as a host act.
            if (lectureFileTitle(addressedTask(session.delegation.agent.name, caption.text) ?? "")) continue;
          }
          const who = nameByParticipant.get(caption.participant) ?? { id: caption.participant, name: "Participant" };
          const fromAgent = Boolean(caption.byAgent || agentParticipants.has(caption.participant));
          history.push({ by: who, text: caption.text, ...(fromAgent ? { agent: true } : {}) });
          if (history.length > HISTORY_LIMIT) history.shift();
          // Hard invariant (AGH-027, HAT-14): ignore any caption from this or any other agent.
          if (fromAgent) {
            if (caption.participant === session.participant.id) introduced = true;
            continue;
          }
          // Spoken host commands and confirmations run immediately without waiting for pause or LLM (AGH-171, AGH-175, AGH-302).
          if (await handleSpokenHostCommand(caption)) continue;
          void trackOffTopic(caption).catch(() => undefined);
          pending = { caption, receivedAt: performance.now() };
          if (activeSpeakers.size === 0) void scheduleTurn();
        }
      })();

      // Recurring meeting opening recall (AX3; AGH-016, HAT-09): when a meeting series already has remembered
      // decisions or open items and the hosting agent has not yet opened this call, recall them aloud once.
      const openingRecall = (async () => {
        const seriesId = session.call.origin?.type === "meet.meeting" ? session.call.origin.id : undefined;
        if (!seriesId || !options.placeMemory || introduced || session.held() || session.signal.aborted) return;
        const recalled = await options.placeMemory.recall(session.workspace, "meeting_series", seriesId).catch(() => []);
        if (!recalled.length || introduced || session.held() || session.signal.aborted || activeSpeakers.size > 0) return;
        const acting = await session.acting().catch(() => undefined);
        if (!acting || session.signal.aborted || session.held()) return;
        const appt = await appointmentSettings(acting);
        if (appt?.quiet || session.signal.aborted || session.held() || activeSpeakers.size > 0) return;

        const turnAbort = new AbortController();
        currentTurnAbort = turnAbort;
        const turnSignal = AbortSignal.any([session.signal, turnAbort.signal]);
        const callRef: ResourceRef = { workspace: session.workspace, type: CALL_RESOURCE, id: session.call.id };
        const chosenLanguage = appt?.language;
        const languageNote = chosenLanguage ? ` Respond in language ${chosenLanguage}.` : "";
        const runContext = carryAppointment(acting, {
          ...acting,
          actor: { id: acting.actor.id, name: acting.actor.name, kind: "person" },
          requestId: randomUUID(),
        });

        session.state("thinking");
        let reply = "";
        const hostAvailable = await models.available(CALL_HOST_USE, acting).catch(() => ({ state: "unavailable" as const }));
        if (hostAvailable.state === "ready") {
          const outcome = await runs.background({
            prompt: "",
            source: { kind: "conversation", resource: callRef },
            use: CALL_HOST_USE,
            beside: true,
            maxTurns: 2,
            started: (runId) => session.started(runId),
            systemExtra: `${spokenReply} You are opening a recurring meeting aloud. Briefly welcome everyone and recall the last decisions, open action items and parked items from <place-memory> for this meeting series. Use only <place-memory> and never personal memory.${languageNote}`,
            shared: {
              turn: {
                place: callRef,
                said: { by: { id: session.delegation.appointedBy, name: acting.actor.name }, text: "Open this meeting occurrence and recall last time's decisions and open action items." },
                instructs: false,
              },
              placeMemory: { kind: "meeting_series", id: seriesId },
            },
          }, runContext, turnSignal).catch(() => undefined);
          reply = (outcome?.said ?? "").trim();
        }
        if (!reply) {
          reply = options.placeMemory.openingRecap(recalled, chosenLanguage) ?? "";
        }
        if (!reply || turnSignal.aborted || session.held() || activeSpeakers.size > 0 || introduced) return;
        introduced = true;
        const sayContext = carryAppointment(acting, { ...acting, requestId: randomUUID() });
        try {
          await registry.execute("meet.agent.say", {
            call: session.call.id,
            text: reply,
            ...(chosenLanguage ? { language: chosenLanguage } : {}),
          }, sayContext, turnSignal);
        } catch (error) {
          if (!turnSignal.aborted) {
            log(error, "Hosting agent failed to speak its opening recall");
            session.state("listening");
          }
        }
      })();

      try {
        await Promise.all([openingRecall, watchVoices, watchSpoken, watchCaptions, watchPrompts]);
      } finally {
        clearPause();
        clearTimeout(interruption);
        currentTurnAbort?.abort("ended");
        stopStages?.();
      }
    },
  };
}
