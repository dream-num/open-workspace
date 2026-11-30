import { announcementStep, sourceAuthorization } from "./addressed-goals.ts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { createHash } from "node:crypto";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { formatMessage, loadMessageRuntime } from "@open-workspace/intl/messages";
import type { LocalizationResolver } from "@open-workspace/server-core/localization";
import type { ChatAnnouncements } from "@open-workspace/server-core/chat-posts";
import { WorkspaceError } from "@open-workspace/core/errors";
import { notificationTexts } from "./notification-texts.ts";
import type { RunWait } from "./repository.ts";
import type { EngineStep, EngineStepInput, EngineStepResult } from "./runner.ts";

type Ask = (step: EngineStepInput, binding?: string) => Promise<EngineStepResult>;

export function reviewedAnnouncement(port: () => ChatAnnouncements | undefined, ask: Ask, waiting: (run: string, step: string) => Promise<RunWait | undefined>, localize?: LocalizationResolver, authorizeGoal?: (context: ExecutionContext) => Promise<void>) {
  const capability: Capability = {
    definition: { id: announcementStep, version: 1, module: "automation", kind: "command", effect: "write", execution: "inline", idempotent: true, openWorld: false,
      requires: { scopes: ["write"] }, channels: ["automation"],
      leftOut: { http: "Run the saved organization flow. Its human review is part of that run.", mcp: "Use automation_flow_run for the saved flow. A tool cannot publish an announcement directly.", cli: "Run the saved flow with automation flow run. Its human review stays with that run." },
      acts: [{ act: "post", resource: "chat.conversation", target: "conversation", reaches: ["people"] }],
      description: "As the organization's service account, ask its responsible person to approve the exact text and internal Chat space audience. Publish once only after that person approves.",
      input: { type: "object", required: ["conversation", "text"], additionalProperties: false, properties: { conversation: { type: "string", minLength: 1 }, text: { type: "string", minLength: 1, maxLength: 4096 } } },
      output: { type: "object", required: ["approved"], properties: { approved: { type: "boolean" }, message: { type: "string" } } } },
    availability: async context => await port()?.available(context.workspace) ? { state: "ready" } : { state: "not_enabled", reason: "Chat announcements are unavailable." },
    run: () => { throw new WorkspaceError("unsupported", "Start the organization flow. Only its reviewed step can post."); },
  };
  const engine: EngineStep = async step => {
    const service = port();
    if (!service || step.run.actor.kind !== "service") throw new WorkspaceError("forbidden", "An organization flow must run this step as its service account.");
    const { conversation, text } = step.input as { conversation: string; text: string };
    if (!text.trim()) throw new WorkspaceError("invalid_input", "Write an announcement to review.");
    const audience = await service.destination(step.context, conversation);
    const binding = createHash("sha256").update(JSON.stringify([step.context.actor.id, audience, text])).digest("hex");
    const ui = await localize?.({ workspace: step.context.workspace, user: audience.responsible });
    const locale = ui?.uiLocale && notificationTexts[ui.uiLocale] ? ui.uiLocale : "en-US";
    await loadMessageRuntime();
    const question = formatMessage(locale, notificationTexts[locale]["automation.review.announcement"], {
      service: audience.service, space: audience.name, id: conversation, count: audience.members.length,
    });
    const message = question + "\n\n" + text;
    const result = await ask({ ...step, input: { message, approvers: [audience.responsible], requirePerson: true } }, binding);
    if (!("output" in result)) return result;
    const decision = await waiting(step.run.id, step.key);
    if (decision?.state !== "received" || !(decision.body as { approved?: boolean })?.approved) return { output: { approved: false } };
    if (decision.announcement !== binding || decision.settledBy?.id !== audience.responsible || decision.settledBy.agent)
      throw new WorkspaceError("conflict", "The approved announcement, responsible person or audience changed. Start a new review.");
    step.signal.throwIfAborted();
    const id = await service.publish(step.context, audience, text, decision.id, sourceAuthorization(step.context, authorizeGoal));
    return { output: { approved: true, message: id } };
  };
  return { capability, engine };
}
