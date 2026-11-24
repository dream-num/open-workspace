import { mailAbilities, mailConditions, mailConnectKinds, mailFolders, mailModes, mailProviderKinds, mailSecurities } from "@open-workspace/mail-contracts";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { MailAccounts } from "./accounts.ts";
import type { Mail } from "./service.ts";

/*
 * Mail's capabilities in E1. What a person does in Mail a program does too: each is served over HTTP, to MCP clients,
 * on the command line and to flows, by the implementation the page calls (AGF-001). Administration is served over HTTP
 * and the command line, and over MCP where an organization opens it (decision 0024). Connecting an instance is changing
 * Mail's settings, which Admin's own capabilities do with their history and audit (admin.setting.change).
 */

type Input = Record<string, unknown>;
const base = { version: 1, module: "mail", channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false } as const;
const empty = { type: "object" as const, additionalProperties: false, properties: {} };

const abilities: JsonSchema = {
  type: "array", description: "What the provider can do, each with why not where it cannot (MAIL-001).",
  items: { type: "object", required: ["ability", "available"], properties: { ability: { type: "string", enum: [...mailAbilities] }, available: { type: "boolean" }, reason: { type: "string" } } },
};
const statusProperties: Record<string, JsonSchema> = {
  selfHosted: { type: "boolean", description: "Whether this deployment offers self-hosted mail at all." },
  mode: { type: "string", enum: [...mailModes], description: "off; test, the local test on the workspace's machine; or connected, an instance of the organization's own." },
  configured: { type: "boolean" }, ready: { type: "boolean", description: "Whether the instance answers now." },
  reason: { type: "string", description: "What is missing and who can put it right, when it is not ready." },
  provider: { type: "string", enum: [...mailProviderKinds] }, abilities,
  connect: {
    type: "array", description: "Where the caller may connect a mailbox of their own (Gmail, Microsoft 365, IMAP with SMTP), each with why not where they cannot.",
    items: { type: "object", required: ["provider", "available"], properties: { provider: { type: "string", enum: [...mailConnectKinds] }, available: { type: "boolean" }, reason: { type: "string" } } },
  },
};
const mailbox: JsonSchema = {
  type: "object", required: ["address", "name", "provider", "kind", "rights"],
  properties: {
    address: { type: "string" }, name: { type: "string" }, provider: { type: "string", enum: [...mailProviderKinds] },
    kind: { type: "string", enum: ["personal", "shared", "delegated"] },
    rights: { type: "object", properties: { read: { type: "boolean" }, sendAs: { type: "boolean" }, manage: { type: "boolean" } } },
    conditions: {
      type: "array", description: "What mail is found by here, each with why not where the provider cannot answer it on its server (MAIL-027).",
      items: { type: "object", required: ["condition", "available"], properties: { condition: { type: "string", enum: [...mailConditions] }, available: { type: "boolean" }, reason: { type: "string" } } },
    },
    state: { type: "string", enum: ["active", "reconnect"], description: "For a mailbox the person connected: reconnect when its provider stopped taking the sign-in or the password." },
    abilities,
  },
};

const serverSchema = (what: string): JsonSchema => ({
  type: "object", additionalProperties: false, required: ["host", "port", "security"], description: what,
  properties: {
    host: { type: "string", minLength: 1, maxLength: 253, description: "The server's host name, one the organization allows." },
    port: { type: "integer", minimum: 1, maximum: 65535, description: "Its port: 993 for IMAP over TLS, 465 for SMTP over TLS, 587 for SMTP with STARTTLS." },
    security: { type: "string", enum: [...mailSecurities], description: "tls, starttls, or none for a server on the workspace's own machine only." },
  },
});
const accountSchema: JsonSchema = {
  type: "object", required: ["address", "name", "provider", "kind", "state", "createdAt"], description: "A mailbox the person connected. Never its credential.",
  properties: {
    address: { type: "string" }, name: { type: "string" }, provider: { type: "string", enum: [...mailConnectKinds] },
    kind: { type: "string", enum: ["personal", "shared", "delegated"], description: "Their own, or one the provider shares with them." },
    state: { type: "string", enum: ["active", "reconnect"] }, reason: { type: "string", description: "Why it waits to be reconnected." },
    via: { type: "string", description: "The person's own mailbox through which a shared one is reached." },
    imap: { type: "object", description: "The IMAP server, without the password.", properties: { host: { type: "string" }, port: { type: "integer" }, security: { type: "string" } } },
    smtp: { type: "object", description: "The SMTP server, without the password.", properties: { host: { type: "string" }, port: { type: "integer" }, security: { type: "string" } } },
    createdAt: { type: "integer", description: "When it was first connected, in milliseconds since 1970." },
  },
};
const accountAnswer: JsonSchema = { type: "object", required: ["account"], properties: { account: accountSchema } };
const browserOnly = "Signing in at Google or Microsoft ends in the person's browser, which the provider sends back to the workspace's own address with a code; nothing else holds that code.";

const address: JsonSchema = { type: "string", minLength: 3, maxLength: 320, description: "A mail address." };
const mailboxField: JsonSchema = { type: "string", minLength: 3, maxLength: 320, description: "The mailbox's address, as mail.mailbox.list names it: one of the caller's own or a shared one they are a member of." };
const messageField: JsonSchema = { type: "string", minLength: 1, maxLength: 256, description: "The message's id in the mailbox, as mail.message.search answers it." };
const addresses = (what: string): JsonSchema => ({ type: "array", maxItems: 100, items: address, description: what });
const attachmentSchema: JsonSchema = {
  type: "object", required: ["blobId", "name", "type", "size"],
  properties: { blobId: { type: "string", description: "The file's id at the provider, for mail.attachment.get." }, name: { type: "string" }, type: { type: "string", description: "Its media type." }, size: { type: "integer", description: "Its size in bytes." } },
};
const summarySchema: JsonSchema = {
  type: "object", required: ["id", "from", "to", "subject", "receivedAt", "preview", "unread"],
  properties: {
    id: messageField, messageId: { type: "string", description: "Its Message-ID." }, threadId: { type: "string", description: "The conversation it is in." },
    from: { type: "string" }, to: { type: "array", items: { type: "string" } }, subject: { type: "string" },
    receivedAt: { type: "integer", description: "When it arrived, in milliseconds since 1970." }, preview: { type: "string", description: "The start of its text." },
    unread: { type: "boolean" }, hasAttachment: { type: "boolean" },
  },
};
const messageSchema: JsonSchema = {
  type: "object", required: ["id", "threadId", "from", "to", "cc", "subject", "receivedAt", "text", "attachments", "unread", "folders"],
  properties: {
    ...(summarySchema.properties as Record<string, JsonSchema>),
    cc: { type: "array", items: { type: "string" } }, bcc: { type: "array", items: { type: "string" }, description: "Only on a message the mailbox sent." },
    replyTo: { type: "array", items: { type: "string" } }, text: { type: "string", description: "The message's text; one with HTML only has its text taken out, without markup." },
    attachments: { type: "array", items: attachmentSchema }, inReplyTo: { type: "array", items: { type: "string" } }, references: { type: "array", items: { type: "string" } },
    draft: { type: "boolean" }, folders: { type: "array", items: { type: "string", enum: [...mailFolders] } },
  },
};
const outcomeSchema: JsonSchema = {
  type: "object", required: ["send", "messageId", "state", "recipients"],
  properties: {
    send: { type: "string", description: "The send's id: give it again to try the same message again without sending it twice." },
    messageId: { type: "string" }, submission: { type: "string", description: "The mail server's id of the submission." },
    state: { type: "string", enum: ["submitted", "partial", "refused"], description: "Whether the mail server took it for every recipient, some or none." },
    recipients: { type: "array", items: { type: "object", required: ["address", "state"], properties: { address: { type: "string" }, state: { type: "string", enum: ["accepted", "refused"] }, reply: { type: "string", description: "The mail server's answer for this recipient." } } } },
    found: { type: "boolean", description: "True when a send tried again found the message the first attempt had sent, and did not send it again." },
  },
};
const writing: Record<string, JsonSchema> = {
  send: { type: "string", pattern: "^[A-Za-z0-9._:-]{1,128}$", description: "The send's id, chosen by the caller. Tried again with the same id after a timeout, the message is looked for first and never sent twice (MAIL-021). Left out, the workspace makes one." },
  cc: addresses("Copies."), bcc: addresses("Hidden copies."),
  text: { type: "string", maxLength: 1_000_000, description: "The message's text." },
  attachments: {
    type: "array", maxItems: 50, description: "Files to attach, at most 25 MB together.",
    items: { type: "object", additionalProperties: false, required: ["name", "content"], properties: { name: { type: "string", minLength: 1, maxLength: 255 }, type: { type: "string", description: "Its media type." }, content: { type: "string", description: "The file's bytes in base64." } } },
  },
};
const sharedSchema: JsonSchema = {
  type: "object", required: ["address", "name", "provider", "members", "createdAt"],
  properties: {
    address: { type: "string" }, name: { type: "string" }, provider: { type: "string", enum: [...mailProviderKinds] }, createdAt: { type: "integer" },
    members: { type: "array", items: { type: "object", required: ["user", "name", "read", "sendAs", "manage"], properties: {
      user: { type: "string", description: "The member's id." }, name: { type: "string" }, read: { type: "boolean", description: "May read its mail." },
      sendAs: { type: "boolean", description: "May send as its address." }, manage: { type: "boolean", description: "May manage its members." },
    } } },
  },
};


export function mailCapabilities(mail: Mail, accounts?: MailAccounts): Capability[] {
  const administrative = (definition: Omit<CapabilityDefinition, Exclude<keyof typeof base, "openWorld"> | "requires" | "channels" | "leftOut" | "administrative"> & { requires?: CapabilityDefinition["requires"] }, run: (input: Input, context: ExecutionContext) => unknown): Capability<Input> => ({
    definition: { ...base, channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true, requires: { scopes: ["read"] }, ...definition },
    run: (input, context) => {
      // MAIL-004 and MAT-01: who is not an administrator of the organization reaches none of Mail's administration.
      if (!administers(context.role) && !context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only the organization's administrators manage Mail.");
      return run(input, context);
    },
  });

  const connected: Capability[] = !accounts ? [] : [
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.account.list",
        description: "Lists the mailboxes the caller connected themselves at Gmail, Microsoft 365 or by IMAP and SMTP, and the ones Microsoft 365 shares with them that they opened: each with its address, provider, whether it works or waits to be reconnected and why, and its servers. Never a password or a token.",
        input: empty, output: { type: "object", required: ["accounts"], properties: { accounts: { type: "array", items: accountSchema } } },
      },
      run: async (_input: Input, context: ExecutionContext) => ({ accounts: await accounts.list(context) }),
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: false, openWorld: true, requires: { scopes: ["write"] }, id: "mail.account.connect",
        channels: ["http", "mcp", "cli"], leftOut: { automation: "A flow has nobody to sign in at Google or Microsoft: a person connects their mailbox in the browser." },
        description: "Starts connecting the caller's Gmail or Microsoft 365 mailbox through the organization's own application there (MAIL-007), or reconnecting one that waits to be: answers the address the person opens in their browser, valid for ten minutes. After they sign in, the provider sends them back to the workspace, which keeps the grant sealed and binds the mailbox the provider names; mail.account.list then shows it. Refused where the organization does not allow the provider or has not set its application.",
        input: { type: "object", additionalProperties: false, required: ["provider"], properties: {
          provider: { type: "string", enum: ["gmail", "microsoft"], description: "gmail or microsoft." },
          loginHint: { type: "string", maxLength: 320, description: "The address to sign in as, offered by the provider first." },
        } },
        output: { type: "object", required: ["provider", "authorizationUrl", "expiresAt"], properties: {
          provider: { type: "string" }, authorizationUrl: { type: "string", description: "Where the person signs in, in their browser." }, expiresAt: { type: "integer", description: "Until when the sign-in may be finished." },
        } },
      },
      run: (input: Input, context: ExecutionContext) => accounts.connect(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: false, openWorld: true, requires: { scopes: ["write"] }, id: "mail.account.finish",
        channels: ["http"], leftOut: { mcp: browserOnly, cli: browserOnly, automation: browserOnly },
        description: "Finishes connecting a Gmail or Microsoft 365 mailbox when the provider sends its person back with a code and the state mail.account.connect gave: the code is exchanged for a grant, which is sealed, and the mailbox the provider names is bound to the caller, or reconnected. Called by the workspace's own callback address; answers the mailbox, and publishes mail.account.changed.",
        input: { type: "object", additionalProperties: false, required: ["state"], properties: {
          state: { type: "string", minLength: 16, maxLength: 200, description: "The state the provider sent back." }, code: { type: "string", minLength: 1, maxLength: 4000, description: "The code it sent back." },
          error: { type: "string", maxLength: 200, description: "The error it sent back instead of a code." },
        } },
        output: accountAnswer,
      },
      run: (input: Input, context: ExecutionContext) => accounts.finish(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: true, openWorld: true, requires: { scopes: ["write"] }, id: "mail.account.imap.add",
        description: "Connects a mailbox on an IMAP and SMTP server the organization allows, with a password made for applications (MAIL-007, MAT-08), or gives the password again to one that waits to be reconnected. Both servers are signed in to first: a wrong password is refused with invalid_input and nothing is kept, a server the organization does not allow with forbidden. The password is sealed on the server and never answered, logged or audited. Answers the mailbox, and publishes mail.account.changed.",
        input: { type: "object", additionalProperties: false, required: ["address", "password", "imap", "smtp"], properties: {
          address: { ...address, description: "The mailbox's address." }, name: { type: "string", maxLength: 200, description: "Its name in the menu of mailboxes." },
          user: { type: "string", maxLength: 320, description: "The user name both servers take; the address when left out." },
          password: { type: "string", minLength: 1, maxLength: 1000, description: "The password made for applications. Kept sealed; never answered." },
          imap: serverSchema("The IMAP server."), smtp: serverSchema("The SMTP server."),
        } },
        output: accountAnswer,
      },
      run: (input: Input, context: ExecutionContext) => accounts.addImap(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: true, openWorld: true, requires: { scopes: ["write"] }, id: "mail.account.shared.add",
        description: "Opens a mailbox Microsoft 365 shares with the caller, through their own connected Microsoft 365 mailbox (MAIL-025): Microsoft is asked with their sign-in whether they may read it, and it is refused with forbidden where they may not. It then appears in the menu of mailboxes; whether they may send as it Microsoft decides at each send. Gmail's delegated mailboxes cannot be opened this way and are refused with unsupported. Answers the mailbox, and publishes mail.account.changed.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "address"], properties: {
          mailbox: { ...mailboxField, description: "The caller's own connected Microsoft 365 mailbox, through which the shared one is reached." },
          address: { ...address, description: "The shared mailbox's address." }, name: { type: "string", maxLength: 200, description: "Its name in the menu of mailboxes." },
        } },
        output: accountAnswer,
      },
      run: (input: Input, context: ExecutionContext) => accounts.addShared(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] }, id: "mail.account.remove",
        description: "Removes a mailbox the caller connected, with the shared ones opened through it, and forgets its sealed credential. Its mail stays at its provider. Answers the address, and publishes mail.account.changed.",
        input: { type: "object", additionalProperties: false, required: ["address"], properties: { address: { ...address, description: "The connected mailbox's address." } } },
        output: { type: "object", required: ["address", "removed"], properties: { address: { type: "string" }, removed: { type: "boolean" } } },
      },
      run: (input: Input, context: ExecutionContext) => accounts.remove(context, input as never),
    },
    administrative({
      id: "mail.admin.account.end", kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] },
      description: "For the organization's administrators: ends every mailbox a person connected at Gmail, Microsoft 365 or by IMAP (MAIL-007), forgetting their sealed credentials. Their mail stays at its providers; they may connect again where the organization allows. Answers the addresses ended, and publishes mail.account.changed for each.",
      input: { type: "object", additionalProperties: false, required: ["user"], properties: { user: { type: "string", minLength: 1, maxLength: 128, description: "The person's id in the organization." } } },
      output: { type: "object", required: ["user", "ended"], properties: { user: { type: "string" }, ended: { type: "array", items: { type: "string" } } } },
    }, (input, context) => accounts.endAll(context, input as never)),
  ];

  return [
    ...connected,
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.status.get",
        description: "Says whether Mail works in the caller's organization: whether the deployment offers self-hosted mail, its mode (off, the local test, or a connected instance), whether the instance answers now, what the provider can do, and what to do when it does not.",
        input: empty, output: { type: "object", required: ["selfHosted", "mode", "configured", "ready", "abilities"], properties: statusProperties },
      },
      run: (_input: Input, context: ExecutionContext) => mail.status(context),
    },
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.mailbox.list",
        description: "Lists the mailboxes the caller may use, with each one's full address, its provider and the caller's rights there, in the order the menu of mailboxes shows them. Their own come first: with the local test, its administrators have Alice and Bob, Alice first; then those an administrator gave them; then the shared mailboxes they may read. Each says what mail is found by there.",
        input: empty, output: { type: "object", required: ["mailboxes"], properties: { mailboxes: { type: "array", items: mailbox } } },
      },
      run: async (_input: Input, context: ExecutionContext) => ({ mailboxes: await mail.mailboxes(context) }),
    },
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.message.search",
        description: "Finds mail in one of the caller's mailboxes, newest first: in a folder (inbox, sent, drafts) or the whole mailbox (all), by sender, recipient, subject, words in the body or anywhere, a range of dates and whether it has files, any of them together (MAIL-027). Without conditions it lists the folder. Runs on the mail server and answers only from the mailbox named, which the caller must be allowed to read. Answers each message's sender, recipients, subject, time, start of text and whether it is unread, never its whole text: read that with mail.thread.get.",
        input: {
          type: "object", additionalProperties: false, required: ["mailbox"],
          properties: {
            mailbox: mailboxField, folder: { type: "string", enum: [...mailFolders], description: "Where to look: inbox (the default), sent, drafts, or all for the whole mailbox." },
            from: { type: "string", maxLength: 320, description: "Part of the sender's address or name." }, to: { type: "string", maxLength: 320, description: "Part of a recipient's address or name." },
            subject: { type: "string", maxLength: 1000, description: "Words in the subject." }, body: { type: "string", maxLength: 1000, description: "Words in the text." },
            text: { type: "string", maxLength: 1000, description: "Words anywhere: sender, recipients, subject or text." },
            after: { type: "integer", description: "Arrived at or after this time, in milliseconds since 1970." }, before: { type: "integer", description: "Arrived before this time, in milliseconds since 1970." },
            hasAttachment: { type: "boolean", description: "True for mail with files, false for mail without." },
            limit: { type: "integer", minimum: 1, maximum: 100, description: "How many to answer, 50 when left out." }, position: { type: "integer", minimum: 0, description: "How many to skip, for the next page." },
          },
        },
        output: { type: "object", required: ["mailbox", "messages", "total", "position"], properties: { mailbox: { type: "string" }, messages: { type: "array", items: summarySchema }, total: { type: "integer", description: "How many there are in all." }, position: { type: "integer" } } },
      },
      run: (input: Input, context: ExecutionContext) => mail.search(context, input as never),
    },
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.thread.get",
        description: "Reads the conversation a message is in, in one of the caller's mailboxes they may read: every message of it, oldest first, with its sender, recipients, subject, time, text and the files attached (named, without their bytes: mail.attachment.get gives those). Marks nothing read: mail.message.mark does.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "message"], properties: { mailbox: mailboxField, message: messageField } },
        output: { type: "object", required: ["mailbox", "id", "subject", "messages"], properties: { mailbox: { type: "string" }, id: { type: "string" }, subject: { type: "string" }, messages: { type: "array", items: messageSchema } } },
      },
      run: (input: Input, context: ExecutionContext) => mail.thread(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, id: "mail.message.mark",
        description: "Marks messages of one of the caller's mailboxes read or unread, as opening a conversation in Web Mail does. Answers the mailbox, the messages and the mark, and publishes mail.message.marked.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "messages", "seen"], properties: { mailbox: mailboxField, messages: { type: "array", minItems: 1, maxItems: 500, items: messageField }, seen: { type: "boolean", description: "True for read, false for unread." } } },
        output: { type: "object", required: ["mailbox", "messages", "seen"], properties: { mailbox: { type: "string" }, messages: { type: "array", items: { type: "string" } }, seen: { type: "boolean" } } },
      },
      run: (input: Input, context: ExecutionContext) => mail.mark(context, input as never),
    },
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.attachment.get",
        description: "Reads a file attached to a message of one of the caller's mailboxes, checked against the message each time (MAIL-061): its name, media type, size and bytes in base64.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "message", "attachment"], properties: { mailbox: mailboxField, message: messageField, attachment: { type: "string", minLength: 1, maxLength: 256, description: "The file's blobId, as mail.thread.get names it." } } },
        output: { type: "object", required: ["blobId", "name", "type", "size", "content"], properties: { ...(attachmentSchema.properties as Record<string, JsonSchema>), content: { type: "string", description: "The file's bytes in base64." } } },
      },
      run: (input: Input, context: ExecutionContext) => mail.attachment(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "external", idempotent: true, openWorld: true, requires: { scopes: ["write"] }, id: "mail.message.send",
        description: "Sends a new message from one of the caller's mailboxes they may send as: their own or a shared one, whose address it then carries. Give recipients, a subject, the text and files in base64. Sent once (MAIL-021): give send, an id of the caller's, and the same id again after a timeout looks for the message before sending, so it never goes twice. Answers each recipient as the mail server took them, and publishes mail.message.sent.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "to"], properties: { mailbox: mailboxField, to: addresses("The recipients."), subject: { type: "string", maxLength: 998, description: "The subject." }, ...writing } },
        output: outcomeSchema,
      },
      run: (input: Input, context: ExecutionContext) => mail.send(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "external", idempotent: true, openWorld: true, requires: { scopes: ["write"] }, id: "mail.message.reply",
        description: "Replies to a message of one of the caller's mailboxes, from that mailbox: to its sender, or with all to everyone on it but the mailbox itself, with Re: before the subject, the message quoted under the text and the conversation kept. Recipients may be given to replace those. Sent once, as mail.message.send is, and publishes mail.message.sent.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "message"], properties: { mailbox: mailboxField, message: messageField, all: { type: "boolean", description: "Reply to everyone on the message, not only its sender." }, to: addresses("Recipients in place of those worked out."), subject: { type: "string", maxLength: 998, description: "A subject in place of Re: and the message's." }, ...writing } },
        output: outcomeSchema,
      },
      run: (input: Input, context: ExecutionContext) => mail.reply(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "external", idempotent: true, openWorld: true, requires: { scopes: ["write"] }, id: "mail.message.forward",
        description: "Forwards a message of one of the caller's mailboxes, with its files, to other recipients, from that mailbox: Fwd: before the subject and the message under the caller's text. Sent once, as mail.message.send is, and publishes mail.message.sent.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "message", "to"], properties: { mailbox: mailboxField, message: messageField, to: addresses("The recipients."), subject: { type: "string", maxLength: 998, description: "A subject in place of Fwd: and the message's." }, ...writing } },
        output: outcomeSchema,
      },
      run: (input: Input, context: ExecutionContext) => mail.forward(context, input as never),
    },
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.shared.list",
        description: "Lists the shared mailboxes the caller manages, each with its members and what each may do: read its mail, send as its address, manage its members. The organization's administrators see every one.",
        input: empty, output: { type: "object", required: ["shared"], properties: { shared: { type: "array", items: sharedSchema } } },
      },
      run: async (_input: Input, context: ExecutionContext) => ({ shared: await mail.sharedList(context) }),
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, id: "mail.shared.member.set",
        description: "Sets what one person may do in a shared mailbox the caller manages: read its mail, send as its address, manage its members, each apart (MAIL-024). All three false takes them away: they no longer see it or send as it. A member reaches the mailbox through a mailbox of their own on the mail server, which the server is told of. Answers the shared mailbox with its members, and publishes mail.shared.member.changed.",
        input: {
          type: "object", additionalProperties: false, required: ["mailbox", "user", "read", "sendAs", "manage"],
          properties: { mailbox: mailboxField, user: { type: "string", minLength: 1, maxLength: 128, description: "The person's id in the organization." }, read: { type: "boolean" }, sendAs: { type: "boolean" }, manage: { type: "boolean" } },
        },
        output: sharedSchema,
      },
      run: (input: Input, context: ExecutionContext) => mail.sharedMemberSet(context, input as never),
    },
    administrative({
      id: "mail.admin.overview.get", kind: "query", effect: "none", idempotent: true, audited: true,
      description: "For the organization's administrators: how its mail stands, as Admin › Apps › Mail shows it: the mode, whether the instance answers, its address (never its credentials), its domains and how many accounts it holds, the local test's mailboxes, and the command that sets the local test up.",
      input: empty,
      output: {
        type: "object", required: ["selfHosted", "mode", "configured", "ready", "abilities", "domains", "accounts", "testMailboxes", "testCommand"],
        properties: {
          ...statusProperties, address: { type: "string", description: "Where the workspace's server reaches the instance." },
          domains: { type: "array", items: { type: "string" } }, accounts: { type: "integer", description: "How many people's accounts the instance holds." },
          testMailboxes: { type: "array", items: { type: "object", required: ["address", "name"], properties: { address: { type: "string" }, name: { type: "string" } } } },
          testCommand: { type: "string", description: "The command, run on the workspace's machine, that sets the local test up or repairs it." },
          connected: { type: "object", description: "The mailboxes people connect themselves: the redirect URI to register with the organization's applications at Google and Microsoft, whether each provider is allowed and its application set, the IMAP servers allowed, and who connected which mailbox and whether it works. Never a credential.", properties: {
            redirectUri: { type: "string" }, providers: { type: "array", items: { type: "object", properties: { provider: { type: "string" }, available: { type: "boolean" }, reason: { type: "string" }, application: { type: "boolean" } } } },
            imapServers: { type: "array", items: { type: "string" } },
            accounts: { type: "array", items: { type: "object", properties: { user: { type: "string" }, name: { type: "string" }, address: { type: "string" }, provider: { type: "string" }, state: { type: "string" } } } },
          } },
          bindings: { type: "array", description: "Who has which mailbox on the instance.", items: { type: "object", required: ["user", "name", "address"], properties: { user: { type: "string" }, name: { type: "string" }, address: { type: "string" } } } },
        },
      },
    }, (_input, context) => mail.overview(context)),
    administrative({
      id: "mail.admin.connection.test", kind: "command", effect: "external", idempotent: false, openWorld: true,
      description: "For the organization's administrators: tests the organization's mail instance now. It signs in and reads the domains; in test mode it also sends a message from Alice to Bob, waits for it in Bob's inbox, and checks that mail outside the demonstration domain is refused. Answers each check with how it went, and publishes mail.connection.tested.",
      input: empty,
      output: {
        type: "object", required: ["ok", "mode", "checks"],
        properties: {
          ok: { type: "boolean" }, mode: { type: "string", enum: [...mailModes] },
          checks: { type: "array", items: { type: "object", required: ["step", "ok"], properties: {
            step: { type: "string", enum: ["session", "domains", "send", "receive", "outside"] }, ok: { type: "boolean" }, detail: { type: "string" },
          } } },
        },
      },
    }, (_input, context) => mail.testConnection(context)),
    administrative({
      id: "mail.shared.create", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
      description: "For the organization's administrators: makes a shared mailbox such as support@ in one of the mail server's domains, with a name for the menu of mailboxes (MAIL-024). Nobody is a member yet: mail.shared.member.set adds them. Answers the shared mailbox, and publishes mail.shared.created.",
      input: { type: "object", additionalProperties: false, required: ["address"], properties: { address, name: { type: "string", maxLength: 200, description: "Its name in the menu of mailboxes; the address's first part when left out." } } },
      output: sharedSchema,
    }, (input, context) => mail.sharedCreate(context, input as never)),
    administrative({
      id: "mail.shared.remove", kind: "command", effect: "destructive", idempotent: false, requires: { scopes: ["write"] },
      description: "For the organization's administrators: removes a shared mailbox from the workspace. Its members lose it at once, in Web Mail and at the mail server; its mail stays on the mail server for its administrators. Publishes mail.shared.removed.",
      input: { type: "object", additionalProperties: false, required: ["mailbox"], properties: { mailbox: { ...address, description: "The shared mailbox's address." } } },
      output: { type: "object", required: ["address", "removed"], properties: { address: { type: "string" }, removed: { type: "boolean" } } },
    }, (input, context) => mail.sharedRemove(context, input as never)),
    administrative({
      id: "mail.admin.binding.set", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      description: "For the organization's administrators: gives a person of the organization a mailbox the mail server holds, which they then open in Web Mail as their own, or with bound false takes it away (MAIL-010). Answers the person, the address and whether they have it, and publishes mail.binding.changed.",
      input: { type: "object", additionalProperties: false, required: ["user", "address", "bound"], properties: { user: { type: "string", minLength: 1, maxLength: 128, description: "The person's id in the organization." }, address, bound: { type: "boolean" } } },
      output: { type: "object", required: ["user", "address", "bound"], properties: { user: { type: "string" }, address: { type: "string" }, bound: { type: "boolean" } } },
    }, (input, context) => mail.bind(context, input as never)),
  ];
}
