import type { FlowDocument, FlowFunction, FlowStarter } from "@open-workspace/automation-contracts";
import { aiSteps } from "@open-workspace/automation-contracts/ai";
import { chatMessageCreated, personalMentionEvent } from "@open-workspace/automation-contracts/chat";
import { decisionSteps } from "@open-workspace/automation-contracts/durable";
import type { Reference } from "@open-workspace/automation-contracts/expression";
import { isSheetRangeEvent } from "@open-workspace/automation-contracts/sheet-ranges";
import { ADD_RECORD, TABLE_RECORD_ADDED, tableSteps } from "@open-workspace/automation-contracts/tables";
import type { Slot } from "@open-workspace/automation-contracts/tree";
import { calendarOccurrenceDue } from "@open-workspace/core/calendar-occurrence";
import { fileSavedEvent, isFolderItemEvent } from "@open-workspace/core/files";
import { chatFlowSend } from "@open-workspace/core/recipient";
import type { useT } from "@open-workspace/client-core/i18n";
import { chipLabel } from "./Chart";
import { isIncomingMail, starterKind } from "./discovery";
import { typesOf, variablesForSlot } from "./Variables";

/** Rank by the closest visible output first, then by the starter. The picker intersects these with its ready entries. */
export function suggestedSteps(definition: FlowDocument, slot: Slot, functions: Map<string, FlowFunction>, starters: FlowStarter[], t: ReturnType<typeof useT>) {
  const suggestions = new Map<string, string>();
  function suggest(id: string, reason: string, source?: Reference) {
    if (suggestions.has(id)) return;
    suggestions.set(id, source ? t(reason, { source: chipLabel(source, t) }) : t(reason));
  }
  const variables = variablesForSlot(definition, slot, functions, starters, t);
  for (const { schema, reference } of variables.reverse()) {
    // Event envelopes include incidental fields like the actor id. Use the event's purpose below.
    if (reference.variable === "workflow" && definition.schedule?.on) continue;
    const types = typesOf(schema);
    if (types.includes("array") && schema.maxItems !== 0) {
      suggest("loop", "flows.suggest.loop", reference);
      suggest("filter", "flows.suggest.filter", reference);
    } else if (types.includes("boolean") || Array.isArray(schema.enum)) {
      suggest("checkIf", "flows.suggest.condition", reference);
    } else if (types.includes("string") && ["text", "body", "content"].includes(String(reference.path.at(-1)))) {
      suggest(aiSteps.extract.id, "flows.suggest.extract", reference);
      suggest(decisionSteps.ask.id, "flows.suggest.review", reference);
    }
  }

  const event = definition.schedule?.on?.one?.with?.type;
  const kind = starterKind(definition);
  if (event === chatMessageCreated || personalMentionEvent(event) || isIncomingMail(event)) {
    suggest(aiSteps.summarize.id, "flows.suggest.summary");
    suggest(aiSteps.extract.id, "flows.suggest.fields");
    suggest("checkIf", "flows.suggest.route");
    suggest(ADD_RECORD, "flows.suggest.log");
  } else if (event === calendarOccurrenceDue.type) {
    suggest(chatFlowSend, "flows.suggest.reminder");
    suggest("checkIf", "flows.suggest.meeting");
  } else if (event === TABLE_RECORD_ADDED || isSheetRangeEvent(event)) {
    suggest("checkIf", "flows.suggest.record");
    suggest(decisionSteps.ask.id, "flows.suggest.reviewRecord");
    suggest(chatFlowSend, "flows.suggest.notifyRecord");
  } else if (event === "files.file.created" || event === fileSavedEvent.type || isFolderItemEvent(event)) {
    suggest(decisionSteps.ask.id, "flows.suggest.reviewFile");
    suggest(chatFlowSend, "flows.suggest.notifyFile");
    suggest("checkIf", "flows.suggest.file");
  } else if (kind === "schedule") {
    suggest(tableSteps.find.id, "flows.suggest.schedule");
  } else if (event || kind === "webhook") {
    suggest("checkIf", "flows.suggest.event");
  }
  return suggestions;
}
