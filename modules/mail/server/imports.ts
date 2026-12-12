import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { importAddressPattern, importImapProvider, importOwnerPattern, type MailImportView, type ImportImapProvider, type ImportSourceServer, type PersonalMailImport, type PrivateImportGrant, type PrivateImportLogin } from "@open-workspace/core/mail-import";
import { administers } from "@open-workspace/core/organization";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Notifications } from "@open-workspace/server-core/notifications";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import { ImportGrantRefused, type MailImportWorker } from "./import-worker.ts";
import type { MailAccounts } from "./accounts.ts";
import { isSelfHostedProvider } from "@open-workspace/mail-contracts";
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
function view({ id, source, target, sourceServer, imapProvider, revision, state, task, reason, pending, folders, failures }: MailImportRecord): MailImportView {
  return { id, source, target, ...(sourceServer && { privateSource: true as const }), ...(imapProvider && { imapProvider }), revision, state, ...(task && { task }), ...(pending && { pending }), ...(reason && { reason }), folders, failures };
}

export function mailImports(repository: MailRepository, worker: MailImportWorker, tasks?: Tasks, events?: Events, notifications?: Notifications, memberships?: Memberships,
  personalImports?: (workspace: string) => Promise<boolean>, oauth?: MailAccounts["importOAuth"]) {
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
  function person(context: ExecutionContext, write: boolean) {
    if (context.actor.kind !== "person" || !context.scopes.includes(write ? "write" : "read")) {
      throw new WorkspaceError("forbidden", "Sign in with access to your own mailbox.");
    }
  }
  async function boundTo(store: MailRepository, workspace: string, user: string, target: string) {
    const bindings = await store.bindings(workspace, user);
    return bindings.some(row => row.address === target && isSelfHostedProvider(row.provider) && row.state === "active" && (!row.kind || row.kind === "personal"));
  }
  async function isMember(workspace: string, user: string) {
    return (await memberships?.of(user))?.some(entry => entry.id === workspace) ?? false;
  }
  async function mayCopy(workspace: string, owner: string, target: string, transaction?: MailRepository) {
    if (!await personalImports?.(workspace)) return false;
    const member = transaction
      ? await memberships?.withTransactionReads?.(() => isMember(workspace, owner))
      : await isMember(workspace, owner);
    return Boolean(member && await boundTo(transaction ?? repository, workspace, owner, target));
  }
  async function requireTarget(item: MailImportRecord) {
    if (!await mayCopy(item.workspace, item.sourceOwner, item.target)) throw new WorkspaceError("forbidden", "Personal import is unavailable for this mailbox.");
  }
  async function owned(context: ExecutionContext, id: string, target?: string) {
    const item = await record(context.workspace, id);
    if (!item.personal || item.sourceOwner !== context.actor.id || (target !== undefined && item.target !== target)) throw missing();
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

  tasks?.defineQueue({ name: "mail.import", concurrency: 1, timeoutMs: 24 * 60 * 60_000, maxWaiting: 1000, maxWaitingPerOrganization: 50, organizationShare: 1 });
  tasks?.define({
    kind: "mail.import.process", queue: "mail.import", description: "Copy a selected IMAP mailbox to its organization's mailbox or stop and erase its private archive.",
    async run({ id, revision }: Change, { task, context, signal }) {
      const item = await record(context.workspace, id);
      if (item.revision !== revision || item.task !== task.id || !item.pending) return;
      try {
        if (item.personal && item.sourceOwner === context.actor.id) person(context, true);
        else authorize(context, true);
        const activeCopy = item.personal && (item.pending === "run" || item.pending === "retry");
        async function currentPermission() {
          await requireTarget(item);
          if (context.delegation && !await tasks?.ownedTask(task.id, context, "write")) {
            throw new WorkspaceError("forbidden", "The program no longer has access to this mailbox.");
          }
        }
        if (activeCopy) await currentPermission();
        const managed = item.renewableSource && (item.pending === "run" || item.pending === "retry");
        const apply = (renewed = false) => worker.apply(item, item.pending!, context, activeCopy ? currentPermission : undefined, renewed);
        let renewAt = managed ? await worker.renew(item, context) : Infinity;
        let recovered = false, remote = await apply();
        while (remote.state === "running" || remote.state === "ending" || (managed && !recovered && remote.state === "failed" && remote.reason === "reconnect")) {
          signal.throwIfAborted();
          if ((await record(context.workspace, id)).revision !== revision) return;
          await wait(1000, undefined, { signal });
          if (activeCopy) {
            try { await currentPermission(); }
            catch (failure) {
              await worker.cancelAttempt(item);
              throw failure;
            }
          }
          if (managed && !recovered && remote.state === "failed" && remote.reason === "reconnect") {
            recovered = true;
            renewAt = await worker.renew(item, context, true);
            remote = await apply(true);
            continue;
          }
          if (managed && Date.now() >= renewAt) renewAt = await worker.renew(item, context);
          const current = await worker.status(item);
          if (!current) throw new RetryLater("The private worker lost this run's status.", 2_000);
          remote = current;
          if (managed && current.state === "stopped" && current.reason === "interrupted") remote = await apply();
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
        if (error instanceof ImportGrantRefused) {
          await worker.cancelAttempt(item);
          await finish(item, { state: "failed", reason: "reconnect" }, context);
          return { id: item.id, state: "failed" };
        }
        if (error instanceof RetryLater) throw error;
        await finish(item, { state: "failed", reason: "copy_failed" }, context);
        throw new WorkspaceError("unavailable", "The mail migration could not finish. Read its status before trying again.");
      }
    },
  });

  async function create(context: ExecutionContext, input: { id: string; sourceOwner: string; source: string; target: string; sourceServer?: ImportSourceServer; imapProvider?: ImportImapProvider }, personal = false) {
    if (personal) person(context, true); else authorize(context, true);
    if (!uuid.test(input.id)) throw new WorkspaceError("invalid_input", "Supply a UUID for the import.");
    const source = input.source.trim().toLowerCase(), target = input.target.trim().toLowerCase();
    if (![source, target].every(address => address.length <= 320 && addressPattern.test(address)) || !ownerPattern.test(input.sourceOwner)) {
      throw new WorkspaceError("invalid_input", "Supply two complete mailbox addresses and a valid source owner.");
    }
    const sourceServer = input.sourceServer && { ...input.sourceServer, host: input.sourceServer.host.trim().toLowerCase() };
    if (input.imapProvider && (!sourceServer || importImapProvider(sourceServer) !== input.imapProvider)) {
      throw new WorkspaceError("invalid_input", "Select the documented TLS endpoint for this mail service.");
    }
    if (sourceServer && !await isMember(context.workspace, input.sourceOwner)) {
      throw new WorkspaceError("not_found", "Select a current member whose source address is being migrated.");
    }
    const item: MailImportRecord = { id: input.id, workspace: context.workspace, sourceOwner: input.sourceOwner, source, target,
      archive: randomUUID(), createdBy: context.actor.id, revision: 0, ...(personal && { personal: true }), ...(sourceServer && { sourceServer }), ...(input.imapProvider && { imapProvider: input.imapProvider }), state: sourceServer ? "awaiting_source" : "ready", folders: [], failures: [] };
    if (personal) await requireTarget(item);
    const previous = await repository.importRecord(context.workspace, input.id);
    if (!previous) {
      await worker.check(item, context);
      const added = await repository.atomically(async (store) => {
        if (personal && !await mayCopy(item.workspace, item.sourceOwner, item.target, store)) throw missing();
        if (!await store.putImport(item, null)) return false;
        await announce(context, item);
        return true;
      });
      if (added) return view(item);
    }
    const existing = previous ?? await record(context.workspace, input.id);
    if (Boolean(existing.personal) !== personal || existing.imapProvider !== input.imapProvider || existing.sourceOwner !== input.sourceOwner || existing.source !== source || existing.target !== target || existing.sourceServer?.host !== sourceServer?.host || existing.sourceServer?.port !== sourceServer?.port || existing.sourceServer?.security !== sourceServer?.security) throw conflict();
    return view(existing);
  }
  async function signInRecord(context: ExecutionContext, id: string, personal: boolean) {
    if (personal) person(context, true); else authorize(context, true);
    if (context.delegation || context.actor.agent || context.actor.kind !== "person") {
      throw new WorkspaceError("forbidden", "Provide this sign-in directly in your signed-in session.");
    }
    const item = personal ? await owned(context, id) : await record(context.workspace, id);
    if (item.personal) {
      if (!personal) throw new WorkspaceError("forbidden", "Only the member can supply their personal source sign-in.");
      await requireTarget(item);
    }
    if (!item.sourceServer || item.pending || !["awaiting_source", "failed", "ready"].includes(item.state)) throw conflict();
    return item;
  }
  async function privateLogin(context: ExecutionContext, input: PrivateImportLogin, personal = false, grant?: PrivateImportGrant) {
    const item = await signInRecord(context, input.id, personal);
    if (item.imapProvider && input.authentication !== "oauth") throw new WorkspaceError("invalid_input", "Provide a delegated IMAP access token for the selected mail service.");
    if (item.revision === input.revision + 1 && item.state === "ready") {
      if (grant || !item.sourceVersion) throw conflict();
      await worker.privateLogin(item, context, input, item.sourceVersion, true);
      return view(item);
    }
    if (item.revision !== input.revision) throw conflict();
    const version = randomUUID();
    await worker.privateLogin(item, context, input, version, false, grant);
    const next = { ...item, renewableSource: grant ? true as const : undefined, sourceVersion: version, revision: item.revision + 1, state: "ready" as const, reason: undefined };
    try {
      await repository.atomically(async store => {
        if (personal && !await mayCopy(item.workspace, item.sourceOwner, item.target, store)) throw conflict();
        if (!await store.putImport(next, item.revision)) throw conflict();
        await announce(context, next);
      });
    } catch (failure) {
      // A lost acknowledgement may have committed the selection. Never discard the selected generation.
      if ((await record(item.workspace, item.id)).sourceVersion !== version) await worker.discardSource(item, version);
      throw failure;
    }
    if (item.sourceVersion) await worker.discardSource(item, item.sourceVersion);
    return view(next);
  }
  async function change(context: ExecutionContext, { id, revision }: Change, action: Action, target?: string) {
    if (target !== undefined) person(context, true); else authorize(context, true);
    if (!tasks) throw new WorkspaceError("unavailable", "Install the workspace task worker before starting a migration.");
    const stored = target !== undefined ? await owned(context, id, target.toLowerCase()) : await record(context.workspace, id);
    const copying = stored.personal && (action === "run" || action === "retry");
    if (copying) await requireTarget(stored);
    const visible = await publicView(stored);
    const current = { ...stored, state: visible.state, pending: visible.pending };
    if (current.state === "ended" && action === "end") return view(current);
    if (current.revision !== revision) throw conflict();
    if (current.state === "awaiting_source" && action !== "end" || current.state === "ended" || current.pending === "end" || current.pending && (action === "run" || action === "retry") || action === "retry" && !current.failures.length) throw conflict();
    const next = { ...current, pending: action, state: action === "run" || action === "retry" ? "running" as const : current.state, reason: undefined,
      revision: revision + 1, task: randomUUID() };
    await repository.atomically(async (store) => {
      if (copying && !await mayCopy(stored.workspace, stored.sourceOwner, stored.target, store)) throw missing();
      if (!await store.putImport(next, revision)) throw conflict();
      await tasks.enqueue("mail.import.process", { id, revision: next.revision }, context, { id: next.task, priority: "interactive" });
      await announce(context, next);
      if (action === "run" || action === "retry") await notify(context, next, "started");
    });
    return view(next);
  }
  return {
    create, privateLogin, change,
    async beginOAuth(context: ExecutionContext, intent: Change & { personal: boolean }) {
      const item = await signInRecord(context, intent.id, intent.personal);
      if (!oauth || !item.imapProvider || item.revision !== intent.revision) throw conflict();
      await worker.check(item, context);
      return oauth.begin(context, item.imapProvider, intent, item.source);
    },
    async finishOAuth(context: ExecutionContext, state: string, code?: string) {
      if (!oauth || context.delegation || context.actor.agent || context.actor.kind !== "person") throw missing();
      const pending = await oauth.returned(context, state);
      const item = await signInRecord(context, pending.id, pending.personal);
      if (pending.provider !== item.imapProvider || pending.revision !== item.revision) throw conflict();
      const destination = { personal: pending.personal, target: item.target };
      if (!code) return { ...destination, status: "denied" as const };
      await worker.check(item, context);
      try {
        const { access, ...grant } = await pending.exchange(code);
        await privateLogin(context, { id: pending.id, revision: pending.revision, login: item.source, authentication: "oauth", credential: access }, pending.personal, grant);
        return { ...destination, status: "ready" as const };
      } catch (failure) {
        if (failure instanceof WorkspaceError && ["invalid_input", "precondition_failed", "not_configured", "unavailable"].includes(failure.code)) return { ...destination, status: "failed" as const };
        throw failure;
      }
    },
    async get(context: ExecutionContext, id: string) { authorize(context, false); return publicView(await record(context.workspace, id)); },
    async list(context: ExecutionContext) { authorize(context, false); return Promise.all((await repository.imports(context.workspace)).map(item => publicView(item))); },
    createPersonal: (context: ExecutionContext, input: PersonalMailImport) => create(context, { ...input, sourceOwner: context.actor.id }, true),
    async personalList(context: ExecutionContext, target: string) {
      person(context, false);
      const address = target.toLowerCase();
      const imports = (await repository.imports(context.workspace)).filter(item => item.personal && item.sourceOwner === context.actor.id && item.target === address);
      return { canStart: await mayCopy(context.workspace, context.actor.id, address), imports: await Promise.all(imports.map(publicView)) };
    },
  };
}

export type MailImports = ReturnType<typeof mailImports>;
