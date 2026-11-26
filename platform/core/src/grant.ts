import { Ajv } from "ajv";

export const authorizationDetailType = "open_workspace_grant";
export const grantDurations = ["once", "P1D", "P7D", "P30D", "P90D", "until_revoked"] as const;
export type GrantDuration = typeof grantDurations[number];

// Grants pair an act with a resource kind (AGP-021, AGP-025). Reuse the same act across kinds.
export const grantActs = [
  "reach", // Browse Drive, folder or file metadata to locate a resource.
  "read", // Read the named resource, including Mail attachments, Chat voice messages or Knowledge passages and summaries.
  "search", // Search the specified Knowledge sources for matching passages or entities.
  "create", // Create a resource, such as a Calendar event, Chat room or To-dos list.
  "edit", // Change the content or properties of a resource, such as an Office file, event, contact or flow.
  "copy", // Duplicate a resource, such as a Drive file or Copilot skill.
  "move", // Move a Drive file or Mail message to another container.
  "trash", // Put a Drive resource in Trash.
  "restore", // Recover a trashed resource or reinstate an earlier version.
  "delete", // Remove the resource permanently, such as a file, room, contact or account credential.
  "import", // Bring outside content into a workspace resource, such as a sheet or calendar.
  "export", // Take a copy out, including an Office file, a recording or an audit log.
  "bulk_export", // Export contacts in bulk from the specified address book list.
  "bulk_edit", // Change multiple contacts in a single operation.
  "share", // Grant others access to a resource, including a Drive file shared with a Chat room.
  "revoke", // Withdraw an access grant, invitation, registration or credential.
  "narrow", // Reduce the acts, reach or duration of an existing delegation.
  "manage_access", // Change the rules governing access to a resource, including who can share or review it.
  "transfer_ownership", // Transfer a specific file or a departing member's holdings to another principal.
  "add_member", // Add a member to a shared drive, Chat room, organization or group.
  "remove_member", // Remove a member from a shared drive, Chat room, organization or group.
  "change_role", // Change an existing member's role in a resource or organization.
  "write_worktree", // Write Office changes to the document's worktree.
  "merge_worktree", // Merge reviewed worktree changes into the main Office document.
  "write_draft", // Save an unsent Mail draft or edit a Site's unpublished draft.
  "preview", // Read an unpublished Site or the proposed result of a change.
  "publish", // Release a Site or Copilot skill to the selected audience.
  "unpublish", // Withdraw a published release or skill from its audience.
  "send_as", // Send mail, including a reply, as the specified mailbox.
  "forward", // Forward an existing Mail message to new recipients.
  "read_freebusy", // Read only the occupied time spans of the specified calendars.
  "add_guest", // Add a guest to a Calendar event.
  "remove_guest", // Remove a guest from a Calendar event.
  "send_invitation", // Send a Calendar or organization invitation to its recipients.
  "cancel_invitation", // Cancel a previously issued invitation and notify its recipients.
  "respond", // Answer an invitation, approval question or pending assignment addressed to the caller.
  "post", // Post a message or file link in a Chat conversation or Meet session.
  "reply", // Post a reply within a particular Chat thread.
  "react", // Add or remove the caller's reaction to a Chat message.
  "mark_read", // Update the caller's read state for mail, a conversation or a notification.
  "follow", // Change the caller's subscription to updates for a Chat thread or mailbox.
  "join", // Enter a Chat room, meeting or call as a participant.
  "leave", // Leave a conversation or call as the caller.
  "participate", // Signal as a participant in a live call, such as raising a hand.
  "host", // Start or moderate a call, including admissions, participant restrictions and ending the call.
  "record", // Start or stop recording a call.
  "transcribe", // Turn a voice message or call recording into a transcript.
  "send_minutes", // Deliver a meeting's minutes to the selected recipients.
  "assign", // Assign a to-do to another person.
  "run_once", // Start one flow, agent run, task or planned region migration.
  "enable", // Turn on a resource, including a flow's continuous execution or an organization's app.
  "disable", // Turn off a resource, including a flow's continuous execution or an organization's app.
  "resume", // Continue paused work, retry a task or release a deployment's restore hold.
  "cancel", // Stop pending or running work, such as a task, upload or migration.
  "use_connection", // Use a specified connection to access its service.
  "send_external", // Send data to an outside service or agent through a connection.
  "call_paid", // Invoke a metered workspace capability, including model inference.
  "connect", // Mount a source or link an outside account to the workspace.
  "disconnect", // Unmount a source or unlink its connected account.
  "test_connection", // Probe a configured connection or callback using its configured credentials.
  "verify_domain", // Verify control of a domain registered to an organization.
  "issue_recovery_link", // Issue a one-use sign-in link for a member recovering their account.
  "rotate", // Replace credentials, including a service account secret, signing key or webhook secret.
  "approve", // Authorize a pending request or accept a proposed change.
  "decline", // Refuse a pending request or reject a proposed change.
  "set_policy", // Set rules for an app, agent, organization or group.
  "set_budget", // Set a spending limit or quota for paid workspace uses.
  "notify", // Deliver a workspace notice or a test notification to its recipients.
  "translate", // Translate a message or document into another language.
  "undo", // Reverse a recorded act through its declared undo operation.
  "drive.file.read", // Read a Drive file under the act already declared by Drive.
  "office.sheet.write", // Edit spreadsheet content under the act already declared by Office.
  "organization.organization.get", // Read the organization under the act already declared by the directory.
] as const;
export type GrantAct = typeof grantActs[number];

export const grantResourceKinds = [
  "drive.drive", // A shared drive and its membership.
  "drive.folder", // A folder whose grant can cover its current descendants.
  "drive.file", // A Drive file, including the main Office document edited through its file id.
  "drive.draft", // A person's unsaved changes kept beside a Drive file.
  "drive.source", // An outside file source that Drive can browse or mount.
  "drive.upload", // A resumable upload to Drive.
  "office.worktree", // A branch of an Office document that can be edited and submitted for merge.
  "office.export", // The provenance and format of an exported Office file.
  "sites.site", // A Site with its files, draft, previews, releases and publication audience.
  "sites.binding", // A Site's binding to a spreadsheet, including the records it exposes.
  "sites.proposal", // A proposed change awaiting review by a Site editor.
  "sites.home", // An organization's designated home Site and its navigation and publishers.
  "knowledge.source", // An indexed source against which Knowledge may search.
  "knowledge.passage", // A passage at a particular source and revision.
  "knowledge.summary", // A Knowledge answer or summary derived from authorized passages.
  "knowledge.entity", // A Knowledge graph entity and its visible relations.
  "knowledge.ontology", // The types of entity and relation declared to Knowledge.
  "mail.mailbox", // A personal or shared mailbox, its folders, membership and sending identity.
  "mail.account", // A connection between the workspace and a mail account.
  "mail.thread", // A conversation in a particular mailbox.
  "mail.message", // An individual message, including its original and remote content.
  "mail.attachment", // An attachment to a particular Mail message.
  "mail.draft", // An unsent message in a particular mailbox.
  "mail.label", // A mailbox label that can be applied to messages.
  "mail.delivery", // A record of a Mail message's delivery and status.
  "mail.binding", // The administrative binding between workspace identities and mail accounts.
  "calendar.calendar", // A calendar, including its sharing and the intervals exposed by free/busy lookup.
  "calendar.event", // An event or occurrence in a calendar, including its guest list.
  "calendar.invitation", // An invitation to a Calendar event or occurrence.
  "calendar.businesscalendar", // Working days, holidays and working hours used for scheduling.
  "calendar.timezone", // Calendar's time zone data for interpreting dates and times.
  "todos.list", // A To-dos list and its sharing settings.
  "todos.todo", // A to-do, including its assignee, steps and planned time.
  "contacts.list", // A list in the caller's address book.
  "contacts.contact", // An address book contact that may be looked up, edited or exported.
  "chat.conversation", // A Chat room or direct conversation, its timeline and membership.
  "chat.thread", // A reply thread rooted at a particular Chat message.
  "chat.message", // A Chat message, including its reactions, mentions and linked files.
  "chat.voice", // The audio of a Chat voice message.
  "chat.preference", // The caller's Chat preferences.
  "meet.meeting", // A scheduled or instant meeting, its guests and access rules.
  "meet.session", // An occurrence of a meeting, including its meeting chat.
  "rtc.call", // The live call shared by Chat and Meet, including its participants and host controls.
  "recording.recording", // A call recording and its exportable media.
  "transcription.transcript", // The transcript of a recording and its source revision.
  "minutes.summary", // A meeting's minutes derived from its transcript.
  "automation.flow", // A flow definition, its revisions, triggers and continuous execution setting.
  "automation.run", // One execution of a flow, including its steps and waiting state.
  "automation.connection", // A particular connection with its credentials, allowed users and operations.
  "automation.connector", // A connector definition describing an outside service and how it is accessed.
  "automation.approval", // An administrator's approval for a flow to use a connection.
  "automation.decision", // A decision or judgment requested or recorded during a flow.
  "automation.catalog", // The functions, starters and templates available for building flows.
  "models.model", // A workspace model and its catalog metadata or preset.
  "models.connection", // A connection from Models to a particular model provider.
  "models.use", // A module's named use of a workspace model, with its routing and cost.
  "models.feature", // A workspace AI feature and the model uses it enables.
  "models.policy", // Rules on model selection, processing and data use.
  "models.budget", // A spending limit or quota for workspace model calls.
  "models.usage", // Recorded model usage and cost.
  "models.preference", // A person's model or voice preferences.
  "copilot.agent", // A person's or organization's Workspace Agent and its operating state.
  "copilot.profile", // The assistant profile and instructions for a person or organization.
  "copilot.policy", // Rules governing an agent's actions and automatic approvals.
  "copilot.context", // The application context made available to Copilot.
  "copilot.memory", // A memory saved by or for a person's assistant.
  "copilot.session", // A Copilot conversation and its saved history.
  "copilot.run", // A single Copilot run with its input, output and control messages.
  "copilot.proposal", // A proposed action awaiting a person's decision in Copilot.
  "copilot.activity", // A recorded act in an agent's activity history.
  "copilot.skill", // An assistant skill, its template and its publication state.
  "admin.setting", // A named deployment, organization or group setting and its history.
  "admin.brand", // The organization's brand, images and launcher settings.
  "admin.audit", // The organization's audit records, including exportable history.
  "admin.indexing", // An indexing control for one module or place.
  "identity.account", // A workspace sign-in account and its recovery options.
  "identity.credential", // An account's password, passkey or second factor.
  "identity.session", // A sign-in or embedded session and its permitted resources.
  "identity.browser", // A browser registered for access from an approved device.
  "identity.app", // An app connected by a person or governed by an organization's trust policy.
  "identity.ssoapp", // A relying party registered to use the workspace for sign-in.
  "identity.serviceaccount", // A service account with its own identity and credentials.
  "identity.signingkey", // A key used by the workspace to sign identity tokens.
  "identity.grant", // A person's delegation to a specific app in an organization.
  "identity.grant.item", // One independently revocable act and resource item in an app grant.
  "organization.organization", // An organization whose directory, membership and settings have a common scope.
  "organization.member", // A membership and role in an organization.
  "organization.group", // A directory group, its members and its administrators.
  "organization.invitation", // An invitation to become an organization member.
  "organization.domain", // A domain registered or verified by the organization.
  "organization.directory", // Directory entries and mention cards for people, groups and agents.
  "authorization.grant", // An access grant on a resource under the authorization module's rules.
  "authorization.approval", // An approval request for access to protected content.
  "authorization.protection", // The protection rules attached to a workspace resource.
  "localization.catalog", // A language catalog, its text overrides and publication history.
  "localization.glossary", // The organization's glossary for consistent terminology.
  "localization.preferences", // Language, region and time zone preferences and their resolution.
  "region.region", // A deployment region available for storage or processing.
  "region.assignment", // An organization's assigned region and effective residency policy.
  "region.migration", // A planned or active move of an organization between regions.
  "media.image", // An image project managed by the media editor.
  "media.video", // A video project managed by the media editor.
  "notifications.device", // A device registration that receives workspace push messages.
  "notifications.notification", // An individual notification delivered to a recipient.
  "notifications.preference", // The recipient's notification preferences.
  "notifications.notice", // An announcement sent to a selected workspace audience.
  "outbound.sender", // The configured outbound mail sender and its test delivery.
  "nextcloud.account", // A person's workspace connection to a Nextcloud account.
  "translation.preference", // The caller's automatic translation settings.
  "workspace.deployment", // A deployment's operating status, configuration checks and available services.
  "workspace.module", // An installed module, its service status and organization enablement.
  "workspace.catalog", // The workspace's published capability and event type descriptions.
  "workspace.skill", // Agent guidance published by this workspace installation.
  "workspace.event", // An occurrence in the workspace event stream.
  "workspace.subscription", // A subscription to workspace events, including its callback and signing credentials.
  "workspace.delivery", // The delivery of a workspace event to a subscriber.
  "workspace.task", // A queued task, its execution state and authorized result.
  "workspace.queue", // A queue of background work and its operating state.
  "workspace.result", // An authorized continuation of a workspace capability result.
  "workspace.cluster", // The workspace cluster and its deployment settings.
  "workspace.node", // A machine registered as a cluster member.
  "workspace.token", // A token issued to let a machine join the cluster.
  "workspace.restore", // A deployment restore and the hold on resuming normal operations.
  "workspace.journal", // The revocation journal checked after a deployment restore.
] as const;
export type GrantResourceKind = typeof grantResourceKinds[number];

export function isGrantAct(value: string): value is GrantAct {
  return grantActs.some(act => act === value);
}

export function isGrantResourceKind(value: string): value is GrantResourceKind {
  return grantResourceKinds.some(kind => kind === value);
}

type Resource = { kind: string; id?: string };
type Audience = "organization" | string[];

export interface GrantItem {
  id: string;
  grant: string;
  acts: string[];
  resource: Resource;
  audience?: Audience;
  expiresAt?: number;
  confirm: boolean;
  source: "consent" | "administrator" | "policy";
  grantedBy: string;
  createdAt: number;
  usedAt?: number;
  revokedAt?: number;
}
export interface AuthorizationDetail {
  type: typeof authorizationDetailType;
  actions: string[];
  locations?: string[];
  resource: Resource;
  audience?: Audience;
  duration?: GrantDuration;
}

const id = { type: "string", minLength: 1, pattern: "\\S" };
const names = { type: "array", minItems: 1, uniqueItems: true, items: id };
const resource = { type: "object", additionalProperties: false, required: ["kind"], properties: { kind: id, id } };
const audience = { anyOf: [{ const: "organization" }, names] };
const time = { type: "integer", minimum: 0 };
export const grantItemSchema = {
  type: "object", additionalProperties: false, required: ["id", "grant", "acts", "resource", "confirm", "source", "grantedBy", "createdAt"],
  properties: { id, grant: id, acts: names, resource, audience, expiresAt: time, confirm: { type: "boolean" },
    source: { enum: ["consent", "administrator", "policy"] }, grantedBy: id, createdAt: time, usedAt: time, revokedAt: time },
};
export const authorizationDetailsSchema = {
  type: "array", minItems: 1, uniqueItems: true, items: {
    type: "object", additionalProperties: false, required: ["type", "actions", "resource"],
    properties: { type: { const: authorizationDetailType }, actions: names, locations: names, resource, audience, duration: { enum: grantDurations } },
  },
};
const validate = new Ajv().compile<AuthorizationDetail[]>(authorizationDetailsSchema);
export function validAuthorizationDetails(value: unknown): value is AuthorizationDetail[] {
  return validate(value);
}

export function grantEnd(duration: GrantDuration, now: () => number): number | undefined {
  if (duration === "once" || duration === "until_revoked") return undefined;
  return now() + Number(duration.slice(1, -1)) * 86_400_000;
}

export function approvedGrantItem(detail: AuthorizationDetail, duration: GrantDuration,
  identity: Pick<GrantItem, "id" | "grant" | "grantedBy">, now: () => number): GrantItem {
  const createdAt = now();
  const expiresAt = grantEnd(duration, () => createdAt);
  return { ...identity, acts: [...detail.actions], resource: { ...detail.resource }, ...(detail.audience ? { audience: detail.audience } : {}),
    ...(expiresAt === undefined ? {} : { expiresAt }), confirm: false, source: "consent", createdAt };
}
