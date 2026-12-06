import { randomUUID } from "node:crypto";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import type { NotificationRequest } from "@open-workspace/core/notification";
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
  return {
    recipients, app: REQUEST_APP, category: "request", includeActor: true,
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
        level: "P1" as const,
        decision: true,
        ...(request.expiresAt !== undefined ? { deadlineAt: request.expiresAt } : {}),
        ...(about ? { account: about } : {}),
        secondLevelLinks: [{ kind: "approval" as const, label: "Open request", href: requestPage(request.id) }],
        canUndo: false,
      },
    } : {}),
  };
}

export const requestContext = (workspace: string): ExecutionContext => ({ workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID() });
