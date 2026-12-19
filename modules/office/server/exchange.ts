import { OFFICE_UPLOAD_PASSAGES, PASSAGE_SOURCES, PDF_PASSAGES } from "@open-workspace/server-core/knowledge";
import { indexPdf } from "./knowledge-pdf.ts";
import { addPassage, officePassages } from "./knowledge.ts";
import { officeCanonicalPassages } from "./knowledge-canonical.ts";
import { mkdir } from "node:fs/promises";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { resolve } from "node:path";
import { UniverInstanceType } from "@univerjs/core";
import type { IBoardData } from "@univerjs-pro/boards";
import { UniverCommentEndpoint } from "@univerjs-pro/collaboration-comment-endpoint";
import { UniverCommentService } from "@univerjs-pro/collaboration-comment-service";
import { UniverHistoryEndpoint } from "@univerjs-pro/collaboration-history-endpoint";
import { UniverHistoryService } from "@univerjs-pro/collaboration-history-service";
import { UniverExchangeEndpoint } from "@univerjs-pro/collaboration-exchange-endpoint";
import { UniverExchangeService } from "@univerjs-pro/collaboration-exchange-service";
import { LocalFileBlobStore } from "@univerjs-pro/collaboration-file-blob-local";
import { UniverFileEndpoint } from "@univerjs-pro/collaboration-file-endpoint";
import { FileError, FileSource, UniverFileService } from "@univerjs-pro/collaboration-file-service";
import { CollabError, UniverCollabService } from "@univerjs-pro/collaboration-service";
import { createNodeTransport } from "@univerjs-pro/collaboration-transport-node";
import { configureExchange, ExchangeFormat, exportToBuffer, getExportQuota, importBuffer } from "@univerjs-pro/exchange-node";
// Registers PDF conversion; without it PDF tasks fail with UNSUPPORTED_FORMAT.
import "@univerjs-pro/exchange-node/pdf";
import type { FileAiDisclosureSummary } from "@open-workspace/core/ai-disclosure";
import { routes, type ModuleStatus } from "@open-workspace/core/api";
import { UNIVER_LICENSE as BUNDLED_BROWSER_LICENSE } from "@open-workspace/core/license";
import { translateSettings, type ConfigDefinition } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { fileLockRefusalMessage } from "@open-workspace/core/drive-approvals";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { partNamesInText } from "@open-workspace/core/file-parts";
import { randomUUID } from "node:crypto";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { agentCall } from "@open-workspace/server-core/agents";
import { EMOJI_CATALOG } from "@open-workspace/server-core/emoji";
import { AI_DISCLOSURE_PORT, inspectAiProvenance, MAX_AI_INSPECT_BYTES } from "@open-workspace/server-core/ai-disclosure";
import { BUS } from "@open-workspace/server-core/bus";
import { CAPABILITIES, contextFor } from "@open-workspace/server-core/capabilities";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { reviewHeld } from "@open-workspace/server-core/document-review";
import { callerOf, DOCUMENTS, EDITOR_SNAPSHOTS, PARTS_IN_USE } from "@open-workspace/server-core/documents";
import { BLOB_STORAGE } from "@open-workspace/server-core/storage";
import { EVENTS } from "@open-workspace/server-core/events";
import { toolChanges } from "./tool-changes.ts";
import { officeEvents } from "./tools/events.ts";
import { NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { mayReadMention } from "./tools/mentionable.ts";
import { watchCommentMentions } from "./comment-mentions.ts";
import { OFFICE_COMMENTS, officeComments } from "./comments.ts";
import { registerCommentDelivery } from "./knowledge-comment-delivery.ts";
import { assignmentEvents } from "./base-assignments.ts";
import { registerCommitDelivery } from "./commit-delivery.ts";
import { OFFICE_REPOSITORY } from "./locale/repository.ts";
import { WORKTREE_ENGINE } from "./review/engine.ts";
import { reviewHolds, worktreesOffered } from "./review/holds.ts";
import { guardWorktrees, sdkWorktrees } from "./review/sdk.ts";
import { worktreeHidden } from "./review/service.ts";
import { UniverCollabWorktreeEndpoint } from "@univerjs-pro/collaboration-worktree-endpoint";
import { UniverCollabWorktreeService } from "@univerjs-pro/collaboration-worktree-service";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { SERVICE_ACCOUNTS } from "@open-workspace/server-core/service-accounts";
import { peopleOf } from "./people.ts";
import { TASKS } from "@open-workspace/server-core/tasks";
import { SettingError, turnedOffReason, WHOLE_FILE, type ServerModule } from "@open-workspace/server-core/module";
import { isAllowedOrigin, parseTrustedProxies, requestTransport } from "@open-workspace/server-core/transport";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { CommentUpdateEventType, type UnitAction, type UniverType } from "@univerjs/protocol";
import { checklistCommitDatabase, checklistSubmission } from "./checklist-commit.ts";
import { brandedBlankSnapshot, readBrandingDefaults } from "./branding.ts";
import { COLLABORATION, createMeetingHistoryWrapper, isFileUnit, setUpCollaboration, unitTypes } from "./collaboration.ts";
import { EMBEDDED_FILES, pictureParts } from "./embedded-files.ts";
import { EXPORT_READS, exportReadsGuarded, partsFileStore, UNIT_HINT } from "./embedded-parts.ts";
import { partRecorder } from "./parts.ts";
import { inlinePicturesToParts, namedInHistory } from "./pictures.ts";
import { forgetPicturesMoved, movePictures } from "./pictures-move.ts";
import { CALL_PRESENTATIONS, PRESENTATION_COLLAB } from "@open-workspace/server-core/call-presentations";
import { PENDING_CHANGES_PORT } from "@open-workspace/server-core/pending-changes";
import { AGENT_ACCOUNTS } from "@open-workspace/server-core/agents";
import { APPROVAL_BASE_RECORD_LOCKS, BASE_RECORD_LOCKS } from "@open-workspace/server-core/office-tables";
import { coverClient } from "./covers/client.ts";
import { additionalExports } from "./additional-exports.ts";
import { DOCUMENT_EXPORT, documentExporter, queuedConversions } from "./conversions.ts";
import { mediaTypes } from "./tools/export.ts";
import { notifySheetSnapshots } from "./knowledge-sheet-replay.ts";
import { officeUploadPassages } from "./knowledge-uploads.ts";
import { COLLABORATION_STORAGE } from "./storage.ts";
import { collaborationCapabilities, collaborationNodes } from "./cluster.ts";
import { licenseMeasures, managedOfficeLicense, officeLicense, officeLicenseSetting } from "./managed-license.ts";
import settingsZhCN from "./settings.zh-CN.ts";

/**
 * Where the collaboration service works on open documents. Worker threads keep a heavy document from holding up the
 * server, and are the default. The server's own thread starts at once and uses less memory, which suits a small
 * deployment and the tests: a worker still loading its packages when the process ends takes Node down with it
 * (a Node 22 defect in loading ES modules from CommonJS, which termination interrupts).
 */
const settings: ConfigDefinition[] = [officeLicenseSetting, {
  key: "exchange.unitRuntime", version: 1, type: "enum", options: ["worker", "in-process"], label: "Where documents are worked on",
  description: "Where the collaboration service applies changes to open documents and exports read them: worker, in threads of their own, or in-process, in the server's own thread.",
  default: "worker", scopes: [], effect: "restart",
}, {
  key: "exchange.unitWorkers", version: 1, type: "integer", label: "Document threads",
  description: "How many threads work on documents when they are worked on in workers. 0 lets the collaboration service choose from the processors and memory there are.",
  default: 0, minimum: 0, maximum: 64, scopes: [], effect: "restart",
}];

/**
 * Office and PDF conversion. It assembles the Univer Server SDK the way the official exchange example does
 * (dream-num/univer-collaboration-examples, examples/exchange): a collaboration Service, a File Service that
 * keeps uploads and export results, and an Exchange Service that converts files in this process. The editors
 * reach it through the routes under /universer-api, which the SDK's endpoints define. The SDK keeps its records
 * with the database the deployment chose, and uploads and results in its store of bytes (storage.ts).
 */
export const exchange: ServerModule = {
  manifest: {
    notificationResources: [{ app: "office", type: "drive.file" }],
    attentionKinds: [{
      id: "exchange.comment.reply",
      defaultLevel: "P2",
      decision: false,
      p0Criteria: "Never P0. A reply is informational.",
      description: "A new reply to one of the recipient's comments in an Office file.",
    }, {
      id: "exchange.comment.created",
      defaultLevel: "P2",
      decision: false,
      p0Criteria: "Never P0. A followed file comment is informational.",
      description: "A new comment in an Office file the recipient subscribed to.",
    }, {
      id: "exchange.document.edited",
      defaultLevel: "P3",
      decision: false,
      p0Criteria: "Never P0. A followed file edit notice is informational.",
      description: "A content edit in an Office file the recipient subscribed to.",
    }],
    id: "exchange", version: "0.1.0", platform: 1, requires: [COLLABORATION_STORAGE, CONFIGURATION], optional: [{ ...NOTIFICATIONS, lookup: "on-use" }, DOCUMENTS, EMOJI_CATALOG, BLOB_STORAGE, PARTS_IN_USE, MEMBERSHIPS, SERVICE_ACCOUNTS, { ...AGENT_ACCOUNTS, lookup: "on-use" }, TASKS, EVENTS, PASSAGE_SOURCES, BUS, OFFICE_REPOSITORY, CAPABILITIES, SERVER_SKILLS, { ...CALL_PRESENTATIONS, lookup: "on-use" }, { ...PENDING_CHANGES_PORT, lookup: "on-use" }, { ...BASE_RECORD_LOCKS, lookup: "on-use" }, { ...APPROVAL_BASE_RECORD_LOCKS, lookup: "on-use" }, { ...AI_DISCLOSURE_PORT, lookup: "on-use" }, AUTHORIZATION, AUDIT_LOG],
    events: Object.values(assignmentEvents),
    provides: [COLLABORATION, OFFICE_COMMENTS, DOCUMENT_EXPORT, EDITOR_SNAPSHOTS, WORKTREE_ENGINE, OFFICE_UPLOAD_PASSAGES, PDF_PASSAGES, PRESENTATION_COLLAB, EMBEDDED_FILES], configuration: translateSettings(settings, { "zh-CN": settingsZhCN }),
    privileges: [
      {
        id: "exchange.collaboration.read",
        name: "Collaboration runtime status",
        description: "Inspects document collaboration service health and runtime status.",
        acts: ["read"],
        resourceKinds: ["workspace.cluster"],
        capabilities: ["exchange.collaboration.get"],
        departmentScopable: false,
      },
      {
        id: "exchange.license.manage",
        name: "Deployment office license",
        description: "Inspects and configures the deployment-level Univer Pro collaboration license.",
        acts: ["read", "change"],
        resourceKinds: ["workspace.cluster"],
        capabilities: ["exchange.license.configure", "exchange.license.status"],
        departmentScopable: false,
        deploymentOnly: true,
      },
    ],
  },
  async start({ app, http, config, identify, allow, isOn }, services) {
    // Its runbooks for administrators' agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("exchange", new URL("../skills/", import.meta.url));
    const storage = services.get(COLLABORATION_STORAGE);
    const documents = services.find(DOCUMENTS);
    const memberships = services.find(MEMBERSHIPS);
    const serviceAccounts = services.find(SERVICE_ACCOUNTS);
    const agentAccounts = () => services.find(AGENT_ACCOUNTS);
    // People, service accounts, personal Workspace Agents, and delegated apps for Univer history & comments (ADR 0117).
    const peopleIn = peopleOf(memberships, serviceAccounts, agentAccounts);
    const tasks = services.find(TASKS);
    const events = services.find(EVENTS);
    const bus = services.find(BUS);
    const configuration = services.get(CONFIGURATION);
    const workers = await configuration.value<number>("exchange.unitWorkers") ?? 0;
    const runtime = await configuration.value<string>("exchange.unitRuntime") === "in-process"
      ? { execution: { mode: "in-process" as const } }
      : { execution: { mode: "worker" as const, ...(workers ? { workerCount: workers } : {}) } };
    // The folder sits directly in the data directory, where it was before the server had modules.
    await mkdir(config.data, { recursive: true });

    // The SDKs are handed the license here, the deployment's own or the development one that comes with
    // the repository.
    const loaded = await officeLicense(configuration, config.serverLicense);
    let { license, licenseKey } = loaded.pair;
    let source = loaded.source;
    let revision = loaded.revision;
    let refused = await configureExchange({ license, licenseKey }).then(() => false, () => true);
    if (refused && source === "host") throw new SettingError("The Univer license in UNIVER_LICENSE and UNIVER_LICENSE_KEY was not accepted. Correct the pair, or remove both to use the development license.");
    if (refused && source === "admin") {
      source = "rejected";
      ({ license, licenseKey } = config.serverLicense);
      refused = await configureExchange({ license, licenseKey }).then(() => false, () => true);
    }
    if (refused) await configureExchange({});
    // The service names the protected parts each change touches, for the checks of protected parts (PP1, parts.ts).
    const snapshots = services.find(PASSAGE_SOURCES)?.snapshotSaved;
    const database = checklistCommitDatabase(storage.database, storage.commitChecklist);
    const service = new UniverCollabService({
      dbAdapter: snapshots ? notifySheetSnapshots(database, snapshots, error => app.log.error(error)) : database,
      runtime, enableUnitPermissionAnalysis: true, ...(refused ? {} : { license, licenseKey }),
    });
    const fileDirectory = resolve(config.data, "files");
    // The SDK's own adapters keep what a conversion reads and writes, which they sweep after two hours, and the
    // pictures of before parts until they are moved (pictures-move.ts).
    const sdkFiles = {
      database: storage.files,
      // The deployment's object store when it has one (N1), the data directory's `files` folder otherwise.
      blobStore: storage.fileBlobs?.(fileDirectory) ?? new LocalFileBlobStore({ directory: fileDirectory }),
    };
    // A document's pictures are parts of its Drive file (OD2, decision 0093): the SDK's file service is answered from
    // them for every picture and attachment of a unit (embedded-parts.ts). Without Drive's parts, as in a test that
    // binds no documents, the SDK keeps them itself, as it did before.
    const driveBlobs = services.find(BLOB_STORAGE)?.area("blobs");
    const parts = documents?.partEntry && documents.putPart && driveBlobs ? { documents, blobs: driveBlobs } : undefined;
    // An export reads only pictures its caller may export (embedded-parts.ts, `exportReadsGuarded`): those of a document
    // of the caller's organization, or without Drive, of a unit of the caller's organization.
    const mayExport = async (customData: Record<string, unknown>, unit: string) => {
      const caller = customData.context as ExecutionContext | undefined;
      if (!caller) return false;
      if (!documents) {
        const held = await service.dbAdapter.getUnit({ userID: caller.actor.id, request: {}, customData: { trusted: true } }, unit).catch(() => undefined);
        return Boolean(held) && held!.metadata.workspace === caller.workspace;
      }
      return Boolean(await documents.entry(caller.workspace, unit)) && await documents.allowed(callerOf(caller), unit, "export");
    };
    const stored = parts ? partsFileStore({ legacy: sdkFiles, ...parts }) : sdkFiles;
    const fileService = new UniverFileService({ ...stored, database: exportReadsGuarded(stored.database, mayExport) });
    services.provide(EMBEDDED_FILES, parts ? {
      save: pictureParts(parts.documents, async (context, unit) => holds?.(context, unit)),
    } : {
      async save({ unitId, context, name, contentType, bytes }) {
        const record = await fileService.createFile({
          name, contentType, source: FileSource.UnitEmbedded, assign: unitId,
          content: (async function* () { yield bytes; })(),
        }, { userID: context.actor.id });
        return { fileId: record.fileID };
      },
      async remove(fileId, context) {
        await fileService.deleteFile(fileId, { userID: context.actor.id }).catch(() => undefined);
      },
    });
    // Versions and comments: names and pictures come from the organization the request works in.
    const userProvider = {
      async getUsers(userIDs: string[], { customData }: { customData: Record<string, unknown> }) {
        const context = customData.context as ExecutionContext | undefined;
        const people = context ? await peopleIn(context.workspace, userIDs, context.localization) : [];
        return userIDs.map((userID) => {
          const person = people.find((each) => each.id === userID);
          return { userID, name: person?.name ?? "", avatar: person?.picture ?? "", anonymous: false, canBindAnonymous: false, phone: "", email: person?.email ?? "", createTimestamp: 0 };
        });
      },
    };
    const meetingHistory = createMeetingHistoryWrapper(service, storage.history);
    const historyService = new UniverHistoryService({ collabService: service, dbAdapter: meetingHistory.dbAdapter, policy: meetingHistory.policy, userProvider });
    // Whom a comment mentions is read from what is written to the SDK's store (MN3).
    const commentMentions = watchCommentMentions(storage.comments);
    const commentService = new UniverCommentService({ database: commentMentions.store, userProvider });
    // On several machines the endpoint shares its rooms and session tickets through the bus (N4, cluster.ts).
    const nodes = collaborationNodes(service, bus, { log: (message) => app.log.warn(message) });
    const transport = createNodeTransport();
    const trustedProxy = parseTrustedProxies(config.trustedProxies ?? []);
    const stateChanging = new Set(["POST", "PUT", "PATCH", "DELETE"]);
    const setSecurityHeaders = (req: IncomingMessage, res: ServerResponse) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("X-Frame-Options", "DENY");
      res.setHeader("Cache-Control", "private, no-store");
      if (requestTransport(req, trustedProxy).encrypted) {
        res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
      }
    };
    // The SDK's routes are told who is asking the same way the workspace's own are, and in which organization:
    // every check behind them asks the workspace with that context (collaboration.ts).
    transport.use(async (context, next) => {
      setSecurityHeaders(context.incomingMessage, context.response);
      if (stateChanging.has(context.incomingMessage.method ?? "") && !isAllowedOrigin(context.incomingMessage, config.url, trustedProxy)) {
        context.response.writeHead(403, { "Content-Type": "application/json", "Cache-Control": "no-store" })
          .end(JSON.stringify({ code: "forbidden", message: "Cross-origin state-changing requests are not allowed." }));
        return;
      }
      const principal = await identify(context.incomingMessage);
      if (!principal || !principal.workspace) {
        context.response.writeHead(principal ? 403 : 401, { "Content-Type": "application/json" })
          .end(JSON.stringify({ message: principal ? "You are not a member of an organization in this workspace yet." : "Sign in to use the workspace." }));
        return;
      }
      // Where the organization turned this service off, nobody joins its documents (EXT-11).
      if (!await isOn(principal.workspace.id)) {
        context.response.writeHead(403, { "Content-Type": "application/json" }).end(JSON.stringify({ code: "not_enabled", message: turnedOffReason("exchange") }));
        return;
      }
      // A session begun while the bus is down would not hear what the other machines commit (CL-06).
      const busy = nodes.refusal(context.incomingMessage.url);
      if (busy) {
        context.response.writeHead(503, { "Content-Type": "application/json", "Retry-After": String(busy.retryAfter), "Cache-Control": "no-store" }).end(JSON.stringify(busy.body));
        return;
      }
      context.userID = principal.user.id;
      context.customData.context = contextFor(principal, "page");
      // A picture's address names its document, since a copy owns a picture of the same name (embedded-parts.ts).
      const address = new URL(context.incomingMessage.url ?? "/", "http://localhost");
      if (address.pathname.startsWith("/universer-api/file/")) {
        const unit = address.searchParams.get(UNIT_HINT);
        if (unit) context.customData[UNIT_HINT] = unit;
      }
      // Snapshots, changesets, history and tickets are kept by no cache, the browser's included (ENT-025).
      context.response.setHeader("Cache-Control", "private, no-store");
      await next();
    });
    // A process that stops ends its collaboration sessions first: the server would wait on them otherwise, and their
    // editors reconnect, through the way in, to a collab process that stays, from the revision they had (N4).
    const upgraded = new Set<Socket>();
    transport.useUpgrade(async (context, next) => {
      if (!isAllowedOrigin(context.incomingMessage, config.url, trustedProxy)) {
        return context.reject(403, "Cross-origin collaboration connections are not allowed.");
      }
      const principal = await identify(context.incomingMessage);
      if (!principal) return context.reject(401, "Sign in to use the workspace.");
      if (!principal.workspace) return context.reject(403, "You are not a member of an organization in this workspace yet.");
      if (!await isOn(principal.workspace.id)) return context.reject(403, turnedOffReason("exchange"));
      const busy = nodes.refusal(context.incomingMessage.url);
      if (busy) return context.reject(503, busy.body.message);
      const socket = context.incomingMessage.socket;
      upgraded.add(socket);
      socket.once("close", () => upgraded.delete(socket));
      await next();
    });
    app.addHook("preClose", async () => {
      for (const socket of upgraded) socket.destroy();
      upgraded.clear();
    });
    const endpoint = nodes.endpoint;
    const reviews = services.find(OFFICE_REPOSITORY);
    // A session that is not its person's own, an app's, a task's or a service account's, is decided by the pipeline
    // at each call, as a program's call on a route is (AGP-070): its grant's items on the file as they stand now.
    const registry = services.find(CAPABILITIES);
    const pipeline = registry && {
      admit: (context: ExecutionContext, capability: string, input: Record<string, unknown>) => registry.admitRoute(capability, input, context),
      admits: async (context: ExecutionContext, capability: string, input: Record<string, unknown>) => !(await registry.check(capability, input, context)).refusal,
    };
    const holds = reviews && reviewHolds(reviews, tasks, worktreesOffered(configuration), configuration, documents);
    const recordPart = partRecorder(services.find(AUDIT_LOG));
    const collaborating = setUpCollaboration({
      service, endpoint, history: historyService, comments: commentService, documents, memberships, serviceAccounts, agentAccounts,
      toolChanges: events && tasks ? toolChanges(storage.database, events, tasks) : undefined,
      runtime, log: (error) => app.log.error(error),
      reviewHolds: holds, ...(pipeline ? { pipeline } : {}),
      presentations: () => services.find(CALL_PRESENTATIONS),
      baseRecordLocks: () => services.find(BASE_RECORD_LOCKS),
      approvalRecordLocks: () => services.find(APPROVAL_BASE_RECORD_LOCKS),
      aiDisclosure: () => services.find(AI_DISCLOSURE_PORT),
      emojiCatalog: () => services.find(EMOJI_CATALOG),
      authorization: services.find(AUTHORIZATION), recordPart,
      brandedBlank: async (workspace, kind, id, name) => {
        const defaults = await readBrandingDefaults(configuration, workspace);
        return brandedBlankSnapshot(kind, id, name, defaults.effective);
      },
      onContentEdited: async (context, file) => {
        const notifications = services.find(NOTIFICATIONS);
        if (!notifications?.resourceSubscribers) return;
        const subscribers = (await notifications.resourceSubscribers(context.workspace, { type: "drive.file", id: file }, "edits"))
          .filter((user) => user !== context.actor.id);
        if (!subscribers.length) return;
        const authorization = services.find(AUTHORIZATION);
        const recipients: string[] = [];
        for (const user of subscribers) {
          if (await mayReadMention(authorization, context.workspace, user, file)) recipients.push(user);
        }
        if (!recipients.length) return;
        // Coalesce rapid edits by the same editor on the same file into one notification per 5-minute window.
        const bucket = Math.floor(Date.now() / (5 * 60_000));
        await notifications.notify(context, {
          recipients, app: "office", category: "edit", actor: context.actor.id,
          attention: { kind: "exchange.document.edited" },
          key: `doc-edit:${file}:${context.actor.id}:${bucket}`,
          resource: { type: "drive.file", id: file },
          link: `/#/file/${encodeURIComponent(file)}`,
          title: { id: "notifications.documentEdited", params: { actor: { person: context.actor.id } } },
        });
      },
      ...(parts ? {
        // Each picture as the person who made the document would add it; one refused (too large, over the quota) stays inline.
        inlinePictures: (caller, id, snapshot) => inlinePicturesToParts(snapshot, async (bytes, mediaType) =>
          (await parts.documents.putPart!(caller, id, { bytes, mediaType }).catch(() => undefined))?.name),
      } : {}),
    });
    // Fail-closed authorization for UniverFileService routes: UnitEmbedded assets follow the exact Drive, EN2
    // protected-file, call-presentation, agent-delegation pipeline and AP5 review-hold rules of collaboration.ts.
    const authorizeEmbeddedUnit = async (customData: Record<string, unknown>, unitId: string, action: "read" | "edit") => {
      const context = customData.context as ExecutionContext | undefined;
      if (!context) throw new FileError("UNAUTHENTICATED", "Sign in to access this file.");
      if (!documents || !unitId) throw new FileError("PERMISSION_DENIED", "You do not have access to this file.");
      const entry = await documents.entry(context.workspace, unitId);
      if (!entry || entry.inTrash || entry.trashedAt !== undefined) {
        throw new FileError("PERMISSION_DENIED", "You do not have access to this file.");
      }
      if (documents.protect) {
        try {
          await documents.protect(callerOf(context), unitId, "open");
        } catch (error) {
          throw new FileError("PERMISSION_DENIED", error instanceof Error ? error.message : "You do not have access to this file.");
        }
      }
      const allowed = await documents.allowed(callerOf(context), unitId, action)
        || (action === "read" && !agentCall(context) && Boolean(await services.find(CALL_PRESENTATIONS)?.mayViewPresented(context, unitId)));
      if (!allowed) throw new FileError("PERMISSION_DENIED", "You do not have access to this file.");
      if (action === "edit" && documents.lockState) {
        const lock = await documents.lockState(context.workspace, unitId);
        if (lock?.locked) throw new FileError("PERMISSION_DENIED", fileLockRefusalMessage(lock));
      }
      if (agentCall(context)) {
        if (!pipeline) throw new FileError("PERMISSION_DENIED", "You do not have access to this file.");
        await pipeline.admit(context, action === "read" ? "drive.file.read" : "drive.file.update", { id: unitId }).catch((error: unknown) => {
          if (error instanceof WorkspaceError) throw new FileError("PERMISSION_DENIED", error.message);
          throw error;
        });
        if (action === "edit" && holds) {
          const held = await holds(context, unitId).catch((error: unknown) => {
            if (error instanceof WorkspaceError) throw new FileError("PERMISSION_DENIED", error.message);
            throw error;
          });
          if (held) throw new FileError("PERMISSION_DENIED", reviewHeld().message);
        }
      }
    };
    const isPersonalTransfer = (source: number) => source === FileSource.HttpImport || source === FileSource.HttpExport;
    fileService.use("upload", async (ctx, next) => {
      const context = ctx.customData.context as ExecutionContext | undefined;
      if (!context) throw new FileError("UNAUTHENTICATED", "Sign in to upload files.");
      if (ctx.request.source === FileSource.UnitEmbedded) {
        await authorizeEmbeddedUnit(ctx.customData, ctx.request.assign, "edit");
      } else if (isPersonalTransfer(ctx.request.source)) {
        if (ctx.request.assign && ctx.request.assign !== context.actor.id) {
          throw new FileError("PERMISSION_DENIED", "File belongs to another user.");
        }
      } else {
        throw new FileError("PERMISSION_DENIED", "Unsupported file upload source.");
      }
      await next();
    });
    const checkFileRead = async (ctx: { customData: Record<string, unknown>; record: { source: number; assign: string } }, next: () => Promise<void>) => {
      if (isPersonalTransfer(ctx.record.source)) {
        await next();
        return;
      }
      if (ctx.record.source === FileSource.UnitEmbedded) {
        await authorizeEmbeddedUnit(ctx.customData, ctx.record.assign, "read");
        await next();
        return;
      }
      throw new FileError("PERMISSION_DENIED", "You do not have access to this file.");
    };
    fileService.use("signUrl", checkFileRead);
    fileService.use("download", checkFileRead);
    const canonical = officeCanonicalPassages(service, storage.comments, collaborating.dataOf, storage.fileHeads);
    services.find(PASSAGE_SOURCES)?.registerProjection(["doc", "smartdoc", "sheet", "slide", "base", "board", "pdf"], officePassages, canonical);
    services.provide(OFFICE_UPLOAD_PASSAGES, officeUploadPassages);
    services.provide(PDF_PASSAGES, { async read(bytes) {
      const pdf = await importBuffer(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), { type: UniverInstanceType.UNIVER_PDF, fileName: "source.pdf" });
      const passages: import("@open-workspace/core/knowledge").SourcePassage[] = [];
      return { passages, ...indexPdf(pdf, addPassage(passages, "und")) };
    } });
    if (storage.commitChecklist) collaborating.collaboration.submitChecklist = checklistSubmission(collaborating.collaboration);
    services.provide(COLLABORATION, collaborating.collaboration);
    services.provide(OFFICE_COMMENTS, officeComments({ comments: commentService, collaboration: collaborating.collaboration }));
    services.provide(PRESENTATION_COLLAB, collaborating.presentationCollab);
    // Worktrees (AP5): the SDK's Worktree service on the main one, its drafts in the same database, asked the
    // workspace's rules on every way in (review/sdk.ts). The document tools reach it as WORKTREE_ENGINE.
    const worktreeService = new UniverCollabWorktreeService({ trunk: { service, dbAdapter: storage.database }, dbAdapter: storage.worktrees, runtime });
    const worktreeGuard = guardWorktrees(worktreeService, {
      repository: reviews,
      documents,
      ...(pipeline ? { pipeline } : {}),
      onHumanDraftEdit: async (workspace, worktreeId) => {
        if (reviews) {
          const kept = await reviews.worktree(workspace, worktreeId);
          if (kept && !kept.editedByPerson) {
            await reviews.moveWorktree({ ...kept, editedByPerson: true, updatedAt: Date.now() }, [kept.state]).catch(() => false);
          }
        }
        await services.find(PENDING_CHANGES_PORT)?.markWorktreeEditedByPerson(workspace, worktreeId).catch(() => undefined);
      },
    });
    if (events) {
      commentService.on("commentCommitted", async ({ update, customData }) => {
        if (update.type !== CommentUpdateEventType.Reaction) return;
        const { unitId, threadId, replyId } = update;
        const context = customData.context as ExecutionContext | undefined;
        if (context) await events.publish(context, officeEvents.reactionChanged.type, { id: unitId, threadId, commentId: replyId }, { subject: unitId });
      });
    }
    if (events && tasks) {
      // Mentions in the text are read from what each commit holds (MN2), and told to members who may read the file.
      registerCommitDelivery(service, worktreeService, storage.worktrees, collaborating.dataOf, events, tasks, (error) => app.log.error(error),
        { ...(memberships ? { memberships } : {}), capabilities: () => services.find(CAPABILITIES), configuration, authorization: services.find(AUTHORIZATION) });
      registerCommentDelivery(commentService, canonical, events, tasks);
      commentMentions.tell({
        events, tasks, ...(memberships ? { memberships } : {}), capabilities: () => services.find(CAPABILITIES), log: (error) => app.log.error(error),
        async reply(context, file, comment, recipient) {
          const notifications = services.find(NOTIFICATIONS);
          if (!notifications || !await mayReadMention(services.find(AUTHORIZATION), context.workspace, recipient, file)) return;
          await notifications.notify(context, {
            recipients: [recipient], app: "office", category: "reply", actor: context.actor.id,
            attention: { kind: "exchange.comment.reply" },
            key: `comment-reply:${file}:${comment}`, resource: { type: "drive.file", id: file },
            link: `/#/file/${encodeURIComponent(file)}?${new URLSearchParams({ commentId: comment })}`,
            title: { id: "notifications.commentReply", params: { actor: { person: context.actor.id } } },
          });
        },
        async created(context, file, comment, exclude) {
          const notifications = services.find(NOTIFICATIONS);
          if (!notifications?.resourceSubscribers) return;
          const subscribers = (await notifications.resourceSubscribers(context.workspace, { type: "drive.file", id: file }, "comments"))
            .filter((user) => user !== context.actor.id && !exclude.has(user));
          if (!subscribers.length) return;
          const authorization = services.find(AUTHORIZATION);
          const recipients: string[] = [];
          for (const user of subscribers) {
            if (await mayReadMention(authorization, context.workspace, user, file)) recipients.push(user);
          }
          if (!recipients.length) return;
          await notifications.notify(context, {
            recipients, app: "office", category: "comment", actor: context.actor.id,
            attention: { kind: "exchange.comment.created" },
            key: `comment-created:${file}:${comment}`, resource: { type: "drive.file", id: file },
            link: `/#/file/${encodeURIComponent(file)}?${new URLSearchParams({ commentId: comment })}`,
            title: { id: "notifications.commentAdded", params: { actor: { person: context.actor.id } } },
          });
        },
        async isFile(workspace, unitID) {
          const unit = await service.dbAdapter.getUnit({ userID: "workspace", customData: { trusted: true }, request: {} }, unitID);
          return isFileUnit(unit?.metadata) && unit!.metadata.workspace === workspace;
        },
      });
    }
    services.provide(WORKTREE_ENGINE, sdkWorktrees({ worktrees: worktreeService, main: collaborating.collaboration, dataOf: collaborating.dataOf }));

    /*
     * Which parts a document's content uses now (OD2): its current content and every worktree still open on it, read
     * as the workspace, for Drive when a person frees a file's space. A document whose unit is not made yet is read
     * from what Drive keeps. What only the history names is not in use: an older version then shows it as removed.
     */
    const trusted = { userID: "workspace", customData: { trusted: true } };
    services.find(PARTS_IN_USE)?.register(Object.keys(unitTypes), async (workspace, id, { parts: asked, arrived }) => {
      const names = new Set<string>();
      const drafts: string[] = [];
      const read = new Set<string>();
      /** The parts whose names stand anywhere in a content, whatever the SDK or a plugin keeps there. */
      const takeNames = (content: unknown) => { for (const name of partNamesInText(JSON.stringify(content), asked)) names.add(name); };
      /** Reads the open worktrees not read yet; `unitType` is the document's. */
      const readWorktrees = async (unitType: UniverType) => {
        for (const worktree of await reviews?.worktrees(workspace, id) ?? []) {
          if (read.has(worktree.id) || (worktree.state !== "written" && worktree.state !== "submitted")) continue;
          const loaded = await worktreeService.getUnitLoadData({ worktreeID: worktree.id, unitID: id, type: unitType, revision: 0 }, trusted);
          // A sheet's cells, and the pictures in them, are kept in blocks beside the snapshot, which names them.
          const sheetBlocks = [];
          for (const { blocks } of Object.values(loaded.snapshot.workbook?.blockMeta ?? {})) {
            for (const blockID of blocks) {
              const { block } = await worktreeService.getSheetBlock({ worktreeID: worktree.id, unitID: id, type: unitType, blockID }, trusted);
              if (block) sheetBlocks.push(block);
            }
          }
          takeNames(await collaborating.dataOf(unitType, { ...loaded, sheetBlocks }));
          read.add(worktree.id);
          drafts.push(worktree.id);
        }
      };
      const unit = await service.dbAdapter.getUnit({ ...trusted, request: {} }, id);
      if (!unit) {
        const source = await documents?.coverSource?.(workspace, id);
        // A document whose unit is not made yet has no worktree either, since one branches from the unit, and its content
        // is the one Drive has saved, which Drive reads itself.
        return source && { names: [], revision: source.revision, drafts };
      }
      if (!isFileUnit(unit.metadata) || unit.metadata.workspace !== workspace) return undefined;
      // A worktree merged while this reads moves its pictures into the document, and one opened takes the document's:
      // the worktrees are read before the document, and those that appeared meanwhile after it.
      await readWorktrees(unit.type);
      const loaded = await service.getUnitLoadDataWithBlocks({ unitID: id, type: unit.type, revision: 0 }, trusted);
      takeNames(await collaborating.dataOf(unit.type, loaded));
      await readWorktrees(unit.type);
      const revision = loaded.targetRevision;
      const named = arrived.length ? await namedInHistory(service.dbAdapter, id, revision, arrived) : [];
      const rest = arrived.filter((name) => !named.includes(name) && !names.has(name));
      if (rest.length) {
        // The pictures of an imported document, or of one made from a template, came with the content it was made with.
        const first = await service.getUnitLoadDataWithBlocks({ unitID: id, type: unit.type, revision: 1 }, trusted).catch(() => undefined);
        // As in the history, a short name may stand there by chance, and saying so wrongly would let the part go.
        if (first) named.push(...partNamesInText(JSON.stringify(await collaborating.dataOf(unit.type, first)), rest.filter((name) => name.length >= 16)));
      }
      return { names: [...names], revision, drafts, named };
    // The content Drive has saved, and a person's draft it keeps of a document (EN1), is the editor's content as it was:
    // Drive finds the names in it as text, and this module knows of no others.
    }, async () => []);

    // The pictures the SDK kept before parts move onto parts of their documents' files, where the worker runs, in the
    // background, each time the server starts; a picture moved already is passed over (pictures-move.ts).
    // A server without Drive's parts keeps pictures the old way: the next start with parts must move them again.
    if (!parts) await forgetPicturesMoved(sdkFiles.database).catch(() => undefined);
    const moving = new AbortController();
    const moved = parts && config.worker !== "off" ? movePictures({
      legacy: sdkFiles, documents: parts.documents, signal: moving.signal, gapMs: 200,
      async workspaceOf(unitID) {
        const unit = await service.dbAdapter.getUnit({ ...trusted, request: {} }, unitID);
        return unit && isFileUnit(unit.metadata) ? unit.metadata.workspace : undefined;
      },
      onError: (error, record) => app.log.warn({ err: error, file: record.fileID, unit: record.assign }, "A picture of a document was left for the next start."),
    }).then((done) => { if (done.moved || done.failed) app.log.info(done, "Pictures of documents were moved onto their files' parts."); })
      .catch((error: unknown) => app.log.warn({ err: error }, "The move of documents' pictures onto parts did not finish; it goes on at the next start.")) : undefined;
    services.provide(EDITOR_SNAPSHOTS, {
      async download(caller, id) {
        if (await isOn(caller.workspace)) return collaborating.download(caller, id);
      },
      async read(caller, id) {
        if (!await isOn(caller.workspace)) throw new WorkspaceError("not_enabled", turnedOffReason("exchange"));
        return collaborating.collaboration.read(caller, id);
      },
      async readComment(caller, fileId, threadId, commentId) {
        if (!await isOn(caller.workspace)) return undefined;
        if (!documents || !await documents.allowed(caller, fileId, "read")) return undefined;
        const unit = await service.dbAdapter.getUnit({ userID: caller.user, request: {}, customData: { trusted: true } }, fileId);
        if (!unit || unit.metadata.file !== true || unit.metadata.workspace !== caller.workspace) return undefined;
        const request = { unitID: fileId, threadIDs: [threadId] };
        const rows = await storage.comments.listThreads(request, { userID: caller.user, request, customData: { trusted: true } });
        if (!rows.length) return undefined;
        const matched = commentId
          ? rows.find((row) => row.threadID === threadId && (row.replyID === commentId || row.threadID === commentId))
          : rows.find((row) => row.threadID === threadId);
        if (!matched) return undefined;
        return { threadId: matched.threadID, commentId: matched.replyID, authorUserId: matched.authorUserID };
      },
    });
    const exchangeService = new UniverExchangeService({ collabService: collaborating.exportSource, fileService, runtime });
    // A conversion of a document reads it as the person who asked, and needs their right to take a copy out.
    exchangeService.use("export", async (context, next) => {
      const unitID = ("unitID" in context.request ? context.request.unitID : undefined) ?? context.snapshot?.snapshot.unitID;
      const caller = context.customData.context as ExecutionContext | undefined;
      const named = Boolean(unitID && documents && caller && await documents.entry(caller.workspace, unitID));
      if (named && !await documents!.allowed({ workspace: caller!.workspace, user: caller!.actor.id, context: caller }, unitID!, "export")) {
        // Protected parts the caller does not pass are told by name, with how to ask for them (PP1).
        const reason = await documents!.protect?.(callerOf(caller!), unitID!, "export").then(() => undefined, (error: unknown) => isWorkspaceError(error) ? error.message : undefined);
        throw new CollabError("PERMISSION_DENIED", reason ?? "Exporting this document is not allowed to you by its settings.");
      }
      // The pictures it reads are its caller's to export: those of the document checked here, others each by its own
      // document (embedded-parts.ts, `exportReadsGuarded`).
      context.customData[EXPORT_READS] = named ? unitID! : "";
      // The export reads the document's pictures by their names, which are its own parts: it says which document
      // (embedded-parts.ts). The SDK hands this call's `customData` to the file service that loads them.
      if (unitID) context.customData[UNIT_HINT] = unitID;
      await next();
    });
    // An import into a unit the SDK makes itself would keep its pictures for a document Drive does not have. The
    // editors import into a snapshot, which becomes a Drive file's content, and its pictures then become the file's
    // parts as its unit is made (collaboration.ts).
    exchangeService.use("import", async (context, next) => {
      if (context.request.outputType !== 2) {
        throw new CollabError("PERMISSION_DENIED", "A file is imported into a snapshot here, which then becomes a Drive file's content.");
      }
      await next();
    });
    // The main endpoint first: the transport disposes in reverse order, and comments use its rooms.
    transport.register(endpoint);
    transport.register(new UniverCommentEndpoint({ service: commentService, roomHost: endpoint }));
    transport.register(new UniverHistoryEndpoint(historyService));
    // A worktree's own snapshot, changeset and session routes, under /universer-api/worktrees/:worktreeID, for the
    // editors that work in one. It takes its sessions' tickets from the main endpoint's store, as the SDK asks.
    const worktreeEndpoint = new UniverCollabWorktreeEndpoint(worktreeService, { ticketStore: nodes.ticketStore, ...(nodes.pubSub ? { pubSub: nodes.pubSub } : {}) });
    // Who is in a worktree is shown as in the main document. Its rooms are joined by who may edit its document, by the
    // reviewers its setting names and by the agent that wrote it, for its own (the owner, 2026-11-28): a reader who
    // may not edit sees that the worktree exists and its state, not what it holds.
    worktreeEndpoint.use("connect", async (ctx, next) => {
      const context = ctx.session.customData?.context as ExecutionContext | undefined;
      const [person] = context ? await peopleIn(context.workspace, [ctx.session.userID], context.localization) : [];
      ctx.member.name = person?.name ?? context?.actor.name ?? ctx.session.userID;
      if (person?.picture) ctx.member.avatar = person.picture;
      await next();
    });
    worktreeEndpoint.use("joinUnit", async (ctx, next) => {
      if (!await worktreeGuard.joins(ctx.session.customData, ctx.worktreeID, ctx.unitID)) throw new CollabError("PERMISSION_DENIED", worktreeHidden);
      await next();
    });
    // The document a worktree's merge would make is shown to those who may review or merge it, not to every reader.
    transport.use(async (context, next) => {
      const path = new URL(context.incomingMessage.url ?? "/", "http://localhost").pathname;
      const worktree = /^\/universer-api\/worktrees\/([^/]+)\/units\/[^/]+\/merge-preview$/.exec(path)?.[1];
      if (worktree !== undefined) {
        try {
          await worktreeGuard.previews(context.customData, worktree);
        } catch (error) {
          if (!(error instanceof CollabError)) throw error;
          context.response.writeHead(403, { "Content-Type": "application/json" }).end(JSON.stringify({ code: "forbidden", message: error.message }));
          return;
        }
      }
      await next();
    });
    transport.register(worktreeEndpoint);
    // Exchange stores its source files and results through File: register File first.
    // Revalidate downloads every time so revoked or protected assets are never served from browser cache.
    transport.register(new UniverFileEndpoint(fileService, { downloadCacheMaxAgeSeconds: 0 }));
    // Each conversion waits its turn in the workspace's queue (conversions.ts), where one is there.
    const conversions = tasks ? queuedConversions(exchangeService, tasks, {
      concurrency: workers || 2,
      additionalExport: documents ? additionalExports(documents, collaborating.collaboration, fileService, coverClient(config.coversUrl).printPdf) : undefined,
      async postProcessExport(input, result, callerContext) {
        const disclosure = services.find(AI_DISCLOSURE_PORT);
        if (!disclosure || !input.unitID || !result?.fileID) return result;
        const format = String(input.format ?? "").toLowerCase();
        if (!["pdf", "pptx", "docx", "xlsx"].includes(format)) return result;
        const as = { userID: callerContext.actor.id, customData: { context: callerContext } };
        const [summaries, marks] = await Promise.all([
          disclosure.summariesFor(callerContext.workspace, "drive.file", [input.unitID]).catch(() => new Map<string, FileAiDisclosureSummary>()),
          disclosure.listTextMarks(callerContext.workspace, input.unitID).catch(() => []),
        ]);
        const summary = summaries.get(input.unitID);
        let rawBytes: Uint8Array | undefined;
        try {
          const downloadStream = (await fileService.openDownload({ fileID: result.fileID }, as)).content;
          const chunks: Buffer[] = [];
          let total = 0;
          let exceeded = false;
          for await (const chunk of downloadStream) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.byteLength;
            if (total > MAX_AI_INSPECT_BYTES) {
              exceeded = true;
              const destroyable = downloadStream as { destroy?: () => void };
              if (typeof destroyable.destroy === "function") destroyable.destroy();
              break;
            }
            chunks.push(buf);
          }
          if (!exceeded) {
            const merged = Buffer.concat(chunks, total);
            rawBytes = new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
          }
        } catch {
          return result;
        }
        if (!rawBytes) return result;
        const contentType = (mediaTypes as Record<string, string>)[format] ?? (format === "pdf" ? "application/pdf" : "application/octet-stream");
        const filename = `${input.unitID}.${format}`;
        const inspected = inspectAiProvenance(rawBytes, contentType, filename);
        if (!summary?.containsAiGenerated && marks.length === 0 && !inspected.containsAiGenerated) {
          return result;
        }
        const humanEdited = Boolean(summary?.humanEdited || marks.some((m) => m.humanEdited) || inspected.humanEdited);
        const modelUse = summary?.modelUse ?? marks[0]?.modelUse ?? inspected.modelUse ?? "office.export";
        const contentKind = summary?.contentKind ?? (marks.length > 0 ? "text" : "media");
        const stamped = await disclosure.stampMedia({
          workspace: callerContext.workspace,
          bytes: rawBytes,
          mediaType: contentType,
          filename,
          contentKind,
          modelUse,
          humanEdited,
          locale: callerContext.localization?.uiLocale,
          resourceType: "drive.file",
          resourceId: input.unitID,
          sourceOrigin: "exported",
        }).catch(() => undefined);
        if (!stamped || stamped.bytes === rawBytes) return result;
        const replacement = await fileService.createFile({
          name: filename,
          source: FileSource.HttpExport,
          assign: callerContext.actor.id,
          contentType,
          content: Readable.from([Buffer.from(stamped.bytes)]),
        }, as);
        await fileService.deleteFile(result.fileID, as).catch(() => undefined);
        return { fileID: replacement.fileID };
      },
    }) : exchangeService;
    services.provide(DOCUMENT_EXPORT, { convert: tasks ? documentExporter(conversions, fileService, tasks) : undefined });
    transport.register(new UniverExchangeEndpoint(conversions));
    transport.attach(http);

    /* What the editors ask the workspace beside the SDK's own routes. */
    const asked = (request: { principal: Parameters<typeof contextFor>[0] | null; id: string }) => contextFor(request.principal!, "page", request.id);
    // What the caller may do in documents, for Univer's own menus, shortcuts and permission points (W5c).
    app.post<{ Body: { requests?: { unitID: string; objectID: string; actions: UnitAction[] }[] } }>("/universer-api/authz/-/object/-/batch_allowed", {
      preHandler: allow("read"), schema: { hide: true },
    }, async (request) => collaborating.allowed(asked(request), request.body?.requests ?? []));
    app.post<{ Params: { objectID: string }; Body: { unitID: string; objectID: string; actions: UnitAction[] } }>("/universer-api/authz/:objectType/object/:objectID/allowed", {
      preHandler: allow("read"), schema: { hide: true },
    }, async (request) => {
      const answer = await collaborating.allowed(asked(request), [{ ...request.body, objectID: request.params.objectID }]);
      return { error: answer.error, actions: answer.objectActions[0]?.actions ?? [] };
    });
    // The same for an editor that only shows a document, as a reviewer's preview of a worktree's merge does (AP5): the
    // SDK's permission points then hold its canvas as they hold a viewer's, whatever else the caller may do.
    app.post<{ Body: { requests?: { unitID: string; objectID: string; actions: UnitAction[] }[] } }>("/universer-api/authz/view/-/object/-/batch_allowed", {
      preHandler: allow("read"), schema: { hide: true },
    }, async (request) => collaborating.allowed(asked(request), request.body?.requests ?? [], true));
    app.post<{ Params: { objectID: string }; Body: { unitID: string; objectID: string; actions: UnitAction[] } }>("/universer-api/authz/view/:objectType/object/:objectID/allowed", {
      preHandler: allow("read"), schema: { hide: true },
    }, async (request) => {
      const answer = await collaborating.allowed(asked(request), [{ ...request.body, objectID: request.params.objectID }], true);
      return { error: answer.error, actions: answer.objectActions[0]?.actions ?? [] };
    });
    /*
     * Protected parts (PP1, decision 0095; parts.ts): the rest of what the SDK's authorization client asks, answered
     * from the authorization service. Making and changing a part is the page's: a program calls office.part.* instead.
     * Each change is recorded in the audit as the capability it stands for, as a program's call of it is.
     */
    const protectedParts = collaborating.collaboration.parts;
    const partRoute = <T>(capability: string, work: (context: ExecutionContext, request: { body?: unknown; params?: unknown; query?: unknown }) => Promise<T>) =>
      async (request: Parameters<typeof asked>[0] & { body?: unknown; params?: unknown; query?: unknown }, reply: { code(status: number): { send(body: unknown): unknown } }) => {
        const context = asked(request);
        const record = (outcome: "done" | WorkspaceError["code"], target?: string) => capability.endsWith(".list") ? undefined : recordPart(context, capability, target ?? "", outcome);
        if (!protectedParts) return reply.code(501).send({ error: { code: 501, message: "Protected parts need the authorization service." } });
        try {
          const answer = await work(context, request);
          await record("done", (answer as { objectID?: string })?.objectID ?? (request.params as { objectID?: string } | undefined)?.objectID ?? (request.body as { objectID?: string } | undefined)?.objectID);
          return answer;
        } catch (error) {
          if (!isWorkspaceError(error)) throw error;
          await record(error.code, (request.params as { objectID?: string } | undefined)?.objectID ?? (request.body as { objectID?: string } | undefined)?.objectID);
          const status = error.code === "not_found" ? 404 : error.code === "forbidden" ? 403 : error.code === "invalid_input" ? 400 : error.code === "conflict" ? 409 : 400;
          return reply.code(status).send({ error: { code: status, message: error.message }, ...error.toBody() });
        }
      };
    const page = { schema: { hide: true } } as const;
    for (const [prefix, viewing] of [["/universer-api/authz", false], ["/universer-api/authz/view", true]] as const) {
      // A document only shown changes no protection, whoever looks at it.
      const shown = <T>(work: T) => viewing ? async () => { throw new WorkspaceError("forbidden", "This document is only shown here: nothing in it is changed."); } : work;
      app.post<{ Params: { objectType: string }; Body: Record<string, unknown> }>(`${prefix}/:objectType/object`, { ...page, preHandler: allow("write", { instead: "office.part.protect" }) },
        partRoute("office.part.protect", shown(async (context, request) => protectedParts!.create(context, Number((request.params as { objectType: string }).objectType), (request.body ?? {}) as Record<string, unknown>))));
      app.put<{ Params: { objectType: string; objectID: string }; Body: Record<string, unknown> }>(`${prefix}/:objectType/object/:objectID`, { ...page, preHandler: allow("write", { instead: "office.part.update" }) },
        partRoute("office.part.update", shown(async (context, request) => protectedParts!.update(context, (request.params as { objectID: string }).objectID, (request.body ?? {}) as Record<string, unknown>))));
      app.post<{ Body: { unitID?: string; objectIDs?: string[]; actions?: UnitAction[] } }>(`${prefix}/-/object/list`, { ...page, preHandler: allow("read", { instead: "office.part.list" }) },
        partRoute("office.part.list", async (context, request) => protectedParts!.list(context, (request.body ?? {}) as { unitID?: string; objectIDs?: string[] })));
      app.post(`${prefix}/:objectType/role`, { ...page, preHandler: allow("read", { instead: "office.part.list" }) }, async () => protectedParts ? protectedParts.roles() : { error: { code: 501, message: "" }, roles: [], actions: [], defaultStrategies: [] });
      app.get<{ Querystring: { objectID?: string; unitID?: string } }>(`${prefix}/collaborator`, { ...page, preHandler: allow("read", { instead: "office.part.list" }) },
        partRoute("office.part.list", async (context, request) => {
          const { objectID = "", unitID = "" } = (request.query ?? {}) as { objectID?: string; unitID?: string };
          return protectedParts!.collaborators(context, objectID, unitID);
        }));
      for (const [method, how] of [["POST", "create"], ["PUT", "put"], ["PATCH", "update"], ["DELETE", "delete"]] as const) {
        app.route<{ Body: Record<string, unknown>; Querystring: Record<string, string> }>({
          method, url: `${prefix}/collaborator`, ...page, preHandler: allow("write", { instead: how === "delete" ? "office.part.revoke" : "office.part.grant" }),
          handler: partRoute(how === "delete" ? "office.part.revoke" : "office.part.grant", shown(async (context, request) =>
            protectedParts!.changeCollaborators(context, how, { ...(request.query as Record<string, unknown> ?? {}), ...(request.body as Record<string, unknown> ?? {}) }))) as never,
        });
      }
    }
    // The people named beside comments, as their organization shows them.
    app.get<{ Querystring: { userIDs?: string | string[] } }>("/universer-api/user/list", { preHandler: allow("read"), schema: { hide: true } }, async (request) => {
      const ids = [request.query.userIDs ?? []].flat().flatMap((value) => value.split(",")).filter(Boolean);
      const people = await peopleIn(request.principal!.workspace!.id, ids, asked(request).localization);
      return { users: people.map((person) => ({ userID: person.id, name: person.name, avatar: person.picture ?? "" })) };
    });
    // The collaboration unit of a file, made when its editor first opens it (W8).
    app.post<{ Params: { id: string }; Body: { initial?: unknown } | undefined }>(routes.fileUnit(":id"), {
      preHandler: allow("read"), bodyLimit: WHOLE_FILE,
      schema: {
        summary: "Open a document for collaboration",
        description: "Makes the file's collaboration unit from what Drive keeps when it has none, or from `initial` for a file with no content yet, and answers its type and newest revision.",
        tags: ["exchange"],
      },
    }, async (request, reply) => {
      const principal = request.principal!;
      const context = asked(request);
      // What a document holds is kept by no cache, the browser's included (ENT-025).
      reply.header("Cache-Control", "private, no-store");
      try {
        return await collaborating.collaboration.open({ workspace: principal.workspace!.id, user: principal.user.id, context }, request.params.id, request.body?.initial);
      } catch (error) {
        if (isWorkspaceError(error)) return reply.code(error.code === "not_found" ? 404 : error.code === "forbidden" ? 403 : 409).send(error.toBody());
        if (error instanceof Error && error.name === "CatalogError") return reply.code(409).send({ message: error.message });
        throw error;
      }
    });

    // The license token browsers initialize UniverLicensePlugin with (never includes licenseKey).
    // Precedence: explicit host VITE_UNIVER_LICENSE -> host UNIVER_LICENSE -> active Admin license -> bundled dev license.
    const explicitHostBrowser = config.serverLicense.development && config.browserLicense !== BUNDLED_BROWSER_LICENSE;
    const currentEditorLicense = (): { license: string; source: "host" | "admin" | "development" } => !config.serverLicense.development || explicitHostBrowser
      ? { license: config.browserLicense, source: "host" }
      : (!refused && source === "admin" && service.license.status === "valid")
        ? { license, source: "admin" }
        : { license: config.browserLicense, source: "development" };
    app.get(routes.officeLicense, { preHandler: allow("read"), schema: { hide: true } }, async (request, reply) => {
      reply.header("Cache-Control", "private, no-store");
      if (!await isOn(request.principal!.workspace!.id)) {
        return reply.code(403).send({ code: "not_enabled", message: turnedOffReason("exchange") });
      }
      return currentEditorLicense();
    });

    // Zero-downtime license hot-reload (Univer Server SDK `service.license.update()` + `configureExchange()`).
    // Explicit host credentials always take priority; on a cluster, nodes hear a secret-free revision signal on
    // the bus and reload the sealed pair directly from the shared configuration store.
    const LICENSE_CHANNEL = "exchange.license.updated";
    let licenseReload: Promise<void> = Promise.resolve();
    const applyLiveLicense = async (nextPair: { license: string; licenseKey: string }, nextRevision: number) => {
      if (!config.serverLicense.development) return { applied: false, restartRequired: false };
      const previous = { license, licenseKey, refused };
      service.license.update(nextPair);
      try {
        await configureExchange(nextPair);
      } catch (error) {
        if (!previous.refused) {
          try { service.license.update({ license: previous.license, licenseKey: previous.licenseKey }); } catch { /* Best-effort rollback. */ }
        }
        throw error;
      }
      license = nextPair.license;
      licenseKey = nextPair.licenseKey;
      source = "admin";
      revision = nextRevision;
      refused = false;
      return { applied: true, restartRequired: nodes.state().mode === "refused" };
    };
    const stopLicenseWatch = bus && config.serverLicense.development
      ? bus.subscribe(LICENSE_CHANNEL, () => {
        licenseReload = licenseReload.then(async () => {
          try {
            const next = await officeLicense(configuration, config.serverLicense);
            if (next.source === "admin" && next.revision > revision) {
              await applyLiveLicense(next.pair, next.revision);
            }
          } catch {
            app.log.warn("Could not hot-reload the updated Office license; keeping the current license active.");
          }
        });
      })
      : undefined;

    // The Exchange Service does not accept boards yet, so this one conversion calls exchange-node itself:
    // the board's active page becomes one editable slide. It counts against the same export quota.
    // The schema lets any object through; whether it is a whiteboard is for the converter to say.
    app.post<{ Body: IBoardData }>(routes.boardExport, {
      preHandler: allow("read"),
      bodyLimit: WHOLE_FILE,
      schema: {
        summary: "Export a whiteboard as PowerPoint",
        description: "Takes a whiteboard's saved content and answers with a .pptx file holding its active page as one slide.",
        tags: ["exchange"],
        body: { type: "object" },
      },
    }, async (request, reply) => {
      const context = asked(request);
      const id = request.body.id;
      if (typeof id === "string" && documents && await documents.entry(context.workspace, id)
        && !await documents.allowed({ workspace: context.workspace, user: context.actor.id, context }, id, "export")) {
        return reply.code(403).send({ message: "Exporting this whiteboard is not allowed by its settings." });
      }
      try {
        const pptx = await exportToBuffer(request.body, { type: UniverInstanceType.UNIVER_BOARD, format: ExchangeFormat.PPTX });
        return reply.type("application/vnd.openxmlformats-officedocument.presentationml.presentation").send(Buffer.from(pptx));
      } catch (error) {
        app.log.warn({ err: error }, "Whiteboard export failed");
        const raw = error instanceof Error ? error.message : String(error);
        const message = /nothing to export|empty|no (?:exportable )?elements|no page/i.test(raw)
          ? "This whiteboard has nothing to export yet."
          : "The whiteboard could not be exported.";
        return reply.code(422).send({ message });
      }
    });

    return {
      capabilities: [...collaborationCapabilities(nodes), ...managedOfficeLicense({
        configuration, registry, node: config.node, roles: config.roles, running: () => ({ ...nodes.state(), licenseStatus: service.license.status, revision, source }),
        async check(pair) {
          // Per-call credentials; the live Exchange runtime and its current quotas are untouched.
          await getExportQuota(pair);
          const probe = new UniverCollabService({ dbAdapter: storage.database, runtime: { execution: { mode: "in-process" } }, ...pair });
          try {
            if (probe.license.status !== "valid") throw new Error("Invalid Office license.");
            return probe.license.nodesLimit;
          } finally { await probe.dispose(); }
        },
        async apply(pair, nextRevision) {
          const outcome = await applyLiveLicense(pair, nextRevision);
          // Notify peer Office processes to reload from the sealed configuration store; never send credentials on the bus.
          await bus?.publish(LICENSE_CHANNEL, JSON.stringify({ revision: nextRevision })).catch(() => undefined);
          return outcome;
        },
      })],
      measures: () => licenseMeasures({ ...nodes.state(), licenseStatus: service.license.status, revision, source }, config.roles),
      // The editors ask this before they offer import and export. The license itself never leaves the server.
      async status(): Promise<ModuleStatus["exchange"]> {
        const quota = await getExportQuota().catch(() => undefined);
        return { licensed: quota?.licenseStatus === "valid", exportQuota: quota ?? null };
      },
      // A license that is in order needs no word.
      notes() {
        const { status, expiresAt } = service.license;
        if (!refused && status === "valid") return [...storage.notes ?? [], ...nodes.notes()];
        const state = refused ? "not accepted" : status === "expired" ? `expired${expiresAt ? ` since ${expiresAt.slice(0, 10)}` : ""}` : "not accepted";
        return [...storage.notes ?? [], ...nodes.notes(), source === "development"
          ? `The Univer development license that comes with the repository is ${state}, so exports run on the free tier. Run \`pnpm license:sync\` for the current one and start the server again.`
          : `The Univer license in UNIVER_LICENSE and UNIVER_LICENSE_KEY is ${state}, so exports run on the free tier.`];
      },
      async close() {
        moving.abort();
        await moved;
        stopLicenseWatch?.();
        await licenseReload.catch(() => undefined);
        // Disposed in reverse order of assembly, as the Server SDK asks. The storage is the server entry's, and
        // is closed after the modules.
        await transport.dispose();
        await nodes.dispose();
        await historyService.dispose();
        await commentService.dispose();
        await exchangeService.dispose();
        // Exchange and Drive share the document materializer. Finish exports before its final Drive mirrors.
        await collaborating.close();
        await fileService.dispose();
        // The SDK's order: the Worktree service before the main one, then the adapters, which the database closes.
        await worktreeService.dispose();
        await service.dispose();
      },
    };
  },
};
