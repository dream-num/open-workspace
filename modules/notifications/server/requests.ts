import { randomUUID } from "node:crypto";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import type { NotificationRequest } from "@open-workspace/core/notification";
import {
  capPriorityForProvenance,
  computeRequestFacts,
  evaluateDetailReviewGate,
  type PendingChangeProvenance,
} from "@open-workspace/core/pending-changes";
import { REQUEST_RESOURCE, requestPage } from "@open-workspace/core/request";
import type { RequestNews } from "@open-workspace/server-core/requests";

/*
 * Requests told to people (AP3; AGP-033): whoever may decide a request is told when it is made and when it passes
 * to them, in their list, on their phones and by mail, with the link that opens the decision once they are signed in;
 * whoever asked is told how it ended. One notification per request and stage, however often the service tells.
 */

/** The app requests are listed under in a person's notification settings. */
export const REQUEST_APP = "requests";

export function requestNotification({ what, request, recipients }: RequestNews): NotificationRequest {
  const asking = what === "asked" || what === "escalated";
  // An app's name is the app's own; a person is named from the directory when the notification is read.
  const who = request.app?.name ?? (request.asker.kind === "person" ? { person: request.asker.id } : request.asker.name);
  const name = request.resource?.name ?? "";
  const about = request.message ?? (request.kind === "access" ? undefined : request.description);

  const payloadObj = request.payload && typeof request.payload === "object" ? (request.payload as Record<string, unknown>) : undefined;
  const shownObj = request.shown && typeof request.shown === "object" ? (request.shown as Record<string, unknown>) : undefined;
  const inputObj = request.input && typeof request.input === "object" ? (request.input as Record<string, unknown>) : undefined;
  const outsideOrg = Boolean(payloadObj?.outsideOrg === true || shownObj?.outsideOrg === true);
  const suggestedByContent = Boolean(payloadObj?.suggestedByContent === true || shownObj?.suggestedByContent === true);
  const provenance: PendingChangeProvenance = {
    triggerKind: suggestedByContent ? "content" : (request.task ? "schedule" : (request.app ? "routine" : "person")),
    sourceKind: request.app ? "identity.app" : REQUEST_RESOURCE,
    sourceId: request.app?.client ?? request.id,
    sourceLabel: request.app?.name ?? request.asker.name,
    outsideOrg,
    suggestedByContent,
  };
  const facts = computeRequestFacts({
    capability: request.capability,
    shown: shownObj,
    input: inputObj,
  });
  const gate = evaluateDetailReviewGate({ facts, provenance });
  const level = capPriorityForProvenance("P1", provenance);
  const canUndo = !facts.irreversible;

  return {
    recipients, app: REQUEST_APP, category: request.resource?.type === "drive.file" && request.kind === "access" ? "file_access" : "request", includeActor: true,
    key: `request:${request.id}:${asking ? `stage:${request.stage}` : what}`,
    title: asking ? { id: "notifications.request.asked", params: { kind: request.kind, who, name, named: name ? "yes" : "no",
      client: request.asker.kind === "person" && !request.app?.grant ? request.app?.client ?? "" : "" } }
      : { id: "notifications.request.ended", params: { state: request.state, kind: request.kind, name, named: name ? "yes" : "no" } },
    ...(asking && about ? { body: { id: "notifications.request.about", params: { text: about } } }
      : !asking && request.reason ? { body: { id: "notifications.request.reason", params: { text: request.reason } } } : {}),
    link: requestPage(request.id), resource: { type: REQUEST_RESOURCE, id: request.id },
    ...(asking && request.asker.kind === "person" ? { actor: request.asker.id } : !asking && request.decidedBy ? { actor: request.decidedBy.id } : {}),
    // A decision someone waits for reaches a phone at once, until the deciders' turn ends; and their mailbox too.
    ...(asking ? {
      urgency: "high" as const,
      expiresAt: request.expiresAt,
      mail: {},
      attention: {
        kind: "notifications.request.pending",
        level,
        decision: true,
        requiresDetailReview: gate.requiresDetailReview,
        facts,
        provenance,
        actions: [
          {
            id: "approve",
            label: "Approve",
            capability: "workspace.request.decide",
            input: { id: request.id, decision: "approve" },
            fingerprint: request.fingerprint ?? "pending",
            primary: true,
            style: "primary" as const,
          },
          {
            id: "decline",
            label: "Decline",
            capability: "workspace.request.decide",
            input: { id: request.id, decision: "decline" },
            fingerprint: request.fingerprint ?? "pending",
            destructive: true,
            style: "destructive" as const,
          },
        ],
        effect: {
          summary: facts.summaryLines.join("; ") || about || "Approve or decline this pending request.",
          ...(facts.recipients?.length ? { affected: facts.recipients } : name ? { affected: [name] } : {}),
          outsideOrg: Boolean(outsideOrg || facts.outsideOrg || facts.reachesExternal),
          ...(request.expiresAt !== undefined ? { deadlineAt: request.expiresAt } : {}),
          canUndo,
          ...(!canUndo ? { undoNote: "Cannot be undone once approved." } : {}),
        },
        ...(request.expiresAt !== undefined ? { deadlineAt: request.expiresAt } : {}),
        ...(about ? { account: about } : {}),
        secondLevelLinks: [{ kind: "approval" as const, label: "Open request", href: requestPage(request.id) }],
        canUndo,
      },
    } : {}),
  };
}

export const requestContext = (workspace: string): ExecutionContext => ({ workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID() });
