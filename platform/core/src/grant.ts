import { Ajv } from "ajv";
import type { CapabilityAct } from "./capability.ts";

export const authorizationDetailType = "open_workspace_grant";
export const grantDurations = ["once", "P1D", "P7D", "P30D", "P90D", "until_revoked"] as const;
export type GrantDuration = typeof grantDurations[number];

/**
 * How long a person may trust a terminal, chosen when they confirm its device sign-in (requirements-agent-permissions.md,
 * section 11, item 23). While it is trusted, a rule that says "ask first" counts as the person's own asking for the
 * calls through that grant; a rule that forbids still forbids. The organization sets the default and the longest.
 */
export const trustDurations = ["PT1H", "PT8H", "P1D", "P7D"] as const;
export type TrustDuration = typeof trustDurations[number];
const HOUR = 60 * 60 * 1000;
export const trustDurationMs: Record<TrustDuration, number> = { PT1H: HOUR, PT8H: 8 * HOUR, P1D: 24 * HOUR, P7D: 7 * 24 * HOUR };
/** The organization's longest trust: one of the durations, or `off`, which offers none and ends every trust at its next call. */
export const trustMaximums = ["off", ...trustDurations] as const;
export type TrustMaximum = typeof trustMaximums[number];

// Grants pair an act with a resource kind (AGP-021, AGP-025). Reuse the same act across kinds.
export const grantActs = [
  "reach", // Browse Drive, folder or file metadata to locate a resource.
  "read", // Read the named resource, including Mail attachments, Chat voice messages or Knowledge passages and summaries.
  "search", // Search the specified Knowledge sources for matching passages or entities.
  "create", // Create a resource, such as a Calendar event, Chat room or To-dos list.
  "edit", // Change the content or properties of a resource, such as an Office file, event, contact or flow.
  "change", // Change a workspace setting.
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
  "change_guests", // Change a Calendar event's guest list.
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
  "speak", // Say something aloud in a live call as the agent appointed to it.
  "host", // Start or moderate a call, including admissions, participant restrictions and ending the call.
  "record", // Start or stop recording a call.
  "transcribe", // Turn a voice message or call recording into a transcript.
  "send_minutes", // Deliver a meeting's minutes to the selected recipients.
  "assign", // Assign a to-do to another person.
  "run_once", // Start one flow, agent run, task or planned region migration.
  "enable", // Turn on a resource, including a flow's continuous execution or an organization's app.
  "disable", // Turn off a resource, including a flow's continuous execution or an organization's app.
  "turn", // Turn a workspace module on or off.
  "resume", // Continue paused work, retry a task or release a deployment's restore hold.
  "cancel", // Stop pending or running work, such as a task, upload or migration.
  "use_connection", // Use a specified connection to access its service.
  "send_external", // Send data to an outside service or agent through a connection.
  "call_paid", // Invoke a metered workspace capability.
  "spend", // Call a model under its named models.use grant, in addition to the capability's own act.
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
] as const;
export type GrantAct = typeof grantActs[number];

// A boolean says whether the resource is stored. The "fixture" marker denotes a stored kind reserved for tests.
const resourceKindFlags = {
  "drive.drive": true, // A shared drive and its membership.
  "drive.folder": true, // A folder whose grant can cover its current descendants.
  "drive.file": true, // A Drive file, including the main Office document edited through its file id.
  "drive.draft": true, // A person's unsaved changes kept beside a Drive file.
  "drive.source": true, // An outside file source that Drive can browse or mount.
  "drive.upload": true, // A resumable upload to Drive.
  "drive.label": true, // An organization-defined classification label and its fields.
  "drive.approval": true, // A version-bound approval request on a Drive file.
  "approvals.template": true, // An approval template with its versioned form, chain rules, and reporting binding.
  "approvals.request": true, // An approval request record with its form values, chain steps, and discussion.
  "approvals.delegate": true, // An approver's away delegation rule for routing approvals while away.
  "projects.decision": true, // A first-class working decision with versioned options, pinned materials, recommendations, rationale and linked actions (Part Z).
  "projects.proposal": true, // A proposed decision from minutes, chat, comments or assistant suggestions awaiting human confirmation (Z.2).
  "projects.type": true, // An organization decision type template defining required materials, rationale rules, review cadence, retention, and outcome steps (Z.10).
  "projects.review": true, // A scheduled or completed post-decision expected-vs-actual review record (Z.7).
  "projects.hold": true, // A decision or project legal hold preserving decisions, rationale, evidence, and pinned material versions past retention (Z.9).
  "projects.measures": true, // Aggregate S.1-protected decision value measures by type, department, and process (Z.11).
  "projects.policy": true, // Approved locked organization or department policy in force with effective dates (BP84-Lite).
  "projects.project": true, // A first-class Project container with participants, resource bindings, advisor findings, watches, and flexible reports (ADR 0117).
  "drive.storage": true, // A person's own pooled storage usage and effective quota summary.
  "office.input": false, // Content supplied by the caller without a stored Office file.
  "office.part": true, // A protected part inside an Office document: a range, a sheet, a section, a slide or an element (decision 0095).
  "office.worktree": true, // A branch of an Office document that can be edited and submitted for merge.
  "office.export": true, // The provenance and format of an exported Office file.
  "office.branding": true, // An organization's default document branding and themes.
  "office.preference": true, // The caller's personal Office editor preferences.
  "office.template": true, // An organization template in the template gallery.
  "sites.site": true, // A Site with its files, draft, previews, releases and publication audience.
  "sites.binding": true, // A Site's binding to a spreadsheet, including the records it exposes.
  "sites.proposal": true, // A proposed change awaiting review by a Site editor.
  "sites.home": true, // An organization's designated home Site and its navigation and publishers.
  "forms.form": true, // A Form bound 1:1 to a smart table, its questions, sections, theme, quiz rules and publishing settings.
  "forms.response": true, // A single response submitted to a Form, its answers, score and grading state.
  "forms.policy": true, // Organization, department and group policy settings governing Forms publishing, anonymity, uploads and retention.
  "knowledge.profile": true, // A person’s own evidence for expertise suggestions.
  "knowledge.notebook": true, // A research notebook, its selected sources and its saved briefing notes.
  "knowledge.source": true, // An indexed source against which Knowledge may search.
  "knowledge.passage": true, // A passage at a particular source and revision.
  "knowledge.summary": true, // A Knowledge answer or summary derived from authorized passages.
  "knowledge.entity": true, // A Knowledge graph entity and its visible relations.
  "knowledge.ontology": true, // The types of entity and relation declared to Knowledge.
  "knowledge.conflict": true, // A detected conflict between two sources asserting different values for a knowledge fact over overlapping valid time.
  "mail.mailbox": true, // A personal or shared mailbox, its folders, membership and sending identity.
  "mail.account": true, // A connection between the workspace and a mail account.
  "mail.import": true, // One migration chosen by ID in the organization.
  "mail.server": true, // The configured mail route managed by administrators.
  "mail.thread": true, // A conversation in a particular mailbox.
  "mail.message": true, // An individual message, including its original and remote content.
  "mail.attachment": true, // An attachment to a particular Mail message.
  "mail.draft": true, // An unsent message in a particular mailbox.
  "mail.label": true, // A mailbox label that can be applied to messages.
  "mail.delivery": true, // A record of a Mail message's delivery and status.
  "mail.binding": true, // The administrative binding between workspace identities and mail accounts.
  "calendar.booking": true, // A single confirmed reservation managed by its verified recipient.
  "calendar.bookingpage": true, // Only the published page and the ability to book a guest slot on it.
  "calendar.calendar": true, // A calendar, including its sharing and the intervals exposed by free/busy lookup.
  "calendar.event": true, // An event or occurrence in a calendar, including its guest list.
  "calendar.invitation": true, // An invitation to a Calendar event or occurrence.
  "calendar.businesscalendar": true, // Working days, holidays and working hours used for scheduling.
  "calendar.timezone": true, // Calendar's time zone data for interpreting dates and times.
  "todos.list": true, // A To-dos list and its sharing settings.
  "todos.todo": true, // A to-do, including its assignee, steps and planned time.
  "contacts.list": true, // A list in the caller's address book.
  "contacts.contact": true, // An address book contact that may be looked up, edited or exported.
  "contacts.external": true, // Administrator-managed shared external contacts of the organization.
  "chat.target": true, // A fixed outside chat destination an administrator made available for posting.
  "chat.forwardrule": true, // A fixed rule that forwards future messages of one Chat conversation.
  "chat.conversation": true, // A Chat room or direct conversation, its timeline and membership.
  "chat.thread": true, // A reply thread rooted at a particular Chat message.
  "chat.message": true, // A Chat message, including its reactions, mentions and linked files.
  "chat.voice": true, // The audio of a Chat voice message.
  "chat.preference": true, // The caller's Chat preferences.
  "meet.meeting": true, // A scheduled or instant meeting, its guests and access rules.
  "meet.session": true, // An occurrence of a meeting, including its meeting chat.
  "meet.preference": true, // The caller's Meet device, enhancement and recording preferences.
  "rtc.call": true, // The live call shared by Chat and Meet, including its participants and host controls.
  "recording.recording": true, // A call recording and its exportable media.
  "transcription.transcript": true, // The transcript of a recording and its source revision.
  "minutes.summary": true, // A meeting's minutes derived from its transcript.
  "automation.flow": true, // A flow definition, its revisions, triggers and continuous execution setting.
  "automation.run": true, // One execution of a flow, including its steps and waiting state.
  "automation.connection": true, // A particular connection with its credentials, allowed users and operations.
  "automation.dataconnection": true, // A layered database or HTTP data sync connection (organization, department or personal).
  "automation.datanode": true, // A published data sync node, its immutable versions and hierarchical access grants.
  "automation.webhook": true, // An incoming HTTP webhook endpoint bound to a flow starter, with its signing secret and schema.
  "automation.connector": true, // A connector definition describing an outside service and how it is accessed.
  "automation.approval": true, // An administrator's approval for a flow to use a connection.
  "automation.decision": true, // A decision or judgment requested or recorded during a flow.
  "automation.catalog": true, // The functions, starters and templates available for building flows.
  "models.model": true, // A workspace model and its catalog metadata or preset.
  "models.connection": true, // A connection from Models to a particular model provider.
  "models.use": true, // A module's named use of a workspace model, with its routing and cost.
  "models.feature": true, // A workspace AI feature and the model uses it enables.
  "models.policy": true, // Rules on model selection, processing and data use.
  "models.budget": true, // A spending limit or quota for workspace model calls.
  "models.usage": true, // Recorded model usage and cost.
  "models.preference": true, // A person's model or voice preferences.
  "models.learning": true, // Learning capture policies, dataset definitions, releases, exports, erasures, evaluations and rollouts.
  "models.release": true, // AI configuration release, sandbox replay, department rollout, A/B experiment, promotion and rollback (BP59 Part M).
  "models.trace": true, // Automatic redacted model call trace for process diagnosis and specialist evaluation (BP59 Part M.6).
  "models.task": true, // Task card under a model use, with schema, metric, specialist binding and training readiness (BP59 Part M.7 / L.4).
  "models.process": true, // Discovered or declared business process, outcome measures, SLOs and process map (BP59 Part M.2).
  "models.asset": true, // Organization-owned trained specialist model or adapter asset with license and sensitivity governance (BP59 Part L.7).
  "models.disclosure": true, // AI-generated content disclosure policy, C2PA/GB 45438-2025 provenance inspection, and disclosure audit records (BP65 Requirement W).
  "copilot.agent": true, // A person's or organization's Workspace Agent and its operating state.
  "copilot.profile": true, // The assistant profile and instructions for a person or organization.
  "copilot.policy": true, // Rules governing an agent's actions and automatic approvals.
  "copilot.context": true, // The application context made available to Copilot.
  "copilot.memory": true, // A memory saved by or for a person's assistant.
  "copilot.session": true, // A Copilot conversation and its saved history.
  "copilot.run": true, // A single Copilot run with its input, output and control messages.
  "copilot.activity": true, // A recorded act in an agent's activity history.
  "copilot.skill": true, // An assistant skill, its template and its publication state.
  "copilot.pending_change": true, // A unified pending change (document worktree or confirmation request) awaiting review.
  "copilot.injection_flag": true, // An untrusted content source flagged for prompt-injection review.
  "copilot.feedback": true, // Explicit or implicit feedback on an AI output and its evaluation candidates (BP69 Requirement X).
  "copilot.feedback_request": true, // A scoped, time-boxed Level 3 feedback request created by an administrator (BP69 Requirement X).
  "admin.setting": true, // A named deployment, organization or group setting and its history.
  "admin.setup": true, // The steps of the first set-up and what is left of them for an organization.
  "admin.brand": true, // The organization's brand, images and launcher settings.
  "admin.interface": true, // The organization's interface pack and default color palette.
  "admin.audit": true, // The organization's audit records, including exportable history.
  "admin.report": true, // Organization trend, app adoption and member activity reports.
  "admin.alert": true, // Organization security alerts and administrator triage decisions.
  "admin.export": true, // An organization data export job and its downloadable archive.
  "admin.import": true, // A file-based export import job (dry-run preview and queued execution).
  "admin.retention": true, // Organization retention rules, legal holds and policy deletion checks.
  "admin.security.posture": true, // Organization and deployment security posture recommendations and score.
  "admin.storage": true, // Organization pooled storage overview, per-user and per-shared-drive quotas and cleanup recommendations.
  "admin.indexing": true, // An indexing control for one module or place.
  "admin.role": true, // A prebuilt or custom administrative role definition built from declared module privileges (BP57).
  "admin.role.assignment": true, // A scoped assignment of an administrative role to a user or group over the organization or departments (BP57).
  "admin.incident": true, // Correlated operational incidents, secretary diagnosis, remediation actions, and runbook effectiveness tracking (Part O).
  "admin.patrol": true, // Daily operational patrol runs, health checks, and predictive resource warnings (Part O).
  "admin.emergencystop": true, // Organization-wide emergency stop state pausing proactive agent wakes and automatic remediations (Part O).
  "admin.feedback": true, // Member-submitted product feedback issue with optional edited screenshot (BP82, RD.3).
  "identity.account": true, // A workspace sign-in account and its recovery options.
  "identity.credential": true, // An account's password, passkey or second factor.
  "identity.session": true, // A sign-in or embedded session and its permitted resources.
  "identity.transport": true, // Encrypted connection policy and transport posture for sign-in and API calls.
  "identity.browser": true, // A browser registered for access from an approved device.
  "identity.app": true, // An app connected by a person or governed by an organization's trust policy.
  "identity.ssoapp": true, // A relying party registered to use the workspace for sign-in.
  "identity.ssoprovider": true, // An external OIDC or SAML 2.0 identity provider configured for an organization.
  "identity.scim.token": true, // An organization-scoped inbound SCIM 2.0 bearer token.
  "identity.sharedagent": true, // A shared agent's profile and explicit maintenance assignments.
  "identity.serviceaccount": true, // A service account with its own identity and credentials.
  "identity.signingkey": true, // A key used by the workspace to sign identity tokens.
  "identity.grant": true, // A person's delegation to a specific app in an organization.
  "identity.grant.item": true, // One independently revocable act and resource item in an app grant.
  "identity.agent": true, // One of a person's agents as My agents lists it, with its pause.
  "identity.activity": true, // What a person's agents did for them, by task, and its undo.
  "identity.delegation": true, // An agent's appointment to one call or space, with its lists and its end (AX1).
  "organization.organization": true, // An organization whose directory, membership and settings have a common scope.
  "organization.member": true, // A membership and role in an organization.
  "organization.department": true, // A department node in an organization's tree, its heads and its members.
  "organization.adminscope": true, // A delegated department administrator scope binding.
  "organization.role": true, // A functional organization role with department holders, approval limit and separation of duties (BP57).
  "organization.group": true, // A directory group and its members.
  "organization.audience": true, // An administrator-managed preset sharing audience backed by groups or departments.
  "organization.invitation": true, // An invitation to become an organization member.
  "organization.domain": true, // A domain registered or verified by the organization.
  "organization.trusteddomain": true, // A partner domain trusted for external sharing, guest invitations and outside messaging.
  "organization.directory": true, // Directory entries and mention cards for people, groups and agents.
  "organization.privacy": true, // Organization privacy settings such as minimum group size for people dashboards (Part S.1).
  "authorization.grant": true, // An access grant on a resource under the authorization module's rules.
  "authorization.review": true, // Cross-app access review queries and audit exports (BP57 Step D).
  "authorization.approval": true, // An approval request for access to protected content.
  "authorization.protection": true, // The protection rules attached to a workspace resource.
  "authorization.decision_rights": true, // Decision rights rules, delegation limits and daily usage counters in unified authorization (BP74).
  "authorization.goal_initiation_policy": true, // Organization Project initiation scope policy (everyone vs scoped groups, departments, and users; ADR 0117).
  "localization.catalog": true, // A language catalog, its text overrides and publication history.
  "localization.glossary": true, // The organization's glossary for consistent terminology.
  "localization.preferences": true, // Language, region and time zone preferences and their resolution.
  "region.region": true, // A deployment region available for storage or processing.
  "region.assignment": true, // An organization's assigned region and effective residency policy.
  "region.migration": true, // A planned or active move of an organization between regions.
  "media.image": true, // An image project managed by the media editor.
  "media.video": true, // A video project managed by the media editor.
  "notifications.device": true, // A device registration that receives workspace push messages.
  "notifications.notification": true, // An individual notification delivered to a recipient.
  "notifications.preference": true, // The recipient's notification preferences.
  "notifications.notice": true, // An announcement sent to a selected workspace audience.
  "notifications.attention": true, // Unified attention items, preferences, escalation sweeps, P0 cap alerts, and aggregate K.9 metrics.
  "outbound.sender": true, // The configured outbound mail sender and its test delivery.
  "nextcloud.account": true, // A person's workspace connection to a Nextcloud account.
  "translation.preference": true, // The caller's automatic translation settings.
  "workspace.deployment": true, // A deployment's operating status, configuration checks and available services.
  "workspace.module": true, // An installed module, its service status and organization enablement.
  "workspace.setting": true, // A workspace configuration setting managed by administrators.
  "workspace.catalog": true, // The workspace's published capability and event type descriptions.
  "workspace.skill": true, // Agent guidance published by this workspace installation.
  "workspace.event": true, // An occurrence in the workspace event stream.
  "workspace.subscription": true, // A subscription to workspace events, including its callback and signing credentials.
  "workspace.delivery": true, // The delivery of a workspace event to a subscriber.
  "workspace.task": true, // A queued task, its execution state and authorized result.
  "workspace.queue": true, // A queue of background work and its operating state.
  "workspace.result": true, // An authorized continuation of a workspace capability result.
  "workspace.request": true, // A request for a grant, a confirmation, access or an exception, and its decision.
  "workspace.cluster": true, // The workspace cluster and its deployment settings.
  "workspace.node": true, // A machine registered as a cluster member.
  "workspace.token": true, // A token issued to let a machine join the cluster.
  "workspace.restore": true, // A deployment restore and the hold on resuming normal operations.
  "workspace.journal": true, // The revocation journal checked after a deployment restore.
  "test.fixture": "fixture", // A resource a test module exposes for reading or editing.
} as const;
export type GrantResourceKind = keyof typeof resourceKindFlags;
export const grantResourceKinds = Object.keys(resourceKindFlags) as readonly GrantResourceKind[];

export function isGrantAct(value: string): value is GrantAct {
  return grantActs.some(act => act === value);
}

export function isGrantResourceKind(value: string): value is GrantResourceKind {
  return Object.hasOwn(resourceKindFlags, value);
}

export function grantVocabularyProblems(acts: readonly CapabilityAct[]): string[] {
  const problems: string[] = [];
  for (const { act, resource } of acts) {
    if (!isGrantAct(act)) problems.push(`unknown grant act "${act}"`);
    if (!isGrantResourceKind(resource)) problems.push(`unknown grant resource kind "${resource}"`);
  }
  return problems;
}

/** Only a kind explicitly declared as caller-supplied can skip the stored-resource grant check. */
export function isStoredGrantResourceKind(kind: string): boolean {
  return !isGrantResourceKind(kind) || resourceKindFlags[kind] !== false;
}

export function isFixtureGrantResourceKind(kind: string): boolean {
  return isGrantResourceKind(kind) && resourceKindFlags[kind] === "fixture";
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

/**
 * Every act on every kind of resource the person can reach, within the scopes of the app's grant. It is what an app
 * that asks for scopes alone is given when the person approves: most OAuth and MCP clients send no authorization
 * details. It is an item like any other, so it is listed, ends and is taken back; no request may name it.
 */
export const everything = "*";
export const scopeWideDetail: AuthorizationDetail = { type: authorizationDetailType, actions: [everything], resource: { kind: everything } };
export const isScopeWide = (item: Pick<GrantItem, "acts" | "resource">) => item.resource.kind === everything && item.resource.id === undefined;
/** Whether an item allows the act on the kind. The scope-wide item allows each; its scopes still bound it. */
export const itemAllows = (item: Pick<GrantItem, "acts" | "resource">, act: string, kind: string) =>
  isScopeWide(item) ? item.acts.includes(everything) || item.acts.includes(act) : item.resource.kind === kind && item.acts.includes(act);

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
