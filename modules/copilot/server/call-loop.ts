import { randomUUID } from "node:crypto";
import { CALL_RESOURCE, hosts, type ParticipantView } from "@open-workspace/core/call";
import { isUtteranceOffTopic, type MeetingAgendaView } from "@open-workspace/core/call-agenda";
import { CALL_AGENT_DEFAULTS, type CallAgentSettings, type CallAnswerStatus, type CallPendingConfirmation, type CallSourceCitation, type Caption } from "@open-workspace/core/call-agent";
import { activePresentationPageId, type CallPresentation } from "@open-workspace/core/call-presentation";
import type { ConfigScope } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";
import { carryAppointment, type HostActs } from "@open-workspace/server-core/agent-delegations";
import type { CallAgentLoop, CallAgentSession, CallVoiceSessions } from "@open-workspace/server-core/call-agents";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import type { Documents } from "@open-workspace/server-core/documents";
import type { ModelService } from "@open-workspace/server-core/models";
import { citationFromPassage } from "./call-answers.ts";
import { decideTurn, introduceFirstSpeech, parseSpokenHostCommand, SpeakingTracker } from "./call-turn.ts";
import type { createRuns } from "./runs.ts";
import type { Heard } from "./shared-place.ts";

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
  voiceSessions?(): CallVoiceSessions | undefined;
  hostActs?(): HostActs | undefined;
  log(error: unknown, message: string): void;
}

export function callAgentLoop(options: CallLoopOptions): CallAgentLoop {
  const { runs, registry, models, configuration, log } = options;

  return {
    async run(session: CallAgentSession): Promise<void> {
      const activeSpeakers = new Set<string>();
      const voiceStartedAt = new Map<string, number>();
      const lastVoiceEndAt = new Map<string, number>();
      const tracker = new SpeakingTracker();
      const history: Heard[] = [];
      let introduced = false;
      let expectingReply = false;
      let currentTurnAbort: AbortController | undefined;
      let activeTurnStart: number | undefined;
      let pauseTimer: ReturnType<typeof setTimeout> | undefined;
      let pending: { caption: Caption; receivedAt: number } | undefined;

      // Seed recent captions if this worker took over an existing call.
      const initialRoster = await session.roster().catch(() => [] as ParticipantView[]);
      const nameByParticipant = new Map(initialRoster.map((p) => [p.id, { id: p.user.id, name: p.user.name }]));
      for (const past of await session.captionsAfter(0, HISTORY_LIMIT).catch(() => [] as Caption[])) {
        const who = nameByParticipant.get(past.participant) ?? { id: past.participant, name: "Participant" };
        history.push({ by: who, text: past.text, ...(past.byAgent ? { agent: true } : {}) });
        if (past.byAgent && past.participant === session.participant.id) introduced = true;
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

      async function settingsOf(): Promise<{ pauseMs: number; maxShare: number }> {
        const places = placesOf(session.workspace);
        const pauseMs = await configuration.value<number>("copilot.callTurnPauseMs", places) ?? CALL_AGENT_DEFAULTS.turnPauseMs;
        const maxShare = await configuration.value<number>("copilot.callSpeakingShare", places) ?? CALL_AGENT_DEFAULTS.speakingShare;
        return { pauseMs, maxShare };
      }

      async function appointmentSettings(acting: ExecutionContext): Promise<CallAgentSettings | undefined> {
        const answer = await registry.execute("meet.agent.get", { call: session.call.id }, acting, session.signal).catch(() => undefined) as { settings?: CallAgentSettings } | undefined;
        return answer?.settings;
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
        } catch {
          return false;
        }
      }

      async function executeTurn(caption: Caption, receivedAt: number) {
        if (session.signal.aborted || session.held() || activeSpeakers.size > 0) return;
        const acting = await session.acting();
        const { maxShare } = await settingsOf();
        const [appt, presentation] = await Promise.all([
          appointmentSettings(acting),
          currentPresentation(acting),
        ]);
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
          maxSpeakingShare: maxShare,
        });
        if (decision.action === "ignore") return;

        currentTurnAbort?.abort("replaced");
        const turnAbort = new AbortController();
        currentTurnAbort = turnAbort;
        const turnSignal = AbortSignal.any([session.signal, turnAbort.signal]);
        const turnId = randomUUID();

        if (decision.action === "ask_model") {
          const yes = await shouldSpeakByModel(acting, decision.text, turnSignal);
          if (!yes || turnSignal.aborted || session.held() || activeSpeakers.size > 0) return;
        }

        const roster = await session.roster().catch(() => [] as ParticipantView[]);
        for (const p of roster) nameByParticipant.set(p.id, { id: p.user.id, name: p.user.name });
        const speaker = roster.find((p) => p.id === caption.participant);
        // Only the appointer's microphone instructs the agent to use its host powers (AGH-013, HAT-08).
        const instructs = speaker?.user.id === session.delegation.appointedBy;
        const turnStart = lastVoiceEndAt.get(caption.participant) ?? receivedAt;
        activeTurnStart = turnStart;
        session.timed(turnId, "endpoint", Math.max(0, performance.now() - turnStart));
        session.state("thinking");

        const callRef: ResourceRef = { workspace: session.workspace, type: CALL_RESOURCE, id: session.call.id };
        const hostActIds = new Set(
          (options.hostActs?.()?.of("host") ?? [])
            .map((entry) => entry.capability)
            .filter((id) => id !== "meet.agent.say"),
        );
        const before = history.slice(0, -1).slice(-HISTORY_LIMIT);
        const said: Heard = {
          by: { id: speaker?.user.id ?? caption.participant, name: speaker?.user.name ?? "Participant" },
          text: caption.text,
        };
        const chosenLanguage = appt?.language ?? caption.language;
        const languageNote = chosenLanguage ? ` Respond in language ${chosenLanguage}.` : "";
        const agendaView = await currentAgendaView(acting);
        const agendaNote = agendaSystemContext(agendaView);
        const presentationNote = presentationSystemContext(presentation);

        // `runs.background` resolves the person's Workspace Agent itself and attaches `actor.agent` to every tool call,
        // while `carryAppointment` preserves the AX1 appointment mark on the run's context.
        const runContext = carryAppointment(acting, {
          ...acting,
          actor: { id: acting.actor.id, name: acting.actor.name, kind: "person" },
          requestId: randomUUID(),
        });

        const thinkStart = performance.now();
        const outcome = await runs.background({
          prompt: "",
          source: { kind: instructs ? "person" : "conversation", resource: callRef },
          use: CALL_HOST_USE,
          beside: true,
          maxTurns: 4,
          started: (runId) => session.started(runId),
          systemExtra: [
            "You are speaking aloud in a live meeting. Keep replies concise and conversational.",
            "When answering from a source returned by the sources tool, briefly name its title in a few words.",
            "Never fabricate any organization figure, date or decision from general knowledge; when no source answers, say you do not know and offer to note the question as open for the minutes.",
            ...(agendaNote ? [agendaNote.trim()] : []),
            ...(presentationNote ? [presentationNote.trim()] : []),
            ...(languageNote ? [languageNote.trim()] : []),
          ].join(" "),
          shared: {
            turn: { place: callRef, before, said, instructs },
            acts: (entry) => hostActIds.has(entry.id),
          },
        }, runContext, turnSignal);
        session.timed(turnId, "think", Math.max(0, performance.now() - thinkStart));

        if (turnSignal.aborted || session.held() || activeSpeakers.size > 0) {
          activeTurnStart = undefined;
          return;
        }

        const isZh = Boolean(chosenLanguage?.toLowerCase().startsWith("zh"));
        let reply = (outcome.said ?? "").trim();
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
          activeTurnStart = undefined;
          session.state("listening");
          return;
        }
        if (status === "answered" && !citations.length && UNKNOWN_RE.test(reply)) {
          status = "unknown";
          offeredOpenQuestion = true;
        }
        if (!introduced) {
          reply = introduceFirstSpeech(reply, {
            agentName: session.delegation.agent.name,
            ownerName: acting.actor.name,
            ...(chosenLanguage ? { language: chosenLanguage } : {}),
          });
          introduced = true;
        }
        expectingReply = reply.endsWith("?") || reply.endsWith("\uff1f");

        const answerPayload = {
          question: caption.text,
          askedBy: said.by,
          status,
          citations,
          ...(offeredOpenQuestion ? { offeredOpenQuestion: true } : {}),
        };
        const sayContext = carryAppointment(acting, { ...acting, requestId: randomUUID(), correlationId: outcome.id });
        try {
          await registry.execute("meet.agent.say", {
            call: session.call.id,
            text: reply,
            ...(sources.length ? { sources } : {}),
            ...(audience ? { audience } : {}),
            ...(chosenLanguage ? { language: chosenLanguage } : {}),
            answer: answerPayload,
          }, sayContext, turnSignal);
        } catch (error) {
          // If an unauthorized participant joined right before speaking, withhold cleanly without leaking sources (AGH-011, HAT-05).
          if (!turnSignal.aborted && sources.length > 0 && isWorkspaceError(error) && error.code === "forbidden") {
            const withheldReply = isZh ? WITHHELD_ZH : WITHHELD_EN;
            await registry.execute("meet.agent.say", {
              call: session.call.id,
              text: withheldReply,
              ...(chosenLanguage ? { language: chosenLanguage } : {}),
              answer: { question: caption.text, askedBy: said.by, status: "withheld", citations: [] },
            }, carryAppointment(acting, { ...acting, requestId: randomUUID(), correlationId: outcome.id }), turnSignal).catch((fallbackError) => {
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
        }
      }

      async function scheduleTurn() {
        clearPause();
        const item = pending;
        if (!item || activeSpeakers.size > 0 || session.signal.aborted || session.held()) return;
        const { pauseMs } = await settingsOf();
        if (pending !== item || activeSpeakers.size > 0 || session.signal.aborted) return;
        const endedAt = lastVoiceEndAt.get(item.caption.participant);
        // Pause and recognition overlap from when the speaker stopped talking (AGH-300).
        const remaining = endedAt !== undefined ? Math.max(0, pauseMs - (performance.now() - endedAt)) : pauseMs;
        const run = () => {
          pauseTimer = undefined;
          if (pending !== item || activeSpeakers.size > 0 || session.signal.aborted) return;
          pending = undefined;
          void executeTurn(item.caption, item.receivedAt).catch((error) => {
            if (!session.signal.aborted) log(error, "Running a call agent turn failed");
          });
        };
        if (remaining <= 0) run();
        else { pauseTimer = setTimeout(run, remaining); pauseTimer.unref?.(); }
      }

      const watchVoices = (async () => {
        for await (const event of session.voices()) {
          if (session.signal.aborted) break;
          if (event.speaking) {
            activeSpeakers.add(event.participant);
            voiceStartedAt.set(event.participant, performance.now());
            clearPause();
          } else {
            activeSpeakers.delete(event.participant);
            const nowPerf = performance.now();
            const started = voiceStartedAt.get(event.participant);
            voiceStartedAt.delete(event.participant);
            if (started !== undefined) tracker.recordHuman(Math.max(0, nowPerf - started));
            lastVoiceEndAt.set(event.participant, nowPerf);
            if (activeSpeakers.size === 0 && pending) void scheduleTurn();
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
        if (session.signal.aborted || session.held()) return;
        const acting = await session.acting();
        const appt = await appointmentSettings(acting);
        if (appt?.quiet && item.kind !== "instruct") return;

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
        const chosenLanguage = appt?.language;
        const languageNote = chosenLanguage ? ` Respond in language ${chosenLanguage}.` : "";
        const runContext = carryAppointment(acting, {
          ...acting,
          actor: { id: acting.actor.id, name: acting.actor.name, kind: "person" },
          requestId: randomUUID(),
        });

        const outcome = await runs.background({
          prompt: "",
          source: { kind: "person", resource: callRef },
          use: CALL_HOST_USE,
          beside: true,
          maxTurns: 4,
          started: (runId) => session.started(runId),
          systemExtra: `You are hosting a live meeting by its agenda. Keep replies concise and conversational.${agendaNote}${languageNote}`,
          shared: {
            turn: {
              place: callRef,
              before: history.slice(-HISTORY_LIMIT),
              said: { by: { id: item.kind === "instruct" ? session.delegation.appointedBy : "meet.agenda", name: item.kind === "instruct" ? acting.actor.name : "Meeting agenda" }, text: item.prompt },
              instructs: item.instructs ?? true,
            },
            acts: (entry) => hostActIds.has(entry.id),
          },
        }, runContext, turnSignal);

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
        if (!introduced) {
          reply = introduceFirstSpeech(reply, {
            agentName: session.delegation.agent.name,
            ownerName: acting.actor.name,
            ...(chosenLanguage ? { language: chosenLanguage } : {}),
          });
          introduced = true;
        }
        expectingReply = reply.endsWith("?") || reply.endsWith("\uff1f");

        const sayContext = carryAppointment(acting, { ...acting, requestId: randomUUID(), correlationId: outcome.id });
        try {
          await registry.execute("meet.agent.say", {
            call: session.call.id,
            text: reply,
            ...(sources.length ? { sources } : {}),
            ...(audience ? { audience } : {}),
            ...(chosenLanguage ? { language: chosenLanguage } : {}),
          }, sayContext, turnSignal);
        } catch (error) {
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
          const who = nameByParticipant.get(caption.participant) ?? { id: caption.participant, name: "Participant" };
          history.push({ by: who, text: caption.text, ...(caption.byAgent ? { agent: true } : {}) });
          if (history.length > HISTORY_LIMIT) history.shift();
          if (caption.byAgent) {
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

      try {
        await Promise.all([watchVoices, watchSpoken, watchCaptions, watchPrompts]);
      } finally {
        clearPause();
        currentTurnAbort?.abort("ended");
        stopStages?.();
      }
    },
  };
}
