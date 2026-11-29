import { randomUUID } from "node:crypto";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import type { MailRoute, MailSenderView, SenderRecord } from "@open-workspace/core/notification";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { OrganizationFacts, OrganizationMailServer, OutboundMail, OutboundMessage } from "@open-workspace/server-core/outbound-mail";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import type { NotificationsRepository } from "../repository.ts";
import { isLoopback, smtpSubmit, SmtpRefusal, writeMessage, type SmtpRelay, type SmtpSecurity } from "./smtp.ts";

/*
 * The workspace's own mail (K3, the owner's decision of 2026-11-25): what answers `OUTBOUND_MAIL`. Each organization's
 * administrators choose how it leaves, through the organization's own mail server where a module offers one, or
 * through an outside SMTP relay, and whom it is from: by default no-reply at the organization's primary verified
 * domain, under the organization's name.
 *
 * - `send` never sends in the request that asks: it seals the message and queues the task `outbound.message.send`,
 *   which hands it over with retries and forgets the sealed copy once it is done. Without a way chosen, nothing is
 *   queued and the caller is told `not_configured`; `ready` says so beforehand.
 * - Every attempt is audited and told as an event, `outbound.message.sent` or `outbound.message.failed`, with the
 *   route and never a word of the message; what became of the last one is kept, so that Admin shows it.
 * - The organization's name and domains, and its own mail server, are registered by the modules that know them
 *   (outbound-mail.ts): this module depends on none of them, so that they can all name the port.
 */

export const OUTBOUND_QUEUE = "outbound.mail";
export const OUTBOUND_SEND = "outbound.message.send";
/** What DMARC asks for while an organization starts out: report, and change nothing (Google's recommended first record). */
const DMARC_START = (domain: string) => `v=DMARC1; p=none; rua=mailto:dmarc-reports@${domain}`;

export const outboundEvents: EventDefinition[] = [{
  type: "outbound.message.sent", version: 1,
  description: "A message the workspace sends of its own accord, such as an invitation or notification mail, was handed to the organization's mail server or its SMTP relay. Carries the route, never the message.",
  data: {
    type: "object", required: ["message", "route", "attempt"], additionalProperties: false,
    properties: { message: { type: "string", description: "The task that sent it." }, route: { type: "string", enum: ["server", "smtp"] }, attempt: { type: "integer" } },
  },
}, {
  type: "outbound.message.failed", version: 1,
  description: "A message the workspace sends of its own accord could not be handed over. `final` says it is given up; otherwise it is tried again later. Carries the reason, never the message.",
  data: {
    type: "object", required: ["message", "route", "reason", "final"], additionalProperties: false,
    properties: {
      message: { type: "string", description: "The task that tried to send it." }, route: { type: "string", enum: ["off", "server", "smtp"] },
      reason: { type: "string", description: "What the server said, or why nothing could be tried." }, final: { type: "boolean" },
    },
  },
}];

/** How an organization's mail would leave now, as its settings, its facts and its server say. */
interface Resolved {
  route: MailRoute;
  from?: NonNullable<MailSenderView["from"]>;
  domains: string[];
  server: MailSenderView["server"];
  relay?: SmtpRelay;
  smtp: MailSenderView["smtp"];
  /** Why nothing would leave, in a sentence for an administrator. */
  problem?: string;
}

/** What the task carries: the recipient, and the message sealed among the secrets, or as it is where there is no store. */
interface SendInput {
  to: string;
  language?: string;
  sealed?: string;
  content?: Pick<OutboundMessage, "subject" | "text" | "calendar">;
}

export interface SenderOptions {
  configuration: ConfigurationService;
  tasks: Tasks;
  repository: NotificationsRepository;
  secrets?: SecretStore;
  events?: Events;
  audit?: AuditRepository;
  /** Replaces the SMTP client, for tests. */
  submit?: typeof smtpSubmit;
  now?(): number;
  log?(error: unknown): void;
}

export interface Sender {
  port: Required<OutboundMail>;
  /** How the organization's mail leaves and whether it does, for Admin. */
  view(workspace: string): Promise<MailSenderView>;
  /** Queues a test message to `to`, as any message is queued. */
  test(context: ExecutionContext, to: string, words: { subject: string; text: string; language: string }): Promise<{ task: string }>;
  /** The sender's name and address as the next message would carry them, for a test message's words. */
  resolve(workspace: string): Promise<Resolved>;
}

export function createSender(options: SenderOptions): Sender {
  const { configuration, tasks, repository } = options;
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const submit = options.submit ?? smtpSubmit;
  let facts: OrganizationFacts | undefined;
  let server: OrganizationMailServer | undefined;

  async function resolve(workspace: string): Promise<Resolved> {
    const at = placesOf(workspace);
    const read = <T extends string | number>(key: string) => configuration.value<T>(key, at);
    const route = (await read<MailRoute>("outbound.route")) ?? "off";
    const known = await facts?.organization(workspace).catch((error: unknown) => { log(error); return undefined; });
    const domains = known?.domains ?? [];
    const setAddress = (await read<string>("outbound.from.address"))?.trim();
    const setName = (await read<string>("outbound.from.name"))?.trim();
    const address = setAddress || (domains[0] ? `no-reply@${domains[0]}` : undefined);
    const from = address ? {
      address, name: setName || known?.name || "Open Workspace",
      addressFrom: setAddress ? "setting" as const : "domain" as const, nameFrom: setName ? "setting" as const : "organization" as const,
    } : undefined;

    const offered = server ? await server.state(workspace).catch((error: unknown) => ({ ready: false as const, reason: (error as Error).message })) : undefined;
    const serverView: MailSenderView["server"] = server
      ? { offered: true, module: server.module, ready: offered?.ready === true, ...(offered?.ready && offered.host ? { host: offered.host } : {}), ...(offered && !offered.ready ? { reason: offered.reason } : {}) }
      : { offered: false, ready: false };

    const host = (await read<string>("outbound.smtp.host"))?.trim() || undefined;
    const port = (await read<number>("outbound.smtp.port")) ?? 587;
    const security = (await read<SmtpSecurity>("outbound.smtp.security")) ?? "starttls";
    const user = (await read<string>("outbound.smtp.user"))?.trim() || undefined;
    const password = await configuration.secret("outbound.smtp.password", at);
    const smtp = { ...(host ? { host } : {}), port, security, ...(user ? { user } : {}), password: Boolean(password) };

    let problem: string | undefined;
    if (route === "off") problem = "No way to send is chosen: choose the organization's own mail server or an SMTP relay.";
    else if (route === "server" && !server) problem = "No app offers the organization's own mail server for the workspace's mail yet. Choose an SMTP relay instead.";
    else if (route === "server" && !offered?.ready) problem = offered && !offered.ready ? offered.reason : "The organization's mail server is not ready.";
    else if (route === "smtp" && !host) problem = "The SMTP relay's host is not set.";
    else if (route === "smtp" && security === "none" && !isLoopback(host!)) problem = "Without TLS a relay is reached only on this machine: choose STARTTLS or TLS.";
    else if (route === "smtp" && user && !password) problem = "The SMTP relay's password is not set.";
    if (!problem && !from) problem = "There is no sender's address: verify a domain of the organization, or set the sender's address.";
    return {
      route, domains, server: serverView, smtp, ...(from ? { from } : {}), ...(problem ? { problem } : {}),
      ...(route === "smtp" && host ? { relay: { host, port, security, ...(user ? { user, password: password ?? "" } : {}) } } : {}),
    };
  }

  /** The DNS records the sender's domain needs for the route, with the values the route knows. */
  async function records(workspace: string, resolved: Resolved): Promise<SenderRecord[]> {
    const domain = resolved.from?.address.split("@").pop() ?? resolved.domains[0];
    if (!domain) return [];
    const offered = resolved.route === "server" && server?.records ? await server.records(workspace, domain).catch((error: unknown) => { log(error); return []; }) : [];
    const has = (purpose: SenderRecord["purpose"]) => offered.some((record) => record.purpose === purpose);
    const host = resolved.server.host;
    return [
      ...offered,
      // A relay's provider names what its SPF record includes and gives the DKIM key; the organization's own server sends from its host.
      ...(has("spf") ? [] : [{ purpose: "spf" as const, type: "TXT" as const, name: domain, ...(resolved.route === "server" && host ? { value: `v=spf1 a:${host} ~all` } : {}) }]),
      ...(has("dkim") ? [] : [{ purpose: "dkim" as const, type: "TXT" as const, name: `selector._domainkey.${domain}` }]),
      ...(has("dmarc") ? [] : [{ purpose: "dmarc" as const, type: "TXT" as const, name: `_dmarc.${domain}`, value: DMARC_START(domain) }]),
    ];
  }

  const systemContext = (workspace: string, from?: ExecutionContext): ExecutionContext => ({
    workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID(),
    ...(from ? { correlationId: from.correlationId ?? from.requestId, causationId: from.requestId } : {}),
  });

  async function queue(workspace: string, message: Omit<OutboundMessage, "workspace">, context: ExecutionContext, maxAttempts?: number, key?: string) {
    await requireRoute(workspace);
    return queuePrepared(message, context, maxAttempts, key);
  }

  async function requireRoute(workspace: string) {
    const resolved = await resolve(workspace);
    if (resolved.problem) throw new WorkspaceError("not_configured", `This organization sends no mail: ${resolved.problem}`, { hint: "An administrator chooses how mail leaves in Admin › Apps › Workspace mail." });
  }

  async function queuePrepared(message: Omit<OutboundMessage, "workspace">, context: ExecutionContext, maxAttempts?: number, key?: string) {
    const content = { subject: message.subject, text: message.text, ...(message.calendar ? { calendar: message.calendar } : {}) };
    // A message may carry a single-use link: it waits sealed, as a secret is, and is forgotten once it is sent.
    const input: SendInput = {
      to: message.to, ...(message.language ? { language: message.language } : {}),
      ...(options.secrets ? { sealed: await options.secrets.write(JSON.stringify(content)) } : { content }),
    };
    const id = randomUUID();
    const task = await tasks.enqueue(OUTBOUND_SEND, input, context, { id, priority: "interactive", idempotencyKey: `${OUTBOUND_SEND}:${key ?? id}`, ...(maxAttempts ? { maxAttempts } : {}) });
    // A competing event may have queued the original already. Only that task's sealed body is still needed.
    if (task.id !== id) await forget(input);
    return task;
  }

  async function forget(input: SendInput) {
    if (input.sealed) await options.secrets?.write("", input.sealed).catch(log);
  }

  async function record(context: ExecutionContext, task: string, outcome: "done" | "unavailable" | "not_configured" | "precondition_failed", route: MailRoute) {
    await options.audit?.add({
      id: randomUUID(), workspace: context.workspace, at: now(), actor: context.actor, channel: context.channel, capability: OUTBOUND_SEND, outcome,
      requestId: context.requestId, ...(context.correlationId ? { correlationId: context.correlationId } : {}), taskId: task, operation: { service: `outbound.${route}` },
    }).catch(log);
  }

  tasks.defineQueue({
    name: OUTBOUND_QUEUE, concurrency: 4, timeoutMs: 120_000, maxWaiting: 1_000_000, maxWaitingPerOrganization: 100_000, organizationShare: 4,
    breaker: { failures: 20, cooldownMs: 30_000 },
  });
  tasks.define({
    kind: OUTBOUND_SEND, queue: OUTBOUND_QUEUE, maxAttempts: 8,
    description: "Hands one message the workspace sends of its own accord to the organization's mail server or its SMTP relay.",
    async run(input: SendInput, run) {
      const { context, task } = run;
      const workspace = context.workspace;
      const last = task.attempts >= task.maxAttempts;
      const resolved = await resolve(workspace);
      const fail = async (reason: string, final: boolean) => {
        await repository.recordMail(workspace, { failedAt: now(), failure: reason });
        await options.events?.publish(context, "outbound.message.failed", { message: task.id, route: resolved.route, reason, final: final || last });
        await record(context, task.id, final ? (resolved.problem ? "not_configured" : "precondition_failed") : "unavailable", resolved.route);
        if (final || last) await forget(input);
      };
      if (resolved.problem) {
        await fail(resolved.problem, true);
        throw new WorkspaceError("not_configured", `This organization sends no mail: ${resolved.problem}`);
      }
      const content = input.content ?? (input.sealed ? JSON.parse(await options.secrets?.read(input.sealed) ?? "null") as SendInput["content"] | null : undefined);
      if (!content) return { skipped: "The message is no longer kept." };
      const from = resolved.from!;
      try {
        if (resolved.route === "server") {
          await server!.submit(workspace, { ...content, to: input.to, workspace, ...(input.language ? { language: input.language } : {}), from: { address: from.address, name: from.name } });
        } else {
          const message = writeMessage({ from: { address: from.address, name: from.name }, to: input.to, ...content, ...(input.language ? { language: input.language } : {}) });
          await submit(resolved.relay!, { from: from.address, to: input.to }, message);
        }
      } catch (error) {
        const temporary = error instanceof SmtpRefusal ? error.temporary : !(error instanceof WorkspaceError);
        const reason = (error as Error).message;
        await fail(reason, !temporary);
        if (!temporary) throw new WorkspaceError("precondition_failed", reason);
        throw new RetryLater(reason, 60_000, { unavailable: true });
      }
      await repository.recordMail(workspace, { sentAt: now() });
      await options.events?.publish(context, "outbound.message.sent", { message: task.id, route: resolved.route, attempt: task.attempts });
      await record(context, task.id, "done", resolved.route);
      await forget(input);
      return { sent: 1, route: resolved.route };
    },
  });

  const port: Required<OutboundMail> = {
    async prepare(workspace) {
      await requireRoute(workspace);
      return async message => { await queuePrepared(message, systemContext(workspace)); };
    },
    async send(message, options) {
      if (!message.workspace) throw new WorkspaceError("not_configured", "Mail that belongs to no organization is not sent: the workspace's own mail leaves as an organization chose.");
      const { workspace, ...rest } = message;
      await queue(workspace, rest, systemContext(workspace), undefined, options?.idempotencyKey);
    },
    async ready(workspace) {
      return workspace ? !(await resolve(workspace)).problem : false;
    },
    register(source) {
      if (source.organizations) facts = source.organizations;
      if (source.server) server = source.server;
    },
  };

  return {
    port,
    resolve,
    async view(workspace) {
      const resolved = await resolve(workspace);
      const kept = await repository.mailState(workspace);
      const lastFailure = kept?.failedAt !== undefined ? { at: kept.failedAt, reason: kept.failure ?? "" } : undefined;
      const failing = lastFailure !== undefined && (kept?.sentAt === undefined || kept.sentAt < lastFailure.at);
      const domain = resolved.from?.address.split("@").pop();
      return {
        route: resolved.route, state: resolved.problem ? "not_configured" : failing ? "failing" : "ready", ...(resolved.problem ? { reason: resolved.problem } : {}),
        ...(resolved.from ? { from: resolved.from } : {}), domains: resolved.domains, verified: domain !== undefined && resolved.domains.includes(domain),
        server: resolved.server, smtp: resolved.smtp, ...(kept?.sentAt !== undefined ? { lastSent: kept.sentAt } : {}), ...(lastFailure ? { lastFailure } : {}),
        records: await records(workspace, resolved),
      };
    },
    async test(context, to, words) {
      const task = await queue(context.workspace, { to, subject: words.subject, text: words.text, language: words.language }, context, 1);
      return { task: task.id };
    },
  };
}
