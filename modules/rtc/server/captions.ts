import { namesAgent } from "@open-workspace/core/agent-delegation";
import { CAPTION_LIMITS, captionsSince, type Caption, type CaptionTranslation } from "@open-workspace/core/call-agent";
import type { CallTranslationPreference } from "@open-workspace/core/call-translation";
import { callOver } from "@open-workspace/core/call";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Bus } from "@open-workspace/server-core/bus";
import type { CaptionPreferenceRecord, CaptionRecord, RtcRepository } from "./repository.ts";

/*
 * Captions (MA2; AGH-112, AGH-113; docs/design/agent-host.md, section 7). A person turns them on for their own devices
 * in a call they are admitted to, and nobody else is told. While anyone reads them, or an agent hears the room, the
 * call's voice session hears its tracks; once nobody does, it hears nothing more.
 *
 * - A caption is a live message, never an event: it is sent to the signaling sessions of those who read captions,
 *   on the bus between machines, and is in no outbox, no audit and no flow (AGH-046). The bus may lose one: a final
 *   caption is a row while the call runs, which a client reads again on a gap (`meet.captions.list`).
 * - A final caption is kept with its place in the call, under the fence of the holding that made it: a holder that
 *   was replaced keeps nothing. Everything is forgotten when the call ends (AGH-114).
 * - Nobody is given what was said before they were admitted (AGH-011): the list starts at their admission.
 */

/** The bus channel captions and changes of who reads them travel on. Each message names its organization and call. */
export const CAPTIONS_CHANNEL = "rtc.captions";
type CaptionsMessage =
  | { type: "caption"; workspace: string; call: string; caption: Caption }
  | { type: "readers"; workspace: string; call: string }
  | { type: "sources"; workspace: string; call: string; answer: string; at: number };

const DEFAULT_PAGE = 50;

export interface CaptionsOptions {
  repository: RtcRepository;
  /** The bus between machines; without one, captions reach this process's sessions alone. */
  bus?: Pick<Bus, "publish" | "subscribe">;
  /** Whether the call may begin to be heard now for this caller, refused with the reason where not (AGH-304). */
  admit(context: ExecutionContext, call: string): Promise<void>;
  /** Whether the call is heard now, by readers or an agent: turning captions on there needs no admission. */
  heard(store: RtcRepository, workspace: string, call: string): Promise<boolean>;
  /** Asks for the call's voice session, once a reader was committed: a worker holds it within a renewal. */
  wake(workspace: string, call: string): Promise<void>;
  now?: () => number;
  log(error: unknown, message: string): void;
}

export function createCaptions({ repository, bus, admit, heard, wake, now = Date.now, log }: CaptionsOptions) {
  const listeners = new Set<(message: CaptionsMessage) => void>();
  const tell = (message: CaptionsMessage) => { for (const listener of [...listeners]) listener(message); };
  const stop = bus?.subscribe(CAPTIONS_CHANNEL, (text) => {
    let message: CaptionsMessage;
    try { message = JSON.parse(text) as CaptionsMessage; } catch { return; }
    if (typeof message?.workspace === "string" && typeof message.call === "string") tell(message);
  });
  async function send(message: CaptionsMessage) {
    if (!bus) return tell(message);
    if (!await bus.publish(CAPTIONS_CHANNEL, JSON.stringify(message)).catch(() => false)) tell(message);
  }

  /** The caller's own participant in the call, admitted now: captions and live translation are for a human participant alone (AGH-026). */
  async function admitted(store: RtcRepository, context: ExecutionContext, call: string) {
    if (namesAgent(context)) {
      throw new WorkspaceError("forbidden", "Captions and live translation are for a person admitted to the call, never an agent.");
    }
    const found = await store.call(context.workspace, call);
    const participant = found && !callOver(found.state) ? await store.participantOf(context.workspace, call, context.actor.id) : undefined;
    if (!participant || participant.admission !== "admitted" || participant.kind === "agent") throw new WorkspaceError("forbidden", "Captions are for a person admitted to the call, for themselves.");
    return participant;
  }

  /** The participants who read captions and are admitted now: those whose devices are sent captions. */
  async function readers(store: RtcRepository, workspace: string, call: string): Promise<Set<string>> {
    const rows = await store.captionReaders(workspace, call);
    if (!rows.length) return new Set();
    const present = new Map((await store.participants(workspace, call)).map((participant) => [participant.id, participant]));
    return new Set(rows.filter((row) => present.get(row.participant)?.admission === "admitted").map((row) => row.participant));
  }

  /** Admitted participants' live translation preferences in the call (MA11; AGH-195 to AGH-197). */
  async function preferences(store: RtcRepository, workspace: string, call: string): Promise<Map<string, CaptionPreferenceRecord>> {
    const rows = await store.captionPreferences(workspace, call);
    if (!rows.length) return new Map();
    const present = new Map((await store.participants(workspace, call)).map((participant) => [participant.id, participant]));
    return new Map(rows.filter((row) => present.get(row.participant)?.admission === "admitted").map((row) => [row.participant, row]));
  }

  const preferenceView = (row?: CaptionPreferenceRecord): CallTranslationPreference => ({
    ...(row?.language ? { language: row.language } : {}),
    interpretation: Boolean(row?.interpretation),
    ...(row?.updatedAt !== undefined ? { updatedAt: row.updatedAt } : {}),
  });

  return {
    readers: (workspace: string, call: string) => readers(repository, workspace, call),
    preferences: (workspace: string, call: string) => preferences(repository, workspace, call),
    /** Whether anyone admitted reads captions in the call, in the caller's transaction. */
    read: async (store: RtcRepository, workspace: string, call: string) => (await readers(store, workspace, call)).size > 0,
    /** Whether anyone admitted has live spoken interpretation turned on, in the caller's transaction (AGH-196). */
    interpreting: async (store: RtcRepository, workspace: string, call: string) => {
      for (const pref of (await preferences(store, workspace, call)).values()) {
        if (pref.interpretation && pref.language) return true;
      }
      return false;
    },

    /** Turns captions on or off for the caller's own devices (AGH-113). Answers whether they are on. */
    async set(context: ExecutionContext, call: string, on: boolean): Promise<boolean> {
      if (on) {
        const before = await repository.atomically(async (store) => {
          await admitted(store, context, call);
          return heard(store, context.workspace, call);
        });
        // A call that is not heard yet begins to be heard only where there is room for all its tracks (AGH-304).
        if (!before) await admit(context, call);
      }
      await repository.atomically(async (store) => {
        const participant = await admitted(store, context, call);
        if (!on) return store.removeCaptionReader(context.workspace, call, participant.id);
        await store.putCaptionReader({ workspace: context.workspace, call, participant: participant.id, user: context.actor.id, since: now() });
      });
      if (on) await wake(context.workspace, call);
      await send({ type: "readers", workspace: context.workspace, call });
      return on;
    },

    /** Whether the caller reads captions in the call now. */
    async on(context: ExecutionContext, call: string): Promise<boolean> {
      const participant = await repository.participantOf(context.workspace, call, context.actor.id);
      return !!participant && (await readers(repository, context.workspace, call)).has(participant.id);
    },

    /**
     * The final captions after a position, oldest first, for a person admitted to the call who reads captions:
     * nothing said before they were admitted (AGH-011). The position to ask after next is the last one given.
     */
    async after(context: ExecutionContext, call: string, after = 0, limit = DEFAULT_PAGE): Promise<{ captions: Caption[]; position: number }> {
      const participant = await admitted(repository, context, call);
      if (!(await readers(repository, context.workspace, call)).has(participant.id)) throw new WorkspaceError("forbidden", "Turn captions on to read them.");
      const since = participant.joinedAt ?? now();
      const rows = await repository.captions(context.workspace, call, Math.max(0, after), Math.min(Math.max(1, limit), CAPTION_LIMITS.page), since);
      const captions = captionsSince(rows.map(({ workspace: _w, call: _c, ...caption }) => caption), since);
      return { captions, position: rows.at(-1)?.position ?? Math.max(0, after) };
    },

    /**
     * Reads the caller's own live caption translation language and spoken interpretation toggle (MA11; AGH-195 to AGH-197).
     * Refuses callers who are not admitted participants of the call in this workspace.
     */
    async preference(context: ExecutionContext, call: string): Promise<CallTranslationPreference> {
      const participant = await admitted(repository, context, call);
      return preferenceView(await repository.captionPreference(context.workspace, call, participant.id));
    },

    /**
     * Updates the caller's own live caption translation language and spoken interpretation toggle (MA11; AGH-195 to AGH-197).
     * Never changes any other participant's preference.
     */
    async setPreference(
      context: ExecutionContext,
      call: string,
      input: { language?: string | null; interpretation?: boolean },
    ): Promise<{ participant: string; preference: CallTranslationPreference }> {
      const pre = await repository.atomically(async (store) => {
        const participant = await admitted(store, context, call);
        const existing = await store.captionPreference(context.workspace, call, participant.id);
        const nextLanguage = input.language === undefined ? existing?.language : (input.language ?? undefined);
        const nextInterpretation = input.interpretation === undefined
          ? (nextLanguage ? Boolean(existing?.interpretation) : false)
          : input.interpretation;
        if (nextInterpretation && !nextLanguage) {
          throw new WorkspaceError("invalid_input", "Choose a target language before enabling spoken interpretation.");
        }
        return { needsHearing: nextInterpretation && !(await heard(store, context.workspace, call)) };
      });
      // Turning spoken interpretation on starts room hearing; enforce hearing admission before persisting (AGH-304).
      if (pre.needsHearing) await admit(context, call);

      const result = await repository.atomically(async (store) => {
        const participant = await admitted(store, context, call);
        const existing = await store.captionPreference(context.workspace, call, participant.id);
        const nextLanguage = input.language === undefined ? existing?.language : (input.language ?? undefined);
        const nextInterpretation = input.interpretation === undefined
          ? (nextLanguage ? Boolean(existing?.interpretation) : false)
          : input.interpretation;
        if (nextInterpretation && !nextLanguage) {
          throw new WorkspaceError("invalid_input", "Choose a target language before enabling spoken interpretation.");
        }
        const record: CaptionPreferenceRecord = {
          workspace: context.workspace,
          call,
          participant: participant.id,
          user: context.actor.id,
          ...(nextLanguage ? { language: nextLanguage } : {}),
          interpretation: nextInterpretation,
          updatedAt: now(),
        };
        await store.putCaptionPreference(record);
        return { participant: participant.id, record };
      });
      if (result.record.interpretation) await wake(context.workspace, call);
      await send({ type: "readers", workspace: context.workspace, call });
      return { participant: result.participant, preference: preferenceView(result.record) };
    },

    /**
     * Final captions after a position for an admitted participant of the call (since their admission, AGH-011),
     * used by live translation capabilities across HTTP, MCP, CLI and flows (MA11).
     */
    async admittedAfter(context: ExecutionContext, call: string, after = 0, limit = DEFAULT_PAGE): Promise<{ captions: Caption[]; position: number }> {
      const participant = await admitted(repository, context, call);
      const since = participant.joinedAt ?? now();
      const rows = await repository.captions(context.workspace, call, Math.max(0, after), Math.min(Math.max(1, limit), CAPTION_LIMITS.page), since);
      const captions = captionsSince(rows.map(({ workspace: _w, call: _c, ...caption }) => caption), since);
      return { captions, position: rows.at(-1)?.position ?? Math.max(0, after) };
    },

    /** Reads a single final caption by id for an admitted participant, only if started at or after admission (AGH-011). */
    async captionById(context: ExecutionContext, call: string, captionId: string): Promise<Caption | undefined> {
      const participant = await admitted(repository, context, call);
      const since = participant.joinedAt ?? now();
      const row = await repository.caption(context.workspace, call, captionId);
      if (!row || row.startAt < since) return undefined;
      const { workspace: _w, call: _c, ...caption } = row;
      return caption;
    },

    async cachedTranslation(workspace: string, call: string, captionId: string, targetLanguage: string): Promise<CaptionTranslation | undefined> {
      const row = await repository.captionTranslation(workspace, call, captionId, targetLanguage);
      if (!row) return undefined;
      return { language: row.targetLanguage, text: row.text, ...(row.sourceLanguage ? { from: row.sourceLanguage } : {}) };
    },

    async putTranslation(workspace: string, call: string, captionId: string, translation: CaptionTranslation): Promise<void> {
      await repository.putCaptionTranslation({
        workspace, call, captionId, targetLanguage: translation.language,
        ...(translation.from ? { sourceLanguage: translation.from } : {}),
        text: translation.text, createdAt: now(),
      });
    },

    /**
     * Shows a caption to those who read captions, and keeps a final one under the holding's fence. A holding that was
     * replaced keeps nothing and shows nothing. Answers the caption as it was sent, with its position once final.
     */
    async publish(workspace: string, call: string, fence: number, caption: Caption): Promise<Caption | undefined> {
      const text = caption.text.slice(0, CAPTION_LIMITS.textLength);
      // Any caption emitted for an agent participant is unconditionally stamped `byAgent: true` (AGH-027, AGH-120).
      const speaker = caption.byAgent ? undefined : await repository.participant(workspace, caption.participant);
      const stamped: Caption = speaker?.kind === "agent" ? { ...caption, byAgent: true, text } : { ...caption, text };
      let shown: Caption | undefined = stamped;
      if (stamped.final) {
        shown = await repository.atomically(async (store): Promise<Caption | undefined> => {
          const session = await store.voiceSession(workspace, call);
          if (!session || session.fence !== fence || session.state !== "held") return undefined;
          const known = await store.caption(workspace, call, stamped.id);
          if (known) { const { workspace: _w, call: _c, ...kept } = known; return kept; }
          const record: CaptionRecord = { ...stamped, workspace, call, final: true, position: await store.lastCaptionPosition(workspace, call) + 1 };
          await store.putCaption(record);
          const { workspace: _w, call: _c, ...kept } = record;
          return kept;
        });
      } else {
        const session = await repository.voiceSession(workspace, call);
        if (!session || session.fence !== fence) shown = undefined;
      }
      if (shown) await send({ type: "caption", workspace, call, caption: shown });
      return shown;
    },

    /** The final captions after a position for the agent's loop after a takeover: everything the call kept. */
    kept: async (workspace: string, call: string, after = 0, limit: number = CAPTION_LIMITS.page) =>
      (await repository.captions(workspace, call, after, limit)).map(({ workspace: _w, call: _c, ...caption }) => caption),

    /** Broadcasts a `sources.updated` live signaling hint to admitted participants in the call (MA6; AGH-151). */
    notifySources: (workspace: string, call: string, answer: string, at: number) =>
      send({ type: "sources", workspace, call, answer, at }),

    /** Forgets what a call's hearing kept: the call is over (AGH-114). */
    async forget(workspace: string, call: string) { await repository.forgetHearing(workspace, call); },
    /** Forgets the hearing of calls that are over, which a process that stopped at the wrong moment left behind. */
    async sweep() {
      for (const { workspace, call } of await repository.heardCallsOver(100)) {
        await repository.forgetHearing(workspace, call).catch((error) => log(error, "Forgetting a call's captions failed"));
      }
    },

    /** Calls `listener` with each caption and each change of who reads them, from every machine. */
    listen(listener: (message: CaptionsMessage) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    close() { stop?.(); listeners.clear(); },
  };
}
export type Captions = ReturnType<typeof createCaptions>;
