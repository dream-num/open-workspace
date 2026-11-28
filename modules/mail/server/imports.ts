import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { importAddressPattern, importOwnerPattern, type MailImportView, type ImportSourceServer, type PrivateImportLogin } from "@open-workspace/core/mail-import";
import { administers } from "@open-workspace/core/organization";
import type { Events } from "@open-workspace/server-core/events";
import type { Notifications } from "@open-workspace/server-core/notifications";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import type { MailImportWorker } from "./import-worker.ts";
import type { MailImportRecord, MailRepository } from "./repository.ts";

type Action = NonNullable<MailImportView["pending"]>;
type Change = { id: string; revision: number };
const conflict = () => new WorkspaceError("conflict", "This mail import changed. Read it again.");
const missing = () => new WorkspaceError("not_found", "This organization has no such mail import.");
const addressPattern = new RegExp(importAddressPattern), ownerPattern = new RegExp(importOwnerPattern);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function authorize(context: ExecutionContext, write: boolean) {
  if ((!administers(context.role) && !context.scopes.includes("admin")) || !context.scopes.includes(write ? "write" : "read")) {
    throw new WorkspaceError("forbidden", "Only an authorized administrator of this organization may manage its imports.");
  }
}
function view({ id, source, target, sourceServer, revision, state, task, reason, pending, folders, failures }: MailImportRecord): MailImportView {
  return { id, source, target, ...(sourceServer && { privateSource: true as const }), revision, state, ...(task && { task }), ...(pending && { pending }), ...(reason && { reason }), folders, failures };
}

export function mailImports(repository: MailRepository, worker: MailImportWorker, tasks?: Tasks, events?: Events, notifications?: Notifications, isMember?: (workspace: string, user: string) => Promise<boolean>) {
  notifications?.catalog("mail", {
    "en-US": { "mail.import.notify.started": "{actor} started copying your mailbox.", "mail.import.notify.ended": "{actor} ended your mailbox migration." },
    "zh-CN": { "mail.import.notify.started": "{actor} 已开始复制您的邮箱。", "mail.import.notify.ended": "{actor} 已结束您的邮箱迁移。" },
  });
  const notify = (context: ExecutionContext, item: MailImportRecord, action: "started" | "ended") =>
    notifications?.notify(context, { app: "mail", category: "mail_migration", recipients: [item.sourceOwner], includeActor: true,
      actor: context.actor.id, key: "mail.import:" + item.id + ":" + action + ":" + item.revision,
      title: { id: "mail.import.notify." + action, params: { actor: { person: context.actor.id } } }, link: "/#/mail" });
  async function record(workspace: string, id: string) {
    const item = await repository.importRecord(workspace, id);
    if (!item) throw missing();
    return item;
  }
  const announce = (context: ExecutionContext, item: MailImportRecord) =>
    events?.publish(context, "mail.import.changed", { id: item.id, revision: item.revision, state: item.state }, { subject: item.target });
  async function publicView(item: MailImportRecord): Promise<MailImportView> {
    // A queued task may lose its grant or be cancelled before the module can run its handler.
    if (!item.pending || !item.task || !tasks) return view(item);
    const task = await tasks.get(item.task);
    if (task && (task.state === "cancelled" || task.state === "failed")) {
      return { ...view(item), pending: undefined, state: "failed", reason: task.state === "cancelled" ? "interrupted" : "copy_failed" };
    }
    return view(item);
  }
  async function finish(item: MailImportRecord, patch: Pick<MailImportRecord, "state" | "reason"> & Partial<Pick<MailImportRecord, "folders" | "failures">>, context: ExecutionContext) {
    await repository.atomically(async (store) => {
      const current = await store.importRecord(item.workspace, item.id);
      if (current?.revision !== item.revision) return;
      const next = { ...current, ...patch, pending: undefined, revision: item.revision + 1 };
      if (await store.putImport(next, item.revision)) {
        await announce(context, next);
        if (next.state === "ended") await notify(context, next, "ended");
      }
    });
  }

  tasks?.defineQueue({ name: "mail.import", concurrency: 1, timeoutMs: 60 * 60_000, maxWaiting: 1000, maxWaitingPerOrganization: 50, organizationShare: 1 });
  tasks?.define({
    kind: "mail.import.process", queue: "mail.import", description: "Copy a selected IMAP mailbox to its organization's mailbox or stop and erase its private archive.",
    async run({ id, revision }: Change, { task, context, signal }) {
      const item = await record(context.workspace, id);
      if (item.revision !== revision || item.task !== task.id || !item.pending) return;
      try {
        authorize(context, true);
        let remote = await worker.apply(item, item.pending, context);
        while (remote.state === "running" || remote.state === "ending") {
          signal.throwIfAborted();
          if ((await record(context.workspace, id)).revision !== revision) return;
          await wait(1000, undefined, { signal });
          const current = await worker.status(item);
          if (!current) throw new RetryLater("The private worker lost this run's status.", 2_000);
          remote = current;
          if (remote.revision === revision && remote.state === "running" && remote.folders) {
            await repository.putImport({ ...item, folders: remote.folders, failures: remote.failures ?? [] }, revision);
          }
        }
        if (remote.revision !== revision) throw conflict();
        await finish(item, { state: remote.state, reason: remote.reason, ...(remote.folders && { folders: remote.folders }), ...(remote.failures && { failures: remote.failures }) }, context);
        return { id: item.id, state: remote.state };
      } catch (error) {
        if (signal.aborted) {
          // Another process can still own this native child. A generation check keeps a newer run untouched.
          await worker.cancelAttempt(item).catch(() => {});
          throw error;
        }
        if (error instanceof RetryLater) throw error;
        await finish(item, { state: "failed", reason: "copy_failed" }, context);
        throw new WorkspaceError("unavailable", "The mail migration could not finish. Read its status before trying again.");
      }
    },
  });

  return {
    async create(context: ExecutionContext, input: { id: string; sourceOwner: string; source: string; target: string; sourceServer?: ImportSourceServer }) {
      authorize(context, true);
      if (!uuid.test(input.id)) throw new WorkspaceError("invalid_input", "Supply a UUID for the import.");
      const source = input.source.trim().toLowerCase(), target = input.target.trim().toLowerCase();
      if (![source, target].every(address => address.length <= 320 && addressPattern.test(address)) || !ownerPattern.test(input.sourceOwner)) {
        throw new WorkspaceError("invalid_input", "Supply two complete mailbox addresses and a valid source owner.");
      }
      const sourceServer = input.sourceServer && { ...input.sourceServer, host: input.sourceServer.host.trim().toLowerCase() };
      if (sourceServer && !await isMember?.(context.workspace, input.sourceOwner)) {
        throw new WorkspaceError("not_found", "Select a current member whose source address is being migrated.");
      }
      const item: MailImportRecord = { id: input.id, workspace: context.workspace, sourceOwner: input.sourceOwner, source, target,
        archive: randomUUID(), createdBy: context.actor.id, revision: 0, ...(sourceServer && { sourceServer }), state: sourceServer ? "awaiting_source" : "ready", folders: [], failures: [] };
      const previous = await repository.importRecord(context.workspace, input.id);
      if (!previous) {
        await worker.check(item, context);
        const added = await repository.atomically(async (store) => {
          if (!await store.putImport(item, null)) return false;
          await announce(context, item);
          return true;
        });
        if (added) return view(item);
      }
      const existing = previous ?? await record(context.workspace, input.id);
      if (existing.sourceOwner !== input.sourceOwner || existing.source !== source || existing.target !== target || existing.sourceServer?.host !== sourceServer?.host || existing.sourceServer?.port !== sourceServer?.port || existing.sourceServer?.security !== sourceServer?.security) throw conflict();
      return view(existing);
    },
    async privateLogin(context: ExecutionContext, input: PrivateImportLogin) {
      authorize(context, true);
      if (context.delegation || context.actor.agent || context.actor.kind !== "person") {
        throw new WorkspaceError("forbidden", "Provide this sign-in directly in your administrator session.");
      }
      const item = await record(context.workspace, input.id);
      if (!item.sourceServer || item.pending || !["awaiting_source", "failed", "ready"].includes(item.state)) throw conflict();
      if (item.revision === input.revision + 1 && item.state === "ready") {
        if (!item.sourceVersion) throw conflict();
        await worker.privateLogin(item, context, input, item.sourceVersion, true);
        return view(item);
      }
      if (item.revision !== input.revision) throw conflict();
      const version = randomUUID();
      await worker.privateLogin(item, context, input, version);
      const next = { ...item, sourceVersion: version, revision: item.revision + 1, state: "ready" as const, reason: undefined };
      const selected = await repository.atomically(async store => {
        if (!await store.putImport(next, item.revision)) return false;
        await announce(context, next);
        return true;
      });
      if (!selected) {
        await worker.discardSource(item, version);
        throw conflict();
      }
      if (item.sourceVersion) await worker.discardSource(item, item.sourceVersion);
      return view(next);
    },
    async get(context: ExecutionContext, id: string) { authorize(context, false); return publicView(await record(context.workspace, id)); },
    async list(context: ExecutionContext) { authorize(context, false); return Promise.all((await repository.imports(context.workspace)).map(item => publicView(item))); },
    async change(context: ExecutionContext, { id, revision }: Change, action: Action) {
      authorize(context, true);
      if (!tasks) throw new WorkspaceError("unavailable", "Install the workspace task worker before starting a migration.");
      const stored = await record(context.workspace, id);
      const visible = await publicView(stored);
      const current = { ...stored, state: visible.state, pending: visible.pending };
      if (current.state === "ended" && action === "end") return view(current);
      if (current.revision !== revision) throw conflict();
      if (current.state === "awaiting_source" && action !== "end" || current.state === "ended" || current.pending === "end" || current.pending && (action === "run" || action === "retry") || action === "retry" && !current.failures.length) throw conflict();
      const next = { ...current, pending: action, state: action === "run" || action === "retry" ? "running" as const : current.state, reason: undefined,
        revision: revision + 1, task: randomUUID() };
      await repository.atomically(async (store) => {
        if (!await store.putImport(next, revision)) throw conflict();
        await tasks.enqueue("mail.import.process", { id, revision: next.revision }, context, { id: next.task, priority: "interactive" });
        await announce(context, next);
        if (action === "run" || action === "retry") await notify(context, next, "started");
      });
      return view(next);
    },
  };
}

export type MailImports = ReturnType<typeof mailImports>;
