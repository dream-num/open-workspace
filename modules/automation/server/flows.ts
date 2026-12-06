/*
 * What a part that composes the server writes flows with, such as its tests: the definition's types and the
 * flowchart's edits by insertion, as the page uses them (contracts/tree.ts).
 */
export { flowDslVersion, flowEvents } from "@open-workspace/automation-contracts";
export type { FlowDiscover } from "@open-workspace/automation-contracts/ai";
export type { FlowDecision } from "@open-workspace/automation-contracts/durable";
export { durableEvents } from "@open-workspace/automation-contracts/durable";
export type {
  DataConnectionView, DataNodeAdminView, DataNodeGrantView, DataSyncStepSummary, UsableDataNode,
} from "@open-workspace/automation-contracts/data-sync";
export {
  INCOMING_WEBHOOK_ROUTE, INCOMING_WEBHOOK_STARTER_KEY, INCOMING_WEBHOOKS_ENABLED_SETTING,
  incomingWebhookEvents, incomingWebhookOperations, startsOnIncomingWebhook,
} from "@open-workspace/automation-contracts/incoming-webhooks";
export type {
  IncomingWebhookListView, IncomingWebhookView, IncomingWebhookWithSecret, ProviderHmacConfig,
} from "@open-workspace/automation-contracts/incoming-webhooks";
export type { FlowDocument, FlowFunction, FlowRunView, FlowSchedule, FlowScheduleOccurrence, FlowScheduleSettings, FlowView } from "@open-workspace/automation-contracts";
export { checkIfTask, exportAs, insertTask } from "@open-workspace/automation-contracts/tree";
// The clock a test of schedules moves, and the time zones' rules it changes (platform/intl).
export { createTimeService, epochMilliseconds, fixedClock, intlZoneRules, withZoneChange } from "@open-workspace/intl/time";
export type { ZoneRules } from "@open-workspace/intl/time";
