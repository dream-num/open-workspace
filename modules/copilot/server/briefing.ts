import { randomUUID } from "node:crypto";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventDefinition } from "@open-workspace/core/event";
import type { DailyBriefingHighlight, DailyBriefingView } from "@open-workspace/core/outside-connections";
import { COPILOT_SPEECH_USE } from "@open-workspace/copilot-contracts";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import { assertModelConfigured, requireConfiguredModelAvailability, type ModelService } from "@open-workspace/server-core/models";
import type { OutsideConnectionsService } from "@open-workspace/server-core/outside-connections";
import type { AiFeedbackPort } from "@open-workspace/server-core/ai-feedback";
import type { CopilotRepository } from "./repository.ts";
import { CHAT_USE } from "./runs.ts";

/*
 * Daily spoken summaries in Copilot (BP29; COP-BP-005).
 *
 * Compiles the caller's daily briefing from authorized Calendar, Mail, Chat, Tasks and Drive items, writes a concise
 * spoken script (via the chat model when available, or deterministic summary otherwise), and synthesizes spoken audio
 * through the organization's `copilot.speech` model use — degrading gracefully to text with an explicit reason whenever
 * no speech model is configured or enabled.
 */

const base = { version: 1, module: "copilot", execution: "inline", openWorld: false } as const;
const all = ["http", "mcp", "cli", "automation"] as const;

export const briefingEvents: EventDefinition[] = [
  {
    type: "copilot.briefing.created",
    version: 1,
    description: "Copilot generated a daily workspace briefing for a person, with spoken audio when a speech model is available.",
    data: {
      type: "object",
      required: ["briefingId", "day", "spoken", "highlightCount"],
      properties: {
        briefingId: { type: "string", description: "Daily briefing identifier." },
        day: { type: "string", description: "ISO calendar date (YYYY-MM-DD) covered by the briefing." },
        spoken: { type: "boolean", description: "True when spoken audio was synthesized." },
        highlightCount: { type: "integer", description: "Number of workspace highlights included." },
      },
    },
  },
];

const highlightSchema: JsonSchema = {
  type: "object",
  required: ["app", "title", "detail"],
  properties: {
    app: { type: "string" },
    title: { type: "string" },
    detail: { type: "string" },
    ref: {
      type: "object",
      properties: { workspace: { type: "string" }, type: { type: "string" }, id: { type: "string" } },
    },
    connectionName: { type: "string" },
    operation: { type: "string" },
    sentArguments: { type: "object" },
    outsideOrg: { type: "boolean" },
    injectionFlagged: { type: "boolean" },
  },
};

const briefingSchema: JsonSchema = {
  type: "object",
  required: ["id", "workspace", "userId", "day", "summary", "script", "highlights", "appsIncluded", "spoken", "createdAt"],
  properties: {
    id: { type: "string" },
    workspace: { type: "string" },
    userId: { type: "string" },
    day: { type: "string" },
    summary: { type: "string" },
    script: { type: "string" },
    highlights: { type: "array", items: highlightSchema },
    appsIncluded: { type: "array", items: { type: "string" } },
    spoken: { type: "boolean" },
    audio: { type: "string", description: "Base64-encoded spoken audio when spoken is true." },
    audioMediaType: { type: "string", description: "MIME type of the spoken audio, such as audio/wav or audio/mpeg." },
    speechUnavailableReason: { type: "string", description: "Why spoken audio was not synthesized when spoken is false." },
    createdAt: { type: "number" },
  },
};

function todayIso(given?: string): string {
  if (given && /^\d{4}-\d{2}-\d{2}$/.test(given.trim())) return given.trim();
  return new Date().toISOString().slice(0, 10);
}

export interface BriefingsOptions {
  repository: CopilotRepository;
  registry: CapabilityRegistry;
  models: ModelService;
  connectors?: () => OutsideConnectionsService | undefined;
  events?: Events;
  aiFeedback?: Pick<AiFeedbackPort, "registerOutput">;
}

export function createBriefings(options: BriefingsOptions): { capabilities: Capability[]; events: EventDefinition[] } {
  const { repository, registry, models, connectors, events, aiFeedback } = options;

  async function collectHighlights(context: ExecutionContext, day: string): Promise<{ highlights: DailyBriefingHighlight[]; appsIncluded: string[] }> {
    const highlights: DailyBriefingHighlight[] = [];
    const apps = new Set<string>();

    // Calendar events for the day
    const cal = await registry.execute("calendar.event.list", {
      from: `${day}T00:00:00.000Z`,
      to: `${day}T23:59:59.999Z`,
    }, context).catch(() => undefined) as { events?: { id: string; title?: string; summary?: string; start?: string }[] } | undefined;
    for (const ev of (cal?.events ?? []).slice(0, 5)) {
      apps.add("calendar");
      highlights.push({
        app: "calendar",
        title: ev.title ?? ev.summary ?? "Scheduled event",
        detail: ev.start ? `Starts at ${ev.start}` : "Scheduled today",
      });
    }

    // Open tasks
    const todos = await registry.execute("todos.item.list", { limit: 8 }, context).catch(() => undefined) as
      { items?: { id: string; title: string; state?: string; due?: string }[] } | undefined;
    for (const item of (todos?.items ?? []).filter((t) => t.state !== "completed").slice(0, 5)) {
      apps.add("todos");
      highlights.push({
        app: "todos",
        title: item.title,
        detail: item.due ? `Due ${item.due}` : "Open task",
      });
    }

    // Recent mail messages
    const mail = await registry.execute("mail.message.search", { query: "", limit: 5 }, context).catch(() => undefined) as
      { messages?: { id: string; subject?: string; from?: string; snippet?: string }[] } | undefined;
    for (const msg of (mail?.messages ?? []).slice(0, 3)) {
      apps.add("mail");
      highlights.push({
        app: "mail",
        title: msg.subject ?? "Mail message",
        detail: msg.snippet ?? (msg.from ? `From ${msg.from}` : "Recent message"),
      });
    }

    // Recent Drive files
    const drive = await registry.execute("drive.file.list", {}, context).catch(() => undefined) as
      { id: string; name: string; kind?: string }[] | { files?: { id: string; name: string; kind?: string }[] } | undefined;
    const files = Array.isArray(drive) ? drive : (drive?.files ?? []);
    for (const file of files.slice(0, 3)) {
      apps.add("drive");
      highlights.push({
        app: "drive",
        title: file.name,
        detail: `Workspace ${file.kind ?? "file"}`,
        ref: { workspace: context.workspace, type: "drive.file", id: file.id },
      });
    }

    // Accessible CRM outside connections (read-only highlights with V.2 citations; never sends workspace secrets).
    const port = connectors?.();
    if (port) {
      const crm = await port.lookupCrm(context, { query: day, limit: 2, userPrompt: day }).catch(() => undefined);
      for (const batch of crm?.results ?? []) {
        const meta = batch.citation;
        for (const opp of batch.opportunities.slice(0, 2)) {
          apps.add("crm");
          highlights.push({
            app: "crm",
            title: opp.name,
            detail: `${opp.stage}${opp.amount !== undefined ? ` (${opp.amount} ${opp.currency ?? ""})` : ""}`.trim(),
            ...(meta ? {
              connectionName: meta.connectionName,
              operation: meta.operation,
              sentArguments: meta.sentArguments,
              outsideOrg: true,
              ...(meta.injectionFlagged ? { injectionFlagged: true } : {}),
            } : {}),
          });
        }
      }
    }

    return { highlights, appsIncluded: [...apps] };
  }

  const define = <Input>(definition: CapabilityDefinition, run: Capability<Input>["run"]): Capability => ({
    definition,
    availability: (context) => requireConfiguredModelAvailability(models, context),
    run: async (input: Input, context, signal) => {
      await assertModelConfigured(models, context);
      return run(input, context, signal);
    },
  }) as Capability;

  const capabilities: Capability[] = [
    define<{ day?: string; voice?: string; refresh?: boolean }>({
      ...base,
      id: "copilot.briefing.daily",
      acts: [{ act: "run_once", resource: "copilot.run" }],
      kind: "command",
      effect: "write",
      idempotent: false,
      channels: all,
      requires: { scopes: ["write"] },
      description: "Compiles the caller's daily workspace briefing from authorized Calendar, Tasks, Mail, Chat and Drive items and produces a spoken audio summary via the speech model, degrading gracefully to text when no speech model is configured.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          day: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Optional ISO date YYYY-MM-DD (defaults to today UTC)." },
          voice: { type: "string", maxLength: 64, description: "Optional speech voice name for the speech model." },
          refresh: { type: "boolean", description: "When true, compiles a fresh briefing even if one was already created for the day." },
        },
      },
      output: {
        type: "object",
        required: ["briefing"],
        properties: { briefing: briefingSchema },
      },
    }, async (input, context) => {
        const day = todayIso(input.day);
        if (!input.refresh) {
          const existing = await repository.dailyBriefing(context.workspace, context.actor.id, day);
          if (existing) return { briefing: existing };
        }

        const { highlights, appsIncluded } = await collectHighlights(context, day);
        const fallbackSummary = highlights.length
          ? `Daily briefing for ${day}: ${highlights.length} highlight(s) across ${appsIncluded.join(", ")}.`
          : `Daily briefing for ${day}: your schedule and workspace inbox are currently clear.`;
        const fallbackScript = highlights.length
          ? `Good day. Here is your workspace briefing for ${day}. ${highlights.map((h) => `From ${h.app}: ${h.title}. ${h.detail}.`).join(" ")}`
          : `Good day. Your workspace briefing for ${day} shows no pending events or tasks right now.`;

        let summary = fallbackSummary;
        let script = fallbackScript;

        const chatAvail = await models.available(CHAT_USE, context);
        if (chatAvail.state === "ready") {
          const generated = await models.generate({
            use: CHAT_USE,
            messages: [
              {
                role: "system",
                content: "Write a concise, natural daily spoken briefing (3 to 5 sentences, plain text without Markdown symbols) summarizing only the authorized workspace items provided.",
              },
              {
                role: "user",
                content: highlights.length
                  ? `Date: ${day}\nItems:\n${highlights.map((h) => `- [${h.app}] ${h.title}: ${h.detail}`).join("\n")}`
                  : `Date: ${day}\nNo upcoming meetings, unread mail, or open tasks were found.`,
              },
            ],
          }, context).catch(() => undefined);
          if (generated?.text.trim()) {
            script = generated.text.trim().slice(0, 2_000);
            summary = script.split(/(?<=[.!?])\s+/)[0]?.slice(0, 300) || fallbackSummary;
          }
        }

        let spoken = false;
        let audio: string | undefined;
        let audioMediaType: string | undefined;
        let speechUnavailableReason: string | undefined;

        const speechAvail = await models.available(COPILOT_SPEECH_USE, context);
        if (speechAvail.state === "ready") {
          try {
            const voiceAudio = await models.speak({
              use: COPILOT_SPEECH_USE,
              text: script,
              ...(input.voice?.trim() ? { voice: input.voice.trim() } : {}),
            }, context);
            spoken = true;
            audio = Buffer.from(voiceAudio.bytes).toString("base64");
            audioMediaType = voiceAudio.mediaType;
          } catch (error) {
            speechUnavailableReason = error instanceof Error ? error.message : "Speech synthesis failed.";
          }
        } else {
          speechUnavailableReason = speechAvail.reason ?? "Speech model is not configured for Copilot.";
        }

        const briefing: DailyBriefingView = {
          id: randomUUID(),
          workspace: context.workspace,
          userId: context.actor.id,
          day,
          summary,
          script,
          highlights,
          appsIncluded,
          spoken,
          ...(audio ? { audio } : {}),
          ...(audioMediaType ? { audioMediaType } : {}),
          ...(speechUnavailableReason ? { speechUnavailableReason } : {}),
          createdAt: Date.now(),
        };
        await repository.putDailyBriefing(briefing);
        await aiFeedback?.registerOutput({
          workspace: context.workspace,
          outputId: briefing.id,
          outputKind: "proactive_message",
          app: "copilot",
          useId: CHAT_USE,
          ...(context.correlationId ? { correlationId: context.correlationId } : {}),
          recipientUserId: context.actor.id,
          outputText: briefing.summary,
        }).catch(() => undefined);
        await events?.publish(context, "copilot.briefing.created", {
          briefingId: briefing.id,
          day: briefing.day,
          spoken: briefing.spoken,
          highlightCount: briefing.highlights.length,
        }, { subject: briefing.id });
        return { briefing };
    }),
    define<{ limit?: number }>({
      ...base,
      id: "copilot.briefing.list",
      acts: [{ act: "read", resource: "copilot.run" }],
      kind: "query",
      effect: "none",
      idempotent: true,
      channels: all,
      requires: { scopes: ["read"] },
      description: "Lists recent daily briefings generated for the caller in their organization, newest first.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 30, description: "Maximum number of briefings to return (default 10)." },
        },
      },
      output: {
        type: "object",
        required: ["briefings"],
        properties: {
          briefings: { type: "array", items: briefingSchema },
        },
      },
    }, async ({ limit }, context) => {
      const briefings = await repository.dailyBriefings(context.workspace, context.actor.id, Math.min(Math.max(1, limit ?? 10), 30));
      return { briefings };
    }),
  ];

  return { capabilities, events: briefingEvents };
}
