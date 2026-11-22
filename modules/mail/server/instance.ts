import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ConfigValue } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import { domainOf, isAddress, TEST_DOMAIN, TEST_PEOPLE, testAddress, type InstanceView, type MailboxEntry, type MailboxRights } from "@open-workspace/mail-contracts";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { commandWords, newSecret, startLocal, stopLocal, type LocalOptions } from "./local.ts";
import { shareWith, stalwartAdmin } from "./providers/stalwart.ts";
import type { AccessRecord, InstanceRecord, MailboxRecord, MailRepository } from "./repository.ts";

/*
 * Admin › Apps › Mail on the server (MAIL-010 to MAIL-012, MAIL-024): the organization's Stalwart instance, connected
 * by the deployment's administrators or started as the local test; its domains; the mailboxes of the organization,
 * personal and shared, with who may read, send as and manage each. The workspace makes each Stalwart account with a
 * long random secret it seals and never shows, and signs in to Stalwart with it (decision 0047). A shared mailbox's
 * members are the workspace's; Stalwart is brought in line by sharing its folders with their own accounts.
 */

export const DEFAULT_RELEASES = "https://github.com/stalwartlabs/stalwart/releases/download";

export interface InstanceOptions {
  repository: MailRepository;
  secrets: SecretStore;
  configuration?: ConfigurationService;
  events?: Events;
  memberships?: Memberships;
  /** The folder of the module's own in the data directory. */
  directory(): Promise<string>;
  now?(): number;
}

const SETTING = "setting:mail.adminSecret";

export const deploymentAdministers = (context: ExecutionContext) => context.scopes.includes("admin");
export const organizationAdministers = (context: ExecutionContext) => administers(context.role) || deploymentAdministers(context);

const forbidden = (message: string) => new WorkspaceError("forbidden", message);
function deploymentOnly(context: ExecutionContext) {
  if (!deploymentAdministers(context)) throw forbidden("Only the deployment's administrators connect or start a mail instance (MAIL-010).");
}
function organizationOnly(context: ExecutionContext) {
  if (!organizationAdministers(context)) throw forbidden("Only the organization's administrators manage its mail.");
}

export function createInstances(options: InstanceOptions) {
  const { repository, secrets, configuration, events } = options;
  const now = options.now ?? Date.now;
  const setting = async <T extends ConfigValue>(key: string) => configuration?.value<T>(key).catch(() => undefined);
  const announce = async (context: ExecutionContext, type: string, data: Record<string, unknown>, subject: string) => {
    if (events) await events.publish(context, type, data, { subject });
  };

  /** Whether this deployment offers self-hosted mail at all (MAIL-003). */
  const available = async () => (await setting<boolean>("mail.selfHosted")) ?? true;

  /**
   * The organization's instance: the one connected or started for it, or, for the deployment's first organization,
   * the one its settings name (`WORKSPACE_MAIL_MODE=connected` with the address and the secret).
   */
  async function instanceOf(workspace: string): Promise<InstanceRecord | undefined> {
    if (!(await available())) return undefined;
    const stored = await repository.instance(workspace);
    if (stored) return stored;
    if (workspace !== "default" || (await setting<string>("mail.mode")) !== "connected") return undefined;
    const address = await setting<string>("mail.jmapAddress");
    if (!address) return undefined;
    return {
      workspace, mode: "connected", address, adminUser: (await setting<string>("mail.adminUser")) ?? "admin", secretRef: SETTING,
      domains: (await setting<string[]>("mail.domains")) ?? [], version: 0, changedAt: 0, changedBy: "deployment",
    };
  }

  async function adminOf(instance: InstanceRecord) {
    const secret = instance.secretRef === SETTING ? await configuration?.secret("mail.adminSecret") : await secrets.read(instance.secretRef);
    if (!secret) throw new WorkspaceError("not_configured", "The workspace has no administrator's secret for the mail instance. An administrator connects it again.");
    return stalwartAdmin({ address: instance.address, login: instance.adminUser, secret });
  }

  async function view(context: ExecutionContext): Promise<InstanceView> {
    organizationOnly(context);
    const instance = await instanceOf(context.workspace);
    if (!instance) return { mode: "off", available: await available(), domains: [], version: 0 };
    return {
      mode: instance.mode, available: true, address: instance.address, domains: instance.domains, ...(instance.health ? { health: instance.health } : {}),
      ...(instance.testAddresses ? { testAddresses: instance.testAddresses } : {}), ...(instance.task ? { task: instance.task } : {}), version: instance.version,
    };
  }

  /** Asks the instance how it is, and keeps the answer (MAIL-010). */
  async function check(instance: InstanceRecord): Promise<InstanceRecord> {
    let health: NonNullable<InstanceRecord["health"]>;
    let domains = instance.domains;
    try {
      const admin = await adminOf(instance);
      const about = await admin.health();
      domains = await admin.domains();
      health = { at: now(), ok: true, ...(about.version ? { version: about.version } : {}) };
    } catch (error) {
      health = { at: now(), ok: false, message: (error as Error).message };
    }
    const next = { ...instance, health, domains };
    if (instance.secretRef !== SETTING) await repository.putInstance(next);
    return next;
  }

  async function connect(context: ExecutionContext, input: { address: string; adminUser?: string; adminSecret: string; expectedVersion?: number }) {
    deploymentOnly(context);
    if (!(await available())) throw new WorkspaceError("not_enabled", "This deployment does not offer self-hosted mail (WORKSPACE_MAIL_SELF_HOSTED).");
    let address: URL;
    try { address = new URL(input.address); } catch { throw new WorkspaceError("invalid_input", "The address is the instance's http or https address, such as https://mail.example.com."); }
    if (!/^https?:$/.test(address.protocol)) throw new WorkspaceError("invalid_input", "The address is an http or https address.");
    // The connection to Stalwart is protected: TLS, or the machine itself (MAIL-063).
    if (address.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(address.hostname)) {
      throw new WorkspaceError("invalid_input", "An instance on another machine is reached over https, so that its credentials are protected on the way (MAIL-063).");
    }
    const existing = await repository.instance(context.workspace);
    if (input.expectedVersion !== undefined && (existing?.version ?? 0) !== input.expectedVersion) throw new WorkspaceError("conflict", "Someone changed the mail instance since you read it. Read it again.");
    const adminUser = input.adminUser?.trim() || "admin";
    const probe = stalwartAdmin({ address: address.toString().replace(/\/$/, ""), login: adminUser, secret: input.adminSecret });
    const about = await probe.health();
    const domains = await probe.domains();
    const secretRef = await secrets.write(input.adminSecret, existing?.secretRef?.startsWith("secret:") ? existing.secretRef : undefined);
    const record: InstanceRecord = {
      workspace: context.workspace, mode: "connected", address: address.toString().replace(/\/$/, ""), adminUser, secretRef, domains,
      health: { at: now(), ok: true, ...(about.version ? { version: about.version } : {}) }, version: (existing?.version ?? 0) + 1, changedAt: now(), changedBy: context.actor.id,
    };
    if (existing?.mode === "test") await stopLocal(context.workspace);
    await repository.atomically(async (store) => {
      await store.putInstance(record);
      await announce(context, "mail.instance.changed", { change: "connected", mode: "connected" }, context.workspace);
    });
    return view(context);
  }

  async function test(context: ExecutionContext) {
    organizationOnly(context);
    const instance = await instanceOf(context.workspace);
    if (!instance) throw new WorkspaceError("not_configured", "Self-hosted mail is not connected. Start the local test or connect an instance first.");
    const checked = await check(instance);
    await announce(context, "mail.instance.changed", { change: "tested", mode: checked.mode, ok: checked.health?.ok ?? false }, context.workspace);
    return { ok: checked.health?.ok ?? false, ...(checked.health?.message ? { message: checked.health.message } : {}), instance: await view(context) };
  }

  async function disconnect(context: ExecutionContext) {
    deploymentOnly(context);
    const instance = await repository.instance(context.workspace);
    if (!instance) throw new WorkspaceError("not_found", "There is no mail instance to disconnect.");
    await stopLocal(context.workspace);
    // Its mail stays on the instance; the workspace forgets only how to reach it.
    await repository.atomically(async (store) => {
      await store.removeInstance(context.workspace);
      await announce(context, "mail.instance.changed", { change: "disconnected", mode: "off" }, context.workspace);
    });
    return view(context);
  }

  async function localOptions(directory: string): Promise<LocalOptions> {
    const command = (await setting<string>("mail.stalwartCommand"))?.trim();
    const sha256 = (await setting<string>("mail.stalwartSha256"))?.trim();
    return {
      directory, releases: (await setting<string>("mail.stalwartReleases")) ?? DEFAULT_RELEASES,
      ...(command ? { command: commandWords(command) } : {}), ...(sha256 ? { sha256 } : {}),
    };
  }

  /** A Stalwart account for an address, made or found, with a sealed secret that opens it; a retry keeps the one there. */
  async function accountFor(instance: InstanceRecord, address: string, description: string, sealed?: string) {
    const admin = await adminOf(instance);
    const known = sealed ? await secrets.read(sealed) : undefined;
    const secret = known ?? newSecret();
    const accountId = await admin.addAccount(address, secret, description);
    const secretRef = await secrets.write(secret, sealed);
    return { accountId, secretRef };
  }

  /**
   * Sets the local test up (MAIL-011): the release, SQLite, the loopback listeners, the demonstration domain, and Alice
   * and Bob, bound to the administrator who asked, with Alice's inbox first. Run again, it keeps what is there.
   */
  async function startTest(context: ExecutionContext, taskId?: string) {
    deploymentOnly(context);
    if (!(await available())) throw new WorkspaceError("not_enabled", "This deployment does not offer self-hosted mail (WORKSPACE_MAIL_SELF_HOSTED).");
    const existing = await repository.instance(context.workspace);
    if (existing && existing.mode !== "test") throw new WorkspaceError("conflict", "This organization has a production instance connected. Disconnect it before starting the local test.");
    const directory = existing?.local?.directory ?? join(await options.directory(), "stalwart", context.workspace);
    const adminSecretRef = existing?.secretRef ?? await secrets.write(newSecret());
    const adminSecret = await secrets.read(adminSecretRef);
    if (!adminSecret) throw new WorkspaceError("internal", "The local test's administrator secret could not be read.");
    const local = await startLocal(context.workspace, await localOptions(directory), { login: "admin", secret: adminSecret }, existing?.local);
    let instance: InstanceRecord = {
      workspace: context.workspace, mode: "test", address: local.address, adminUser: "admin", secretRef: adminSecretRef, domains: existing?.domains ?? [],
      local: { directory, ...local.ports }, testAddresses: TEST_PEOPLE.map(testAddress), ...(taskId ? { task: taskId } : {}),
      version: (existing?.version ?? 0) + 1, changedAt: now(), changedBy: context.actor.id,
    };
    await repository.putInstance(instance);
    await (await adminOf(instance)).addDomain(TEST_DOMAIN);
    const mailboxes = await repository.mailboxes(context.workspace);
    for (const person of TEST_PEOPLE) {
      const address = testAddress(person);
      const name = person[0].toUpperCase() + person.slice(1);
      const known = mailboxes.find((mailbox) => mailbox.address === address);
      const { accountId, secretRef } = await accountFor(instance, address, name, known?.secretRef);
      const mailbox: MailboxRecord = known ? { ...known, accountId, secretRef, state: "ok" } : {
        workspace: context.workspace, id: `mb${randomUUID().replaceAll("-", "").slice(0, 12)}`, provider: "stalwart", kind: "personal", address, name, login: address,
        secretRef, state: "ok", test: true, accountId, createdAt: now(), createdBy: context.actor.id,
      };
      await repository.putMailbox(mailbox);
      const [access] = await repository.access(context.workspace, { mailbox: mailbox.id, user: context.actor.id });
      if (!access) await repository.putAccess(ownerAccess(context, mailbox.id));
      if (!known) await announce(context, "mail.mailbox.changed", { mailbox: mailbox.id, change: "created", kind: "personal" }, mailbox.id);
    }
    instance = await check({ ...instance, task: undefined });
    delete instance.task;
    await repository.putInstance(instance);
    await announce(context, "mail.instance.changed", { change: "test-ready", mode: "test" }, context.workspace);
    return view(context);
  }

  /** Starts again, as they were, the local tests this deployment set up, when the server starts. */
  async function resume(): Promise<string[]> {
    const notes: string[] = [];
    for (const instance of await repository.instances()) {
      if (instance.mode !== "test" || !instance.local) continue;
      const secret = await secrets.read(instance.secretRef);
      if (!secret) continue;
      try {
        const local = await startLocal(instance.workspace, await localOptions(instance.local.directory), { login: "admin", secret }, instance.local);
        await check({ ...instance, address: local.address });
      } catch (error) {
        notes.push(`Mail: the local test of ${instance.workspace} did not start again: ${(error as Error).message}`);
      }
    }
    return notes;
  }

  const ownerAccess = (context: ExecutionContext, mailbox: string): AccessRecord => ({
    workspace: context.workspace, mailbox, user: context.actor.id, name: context.actor.name, read: true, sendAs: true, manage: true, owner: true,
    changedAt: now(), changedBy: context.actor.id,
  });

  async function entries(context: ExecutionContext): Promise<MailboxEntry[]> {
    organizationOnly(context);
    const access = await repository.access(context.workspace, {});
    return (await repository.mailboxes(context.workspace)).map((mailbox) => ({
      id: mailbox.id, address: mailbox.address, name: mailbox.name, kind: mailbox.kind, provider: mailbox.provider, state: mailbox.state, createdAt: mailbox.createdAt,
      members: access.filter((row) => row.mailbox === mailbox.id).map((row) => ({ user: row.user, name: row.name, owner: row.owner, rights: { read: row.read || row.owner, sendAs: row.sendAs || row.owner, manage: row.manage || row.owner } })),
    }));
  }

  async function personOf(context: ExecutionContext, user: string) {
    if (user === context.actor.id) return { id: user, name: context.actor.name };
    if (!options.memberships) return { id: user, name: user };
    const [person] = await options.memberships.people(context.workspace, [user]);
    if (!person) throw new WorkspaceError("not_found", `${user} is not a member of this organization.`);
    return { id: person.id, name: person.name };
  }

  /** A mailbox of the organization on its instance: a person's own, or a shared one such as support@ (MAIL-024). */
  async function createMailbox(context: ExecutionContext, input: { address: string; name?: string; kind: "personal" | "shared"; user?: string }) {
    organizationOnly(context);
    const instance = await instanceOf(context.workspace);
    if (!instance) throw new WorkspaceError("not_configured", "Self-hosted mail is not connected. Start the local test or connect an instance first.");
    const address = input.address.trim().toLowerCase();
    if (!isAddress(address)) throw new WorkspaceError("invalid_input", `${input.address} is not an address.`);
    if (!instance.domains.map((domain) => domain.toLowerCase()).includes(domainOf(address))) {
      throw new WorkspaceError("invalid_input", `${domainOf(address)} is not a domain of this instance. Its domains are ${instance.domains.join(", ") || "none yet"}.`);
    }
    if ((await repository.mailboxes(context.workspace)).some((mailbox) => mailbox.address === address && mailbox.provider === "stalwart")) {
      throw new WorkspaceError("conflict", `${address} exists already.`);
    }
    const owner = input.kind === "personal" ? await personOf(context, input.user ?? context.actor.id) : undefined;
    const name = input.name?.trim() || (owner?.name ?? address.slice(0, address.indexOf("@")));
    const { accountId, secretRef } = await accountFor(instance, address, name);
    const mailbox: MailboxRecord = {
      workspace: context.workspace, id: `mb${randomUUID().replaceAll("-", "").slice(0, 12)}`, provider: "stalwart", kind: input.kind, address, name, login: address,
      secretRef, state: "ok", accountId, ...(instance.mode === "test" ? { test: true } : {}), createdAt: now(), createdBy: context.actor.id,
    };
    await repository.atomically(async (store) => {
      await store.putMailbox(mailbox);
      if (owner) await store.putAccess({ workspace: context.workspace, mailbox: mailbox.id, user: owner.id, name: owner.name, read: true, sendAs: true, manage: true, owner: true, changedAt: now(), changedBy: context.actor.id });
      await announce(context, "mail.mailbox.changed", { mailbox: mailbox.id, change: "created", kind: input.kind }, mailbox.id);
    });
    return (await entries(context)).find((entry) => entry.id === mailbox.id)!;
  }

  /** Whether the caller may manage a mailbox's members: an administrator, or a member with the right (MAIL-024). */
  async function managing(context: ExecutionContext, mailboxId: string) {
    const mailbox = await repository.mailbox(context.workspace, mailboxId);
    if (!mailbox) throw new WorkspaceError("not_found", "There is no such mailbox in this organization.");
    if (organizationAdministers(context)) return mailbox;
    const [row] = await repository.access(context.workspace, { mailbox: mailboxId, user: context.actor.id });
    if (!row?.manage && !row?.owner) throw forbidden(`You may not manage who uses ${mailbox.address}.`);
    return mailbox;
  }

  /** Brings Stalwart's sharing of a shared mailbox in line with its members, where they have accounts there. */
  async function carryOver(workspace: string, mailbox: MailboxRecord) {
    if (mailbox.provider !== "stalwart" || mailbox.kind !== "shared") return;
    const instance = await instanceOf(workspace);
    const credential = mailbox.secretRef ? await secrets.read(mailbox.secretRef) : undefined;
    if (!instance || !credential) return;
    const access = await repository.access(workspace, { mailbox: mailbox.id });
    const own = await repository.mailboxes(workspace);
    // Each member's own Stalwart address: the personal mailbox there that they own, if they have one.
    const addresses = new Map<string, string>();
    for (const row of await repository.access(workspace, {})) {
      const entry = own.find((candidate) => candidate.id === row.mailbox && candidate.provider === "stalwart" && candidate.kind === "personal" && row.owner);
      if (entry && !addresses.has(row.user)) addresses.set(row.user, entry.address);
    }
    const shared = access.filter((row) => addresses.has(row.user)).map((row) => ({ address: addresses.get(row.user)!, read: row.read, sendAs: row.sendAs }));
    await shareWith({ mailbox, credential, address: instance.address }, shared);
  }

  async function setMember(context: ExecutionContext, input: { mailbox: string; user: string } & Partial<MailboxRights>) {
    const mailbox = await managing(context, input.mailbox);
    if (mailbox.kind === "personal") throw new WorkspaceError("invalid_input", `${mailbox.address} is a person's own mailbox. Members are given to shared mailboxes.`);
    const person = await personOf(context, input.user);
    const [before] = await repository.access(context.workspace, { mailbox: mailbox.id, user: person.id });
    const row: AccessRecord = {
      workspace: context.workspace, mailbox: mailbox.id, user: person.id, name: person.name, read: input.read ?? before?.read ?? true, sendAs: input.sendAs ?? before?.sendAs ?? false,
      manage: input.manage ?? before?.manage ?? false, owner: false, changedAt: now(), changedBy: context.actor.id,
    };
    // Sending as the address or managing it means seeing what it holds.
    if (row.sendAs || row.manage) row.read = true;
    await repository.atomically(async (store) => {
      await store.putAccess(row);
      await announce(context, "mail.mailbox.changed", { mailbox: mailbox.id, change: "member-set", user: person.id, rights: { read: row.read, sendAs: row.sendAs, manage: row.manage } }, mailbox.id);
    });
    await carryOver(context.workspace, mailbox).catch(() => undefined);
    return (await entries({ ...context, scopes: [...context.scopes, "admin"] })).find((entry) => entry.id === mailbox.id)!;
  }

  async function removeMember(context: ExecutionContext, input: { mailbox: string; user: string }) {
    const mailbox = await managing(context, input.mailbox);
    const [row] = await repository.access(context.workspace, { mailbox: mailbox.id, user: input.user });
    if (!row) throw new WorkspaceError("not_found", "That person is not a member of the mailbox.");
    if (row.owner) throw new WorkspaceError("invalid_input", "The owner of a personal mailbox is not removed from it; remove the mailbox instead.");
    await repository.atomically(async (store) => {
      await store.removeAccess(context.workspace, mailbox.id, input.user);
      await announce(context, "mail.mailbox.changed", { mailbox: mailbox.id, change: "member-removed", user: input.user }, mailbox.id);
    });
    await carryOver(context.workspace, mailbox).catch(() => undefined);
    return (await entries({ ...context, scopes: [...context.scopes, "admin"] })).find((entry) => entry.id === mailbox.id)!;
  }

  /** Takes a mailbox out of the workspace. Its mail stays with its provider, which nothing here deletes. */
  async function removeMailbox(context: ExecutionContext, id: string) {
    organizationOnly(context);
    const mailbox = await repository.mailbox(context.workspace, id);
    if (!mailbox) throw new WorkspaceError("not_found", "There is no such mailbox in this organization.");
    await repository.atomically(async (store) => {
      await store.removeMailbox(context.workspace, id);
      await announce(context, "mail.mailbox.changed", { mailbox: id, change: "removed", kind: mailbox.kind }, id);
    });
    return { removed: id, address: mailbox.address };
  }

  return { instanceOf, view, connect, test, disconnect, startTest, resume, entries, createMailbox, setMember, removeMember, removeMailbox, available };
}

export type Instances = ReturnType<typeof createInstances>;
