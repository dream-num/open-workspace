import { WorkspaceError } from "@open-workspace/core/errors";
import type {
  MailAbilities, MailProvider, MailProviderState, MailSummary, OutgoingMessage, RecipientOutcome, SendOutcome,
} from "@open-workspace/mail-contracts";

/*
 * Stalwart over JMAP (MAIL-002; RFC 8620, RFC 8621; decision 0027). The workspace's server is the only one that talks
 * to the instance: the page never does, and the credential stays here (MAIL-003, MAIL-063).
 *
 * Mail is read and sent over JMAP as the person whose mailbox it is, with Stalwart's master login: the instance's
 * administrator signs in as `<address>%<administrator>` with the administrator's secret and acts as that account, so
 * the workspace keeps one credential per instance and none per person (modules/mail/DESIGN.md, "Open"). Accounts and
 * domains are managed through Stalwart 1.x's management objects, which it serves over JMAP too (`x:Domain`,
 * `x:Account`, capability `urn:stalwart:jmap`). Written against Stalwart 1.2.0's sources and tested against the
 * stand-in in tests/support/jmap-server.mjs, not against a running Stalwart.
 */

export interface StalwartConnection {
  /** Where the workspace's server reaches the instance, such as http://127.0.0.1:8025. */
  url: string;
  /** The administrator the workspace signs in as. */
  user: string;
  secret: string;
}

const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";
const SUBMISSION = "urn:ietf:params:jmap:submission";
const STALWART = "urn:stalwart:jmap";

/** What Stalwart can do, as the workspace uses it (MAIL-001). Delivery status and push come with E4 and K2. */
export const stalwartAbilities: MailAbilities = {
  sharedMailboxes: true, sendAs: true, deliveryStatus: true, serverSearch: true, push: true, original: true, manageAccounts: true,
};

type Invocation = [string, Record<string, unknown>, string];
interface Session { apiUrl: string; accountId: string }
type Fetch = typeof fetch;

/** How long one call to the instance may take before it is given up as not answering. */
const TIMEOUT_MS = 10_000;

const unavailable = (message: string) => new WorkspaceError("unavailable", message);

export function stalwartClient(connection: StalwartConnection, options: { fetch?: Fetch; timeoutMs?: number } = {}) {
  const fetcher = options.fetch ?? fetch;
  const base = connection.url.replace(/\/+$/, "");
  const authorization = (login: string) => `Basic ${Buffer.from(`${login}:${connection.secret}`).toString("base64")}`;
  /** The master login that acts as one account. */
  const as = (address: string) => `${address.trim().toLowerCase()}%${connection.user}`;

  async function http(path: string, login: string, init: RequestInit = {}) {
    let response: Response;
    try {
      response = await fetcher(`${base}${path}`, {
        ...init, headers: { ...init.headers as Record<string, string>, authorization: authorization(login), accept: "application/json" },
        signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
      });
    } catch (error) {
      throw unavailable(`The mail server at ${base} does not answer: ${(error as Error).message}.`);
    }
    if (response.status === 401) throw unavailable("The mail server refused the workspace's administrator credentials. Check the user and secret in Admin › Apps › Mail.");
    return response;
  }

  async function call(login: string, apiPath: string, using: string[], methodCalls: Invocation[]): Promise<Invocation[]> {
    const response = await http(apiPath, login, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ using: [CORE, ...using], methodCalls }) });
    if (!response.ok) throw unavailable(`The mail server answered ${response.status} to a JMAP request.`);
    const answer = await response.json() as { methodResponses?: Invocation[] };
    const responses = answer.methodResponses ?? [];
    const failed = responses.find(([name]) => name === "error");
    if (failed) throw unavailable(`The mail server refused ${methodCalls.find(([, , id]) => id === failed[2])?.[0] ?? "a request"}: ${String(failed[1].type)}${failed[1].description ? ` (${String(failed[1].description)})` : ""}.`);
    return responses;
  }
  const result = (responses: Invocation[], id: string, name?: string) => {
    const found = responses.find(([method, , callId]) => callId === id && (!name || method === name));
    if (!found) throw unavailable(`The mail server gave no answer to ${id}.`);
    return found[1];
  };

  /** The account's JMAP session. Its apiUrl names Stalwart's public address; the path is taken, the address is ours. */
  async function session(address: string): Promise<Session> {
    const response = await http("/.well-known/jmap", as(address));
    if (!response.ok) throw unavailable(`The mail server has no mailbox ${address} (${response.status}).`);
    const value = await response.json() as { apiUrl?: string; primaryAccounts?: Record<string, string> };
    const accountId = value.primaryAccounts?.[MAIL];
    if (!value.apiUrl || !accountId) throw unavailable(`The mail server gave ${address} no mail account.`);
    return { apiUrl: new URL(value.apiUrl, `${base}/`).pathname, accountId };
  }

  /** Management, as the instance's administrator. */
  const admin = (methodCalls: Invocation[]) => call(connection.user, "/jmap/", [STALWART], methodCalls);

  async function mailboxes(address: string) {
    const current = await session(address);
    const responses = await call(as(address), current.apiUrl, [MAIL], [["Mailbox/get", { accountId: current.accountId, ids: null, properties: ["id", "name", "role"] }, "m"]]);
    const list = (result(responses, "m").list ?? []) as { id: string; role?: string | null }[];
    const role = (name: string) => list.find((box) => box.role === name)?.id;
    return { session: current, inbox: role("inbox"), drafts: role("drafts"), sent: role("sent") };
  }

  return {
    /** The domains the instance holds. */
    async domains(): Promise<{ id: string; name: string }[]> {
      const list = result(await admin([["x:Domain/get", { ids: null, properties: ["name"] }, "d"]]), "d").list as { id: string; name: string }[];
      return list.map(({ id, name }) => ({ id, name: name.toLowerCase() }));
    },
    /** The instance's people: user accounts with their addresses. */
    async accounts(): Promise<{ id: string; address: string; name: string }[]> {
      const list = result(await admin([["x:Account/get", { ids: null, properties: ["name", "domainId", "emailAddress"] }, "a"]]), "a").list as { id: string; "@type"?: string; name: string; emailAddress?: string }[];
      return list.filter((entry) => (entry["@type"] ?? "User") === "User" && entry.emailAddress)
        .map((entry) => ({ id: entry.id, address: entry.emailAddress!.toLowerCase(), name: entry.name }));
    },
    async list(address: string, limit: number): Promise<MailSummary[]> {
      const { session: current, inbox } = await mailboxes(address);
      if (!inbox) return [];
      const responses = await call(as(address), current.apiUrl, [MAIL], [
        ["Email/query", { accountId: current.accountId, filter: { inMailbox: inbox }, sort: [{ property: "receivedAt", isAscending: false }], limit }, "q"],
        ["Email/get", { accountId: current.accountId, "#ids": { resultOf: "q", name: "Email/query", path: "/ids" }, properties: ["id", "messageId", "from", "to", "subject", "receivedAt", "preview", "keywords"] }, "g"],
      ]);
      const emails = result(responses, "g", "Email/get").list as { id: string; messageId?: string[]; from?: { email: string }[]; to?: { email: string }[]; subject?: string; receivedAt: string; preview?: string; keywords?: Record<string, boolean> }[];
      return emails.map((email) => ({
        id: email.id, messageId: email.messageId?.[0], from: email.from?.[0]?.email ?? "", to: (email.to ?? []).map((entry) => entry.email),
        subject: email.subject ?? "", receivedAt: Date.parse(email.receivedAt), preview: email.preview ?? "", unread: !email.keywords?.$seen,
      }));
    },
    /**
     * Sends as the mailbox: the message is made in its Drafts and submitted in one request, and moved to Sent once
     * submitted (RFC 8621, sections 4.6 and 7.5). Each recipient's answer from the instance's RCPT stage is kept.
     */
    async send(address: string, message: OutgoingMessage): Promise<SendOutcome> {
      const { session: current, drafts, sent } = await mailboxes(address);
      if (!drafts) throw unavailable(`The mailbox ${address} has no Drafts folder to send from.`);
      const identities = result(await call(as(address), current.apiUrl, [MAIL, SUBMISSION], [["Identity/get", { accountId: current.accountId, ids: null }, "i"]]), "i").list as { id: string; email: string }[];
      const identity = identities.find((entry) => entry.email.toLowerCase() === message.from.toLowerCase());
      if (!identity) throw new WorkspaceError("forbidden", `The mail server does not let ${address} send as ${message.from}.`);
      const recipients = [...message.to, ...message.cc ?? []].map((entry) => entry.trim().toLowerCase());
      const responses = await call(as(address), current.apiUrl, [MAIL, SUBMISSION], [
        ["Email/set", { accountId: current.accountId, create: { draft: {
          mailboxIds: { [drafts]: true }, keywords: { $draft: true, $seen: true },
          from: [{ email: message.from }], to: message.to.map((email) => ({ email })), ...(message.cc?.length ? { cc: message.cc.map((email) => ({ email })) } : {}),
          subject: message.subject, messageId: [message.messageId.replace(/^<|>$/g, "")],
          bodyValues: { body: { value: message.text } }, textBody: [{ partId: "body", type: "text/plain" }],
        } } }, "e"],
        ["EmailSubmission/set", {
          accountId: current.accountId, create: { submission: { identityId: identity.id, emailId: "#draft" } },
          onSuccessUpdateEmail: { "#submission": { [`mailboxIds/${drafts}`]: null, ...(sent ? { [`mailboxIds/${sent}`]: true } : {}), "keywords/$draft": null } },
        }, "s"],
      ]);
      const draft = result(responses, "e", "Email/set") as { notCreated?: Record<string, { type: string; description?: string }> };
      if (draft.notCreated?.draft) throw unavailable(`The mail server would not keep the message: ${draft.notCreated.draft.description ?? draft.notCreated.draft.type}.`);
      const submitted = result(responses, "s", "EmailSubmission/set") as {
        created?: Record<string, { id: string; deliveryStatus?: Record<string, { smtpReply: string }> }>;
        notCreated?: Record<string, { type: string; description?: string }>;
      };
      const created = submitted.created?.submission;
      const outcomes: RecipientOutcome[] = recipients.map((recipient) => {
        if (!created) return { address: recipient, state: "refused", reply: submitted.notCreated?.submission?.description ?? submitted.notCreated?.submission?.type };
        const reply = created.deliveryStatus?.[recipient]?.smtpReply;
        // No answer for a recipient means the instance took the submission without saying more: it was accepted.
        return { address: recipient, state: !reply || reply.startsWith("2") ? "accepted" : "refused", ...(reply ? { reply } : {}) };
      });
      const accepted = outcomes.filter((outcome) => outcome.state === "accepted").length;
      return {
        send: message.send, messageId: message.messageId, ...(created ? { submission: created.id } : {}),
        state: accepted === outcomes.length ? "submitted" : accepted ? "partial" : "refused", recipients: outcomes,
      };
    },
  };
}
export type StalwartClient = ReturnType<typeof stalwartClient>;

/** Stalwart as a provider of the contract, reaching each organization's own instance (decision 0027, item 3). */
export function stalwartProvider(connectionOf: (workspace: string) => Promise<StalwartConnection | { reason: string } | undefined>, options: { fetch?: Fetch } = {}): MailProvider & { client(workspace: string): Promise<StalwartClient> } {
  async function client(workspace: string) {
    const connection = await connectionOf(workspace);
    if (!connection) throw new WorkspaceError("not_configured", "The organization has no mail server. An administrator sets one in Admin › Apps › Mail.");
    if ("reason" in connection) throw new WorkspaceError("not_configured", connection.reason);
    return stalwartClient(connection, options);
  }
  return {
    kind: "stalwart",
    abilities: stalwartAbilities,
    client,
    async state(workspace): Promise<MailProviderState> {
      const connection = await connectionOf(workspace);
      if (!connection) return { configured: false, ready: false, reason: "The organization has no mail server. An administrator sets one in Admin › Apps › Mail." };
      if ("reason" in connection) return { configured: false, ready: false, reason: connection.reason };
      try {
        await stalwartClient(connection, options).domains();
        return { configured: true, ready: true, server: "Stalwart" };
      } catch (error) {
        return { configured: true, ready: false, reason: (error as Error).message, server: "Stalwart" };
      }
    },
    async list(workspace, mailbox, query) { return (await client(workspace)).list(mailbox, query.limit); },
    async send(workspace, mailbox, message) { return (await client(workspace)).send(mailbox, message); },
  };
}
