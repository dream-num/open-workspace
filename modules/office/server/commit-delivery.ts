import { createHash } from "node:crypto";
import type { IWorkbookData } from "@univerjs/core";
import { parseProtocolChangeset } from "@univerjs-pro/collaboration";
import type { ChangesetRecord, CommitChangesetMiddlewareContext, UniverCollabService, UnitLoadDataWithBlocks } from "@univerjs-pro/collaboration-service";
import type { IWorktreeDatabaseAdapter, UniverCollabWorktreeService } from "@univerjs-pro/collaboration-worktree-service";
import { UniverType } from "@univerjs/protocol";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { OFFICE_MENTION_FIELD } from "@open-workspace/core/office-mention";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import { assignmentEvents, baseChanges, publishBaseAssignments } from "./base-assignments.ts";
import { quietMentions } from "./tools/mention-preferences.ts";
import { commitNotices } from "./commit-events.ts";
import { bringsVersionBack, changeMaker, compareMentions, mayChangeMentions, mentionsOf, officeMentionEvents, publishMentionChanges, writesMention, type MentioningKind, type MentionTelling } from "./mentions.ts";
import { officeEvents } from "./tools/events.ts";

/** The documents whose text is read for mentions. */
const MENTIONING: Partial<Record<UniverType, MentioningKind>> = {
  [UniverType.UNIVER_DOC]: "doc", [UniverType.UNIVER_SHEET]: "sheet", [UniverType.UNIVER_SLIDE]: "slide", [UniverType.UNIVER_BOARD]: "board",
};

interface Intent {
  file: string; draft?: string; revision: number; submission: string; quiet?: boolean;
  actor: Pick<ExecutionContext, "workspace" | "actor" | "channel" | "requestId" | "correlationId" | "causationId">;
}
const digest = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const submission = (record: ChangesetRecord) => digest([record.userID, record.memberID, record.sid, record.reqId,
  ...(record.sid === undefined || record.reqId === undefined ? [record.createTime, record.mutations] : [])]);

/** A durable intent precedes the SDK's CAS. Only its winner's stored changeset is delivered, even after a restart. */
export function registerCommitDelivery(service: UniverCollabService, worktrees: UniverCollabWorktreeService,
  drafts: IWorktreeDatabaseAdapter, dataOf: (type: UniverType, data: UnitLoadDataWithBlocks) => Promise<unknown>,
  events: Events, tasks: Tasks, log: (error: unknown) => void, mentions?: Omit<MentionTelling, "events"> & { configuration: ConfigurationService; authorization?: Authorization }) {
  const kind = "office.commit.deliver";
  const database = { userID: "workspace", customData: {}, request: {} };
  const queued = new WeakMap<object, string>();
  tasks.define({
    kind, queue: "events", maxAttempts: 100,
    description: "Reads a committed Office revision and delivers its content-free events.",
    async run(intent: Intent, { task }) {
      const { file, draft, revision, actor } = intent;
      const slice = { from: revision - 1, to: revision };
      const records = draft ? await drafts.getDraftChangesets(database, draft, file, slice) : await service.dbAdapter.getChangesets(database, file, slice);
      const record = records?.find((entry) => entry.revision === revision);
      if (!record) {
        // A crash before the SDK accepts an edit leaves a harmless, expiring intent.
        if (Date.now() - task.createdAt < 24 * 60 * 60_000) throw new RetryLater("Waiting for an Office revision to commit.", 15 * 60_000);
        return;
      }
      if (submission(record) !== intent.submission) return;
      const type = record.type as UniverType;
      const load = (revision: number) => service.getUnitLoadDataWithBlocks({ unitID: file, type, revision },
        { userID: database.userID, customData: { trusted: true } });
      let current: UnitLoadDataWithBlocks | undefined;
      // Each revision is materialized once, for the sheet's notices and the mentions alike.
      const materialized = new Map<number, Promise<unknown>>();
      const unitData = (at: number) => {
        let found = materialized.get(at);
        if (!found) materialized.set(at, found = materializedAt(at));
        return found;
      };
      async function materializedAt(at: number) {
        current ??= await load(revision);
        let source = current;
        if (source.targetRevision !== revision) throw new Error(`The requested revision ${revision} is unavailable.`);
        if (at !== revision) {
          // Reuse the same snapshot and blocks when the SDK has both revisions in one load.
          source = source.snapshot.rev <= at ? { ...source, targetRevision: at, changesets: source.changesets.filter((entry) => entry.revision <= at) } : await load(at);
          if (source.targetRevision !== at) throw new Error(`The requested revision ${at} is unavailable.`);
        }
        return await dataOf(type, source);
      }
      const workbook = async (at: number) => await unitData(at) as IWorkbookData;
      const { mutations } = parseProtocolChangeset(record);
      const notices = draft ? [{ type: officeEvents.draftUpdated.type, key: [draft], data: { id: draft, file, revision } }]
        : [{ type: officeEvents.committed.type, key: [], data: { id: file, revision } }, ...await commitNotices(file, revision, mutations, workbook)];
      for (const notice of notices) {
        const id = digest([actor.workspace, file, revision, notice.type, ...notice.key ?? []]);
        await events.publish({ ...actor, scopes: [] }, notice.type, notice.data, { subject: file, id });
      }
      // Mentions in the text (MN2): what the main document's committed content holds now against the revision before.
      // A draft of a worktree tells nobody; its merge is a commit of the main document, compared like any other.
      if (draft || !mentions || revision <= 0) return;
      const source = type === UniverType.UNIVER_BASE ? assignmentEvents : officeMentionEvents;
      if (!events.definition(source.created.type)) return;
      if (type === UniverType.UNIVER_BASE) {
        const changes = baseChanges(mutations);
        if (changes.length) await publishBaseAssignments({ ...mentions, events }, actor, file, revision, changes, unitData,
          intent.quiet !== false || bringsVersionBack(mutations));
        return;
      }
      const kind = MENTIONING[type];
      if (kind && mayChangeMentions(kind, mutations)) {
        const before = mentionsOf(kind, file, await unitData(revision - 1));
        // A deletion in a document that held no mention, the commonest case, needs nothing more read.
        if (before.length || writesMention(mutations) || bringsVersionBack(mutations)) {
          const change = compareMentions(before, mentionsOf(kind, file, await unitData(revision)));
          // Once per revision, however often the delivery is tried.
          await publishMentionChanges({ ...mentions, events }, actor, file,
            { revision, createTime: record.createTime, kind, changes: (from, to) => service.dbAdapter.getChangesets(database, file, { from, to }),
              // Read for this alone and not kept: a commit may ask for several.
              contentAt: (at) => at === revision - 1 ? unitData(at) : materializedAt(at) }, change,
            (type, key, at) => digest([actor.workspace, file, at, type, key]));
        }
      }
    },
  });

  async function prepare(ctx: Pick<CommitChangesetMiddlewareContext, "customData" | "unit" | "changeset" | "request">, draft?: string) {
    const caller = ctx.customData.context as ExecutionContext | undefined;
    if (!caller || !events.definitions().some((event) => event.type === officeEvents.committed.type)) return;
    const { workspace, actor, channel, requestId, causationId, correlationId } = caller;
    const { unitID: file, revision } = ctx.changeset;
    // A worktree unit's SDK metadata belongs to its branch; its workspace comes from the Drive-backed trunk.
    const unit = draft ? await service.dbAdapter.getUnit(database, file) : ctx.unit;
    if (unit?.metadata.file !== true || unit.metadata.workspace !== workspace) return;
    // Whether a person or their agent wrote a mention, for when it is put back: the SDK keeps only the person.
    if (!draft && ctx.changeset.mutations.some(({ data }) => data.includes(OFFICE_MENTION_FIELD))) Object.assign(ctx.changeset.metadata, changeMaker(caller));
    const intent: Intent = { file, revision, submission: submission(ctx.changeset), ...(draft ? { draft } : {}),
      actor: { workspace, actor, channel, requestId, causationId, correlationId } };
    // A later preference change must not affect an assignment already made.
    if (mentions && !draft && ctx.changeset.type === UniverType.UNIVER_BASE && actor.kind === "person" && channel === "page") {
      intent.quiet = await mentions.configuration.value<boolean>(quietMentions.key, { organization: workspace, user: actor.id }) ?? false;
    }
    const task = await tasks.enqueue(kind, intent, { workspace, actor: SYSTEM_ACTOR, channel: "automation", scopes: [], requestId },
      { priority: "batch", runAfter: Date.now() + 2_000 });
    queued.set(ctx.request, task.id);
  }

  const committed = ({ request }: { request: object; changeset: ChangesetRecord }) => {
    const id = queued.get(request);
    if (id) void tasks.wake(id).catch(log);
  };
  service.use("commitChangeset", async (ctx, next) => { await prepare(ctx); await next(); });
  worktrees.use("commitChangeset", async (ctx, next) => { await prepare(ctx, ctx.request.worktreeID); await next(); });
  service.on("changesetCommitted", committed);
  worktrees.on("changesetCommitted", committed);
}
