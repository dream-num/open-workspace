import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConfigValue } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { defaultDisclosurePolicy, effectiveDisclosurePolicy, hasExplicitAiDisclosureText } from "@open-workspace/core/ai-disclosure";
import type { AiDisclosurePort } from "@open-workspace/server-core/ai-disclosure";
import { memoryMail } from "./memory.ts";
import type { MailProvider, OutgoingMessage } from "@open-workspace/mail-contracts";
import { createMail } from "./service.ts";
import { mailSettingsOf } from "./settings.ts";

/*
 * BP65 Round 1 regression tests for Mail AI disclosure:
 * - Ordinary human emails (outbound & inbound) are NOT prefixed or marked aiGenerated.
 * - AI-authored outbound emails carry explicit disclosure prefix & aiGenerated=true.
 * - Inbound HTML/text messages with explicit AI disclosure are detected cleanly without marking human mail as AI.
 */

test("Mail disclosure distinguishes human vs AI outbound and inbound messages cleanly", async () => {
  const sent: OutgoingMessage[] = [];
  const inboxMessages = new Map<string, {
    id: string;
    threadId: string;
    from: string;
    to: string[];
    cc: string[];
    bcc: string[];
    replyTo: string[];
    subject: string;
    date: string;
    text: string;
    html?: string;
    attachments: [];
    inReplyTo: string[];
    references: string[];
    read: boolean;
    flagged: boolean;
    draft: boolean;
    folders: ["inbox"];
  }>([
    [
      "msg-human",
      {
        id: "msg-human",
        threadId: "t-human",
        from: "bob@example.com",
        to: ["ada@example.com"],
        cc: [],
        bcc: [],
        replyTo: [],
        subject: "Human discussion",
        date: "2026-12-07T06:00:00.000Z",
        text: "Let's review the AI roadmap tomorrow.",
        html: "<p>Let's review the AI roadmap tomorrow.</p>",
        attachments: [],
        inReplyTo: [],
        references: [],
        read: false,
        flagged: false,
        draft: false,
        folders: ["inbox"],
      },
    ],
    [
      "msg-ai",
      {
        id: "msg-ai",
        threadId: "t-ai",
        from: "assistant@example.com",
        to: ["ada@example.com"],
        cc: [],
        bcc: [],
        replyTo: [],
        subject: "Automated recap",
        date: "2026-12-07T06:05:00.000Z",
        text: "Summary attached.",
        html: '<p data-ai-disclosure="true"><strong>[AI-generated — Sent by AI assistant]</strong></p><p>Summary attached.</p>',
        attachments: [],
        inReplyTo: [],
        references: [],
        read: false,
        flagged: false,
        draft: false,
        folders: ["inbox"],
      },
    ],
  ]);

  const provider: MailProvider = {
    kind: "stalwart",
    abilities: {
      send: true, reply: true, forward: true, drafts: true, search: true,
      read: true, folders: true, labels: true, attachments: true, original: false,
      flags: true, push: false,
    },
    async ready() { return { ready: true }; },
    async list() { return { items: [], total: 0 }; },
    async thread(_workspace: string, _access: unknown, id: string) {
      const msg = inboxMessages.get(id);
      if (!msg) throw new Error("not found");
      return { id: msg.threadId, subject: msg.subject, messages: [msg] };
    },
    async send(_workspace: string, _access: unknown, message: OutgoingMessage) {
      sent.push(message);
      return { id: `m-${sent.length}`, state: "sent", recipients: message.to.map((address: string) => ({ address, state: "accepted" })) };
    },
    async saveDraft() { throw new Error("unused"); },
    async removeDraft() {},
    async move() {},
    async flags() {},
    async labels() { return []; },
    async createLabel() { throw new Error("unused"); },
    async renameLabel() { throw new Error("unused"); },
    async deleteLabel() {},
    async setLabels() {},
    async download() { return new Uint8Array(0); },
    async mailboxes() { return [{ id: "mb-1", address: "ada@example.com", name: "Ada" }]; },
  } as unknown as MailProvider;

  const customLabel = `AI <img src=x onerror="alert('xss')"> & Co`;
  const policy = effectiveDisclosurePolicy(
    {
      ...defaultDisclosurePolicy("default"),
      styles: {
        ...defaultDisclosurePolicy("default").styles,
        interaction: { style: "badge", placement: "inline", label: customLabel },
      },
    },
    "jp-tokyo",
  );
  const aiDisclosure = {
    async effectivePolicy() { return policy; },
    async recordDisclosure(entry: unknown) { return entry as never; },
  } as unknown as AiDisclosurePort;

  const values: Record<string, ConfigValue> = { "mail.stalwart.mode": "connected", "mail.stalwart.url": "http://127.0.0.1:9" };
  const settings = mailSettingsOf({
    value: async <T extends ConfigValue>(key: string) => values[key] as T | undefined,
    secret: async () => "secret",
  });
  const repository = memoryMail();
  await repository.putBinding({
    workspace: "default",
    user: "ada",
    address: "ada@example.com",
    provider: "stalwart",
    state: "active",
    createdAt: 1,
  });

  const mail = createMail({ settings, repository, provider: provider as Parameters<typeof createMail>[0]["provider"], aiDisclosure });

  const humanCtx: ExecutionContext = {
    workspace: "default",
    role: "owner",
    actor: { kind: "person", id: "ada", name: "Ada" },
    scopes: ["read", "write"],
    channel: "http",
    requestId: "req-human",
  };
  await mail.send(humanCtx, {
    mailbox: "ada@example.com",
    to: ["bob@example.com"],
    subject: "Human update",
    text: "Normal human body.",
  });

  const agentCtx: ExecutionContext = {
    workspace: "default",
    role: "owner",
    actor: { kind: "person", id: "ada", name: "Ada", agent: { id: "agent-1", name: "Ada's Assistant" } },
    delegation: { id: "del-1", client: "mcp-1", grantedBy: "ada", scopes: ["read", "write"] } as never,
    scopes: ["read", "write"],
    channel: "mcp",
    requestId: "req-agent",
  };
  await mail.send(agentCtx, {
    mailbox: "ada@example.com",
    to: ["bob@example.com"],
    subject: "AI update",
    text: "Drafted by agent.",
  });

  assert.equal(sent.length, 2);

  // 1. Outbound human email MUST NOT have AI disclosure prefix or aiGenerated flag
  const humanMsg = sent[0];
  assert.equal(humanMsg.text, "Normal human body.");
  assert.equal(humanMsg.aiGenerated, undefined);
  assert.equal(hasExplicitAiDisclosureText(humanMsg.text), false);

  // 2. Outbound AI email MUST carry explicit prefix and aiGenerated=true
  const aiMsg = sent[1];
  assert.equal(aiMsg.aiGenerated, true);
  assert.equal(aiMsg.text, `[${customLabel} — Sent by AI assistant]\n\nDrafted by agent.`);
  assert.equal(hasExplicitAiDisclosureText(aiMsg.text), true);

  // 3. Inbound readback: ordinary human HTML/text email is NOT marked aiGenerated; AI HTML email IS marked aiGenerated
  const humanThread = await mail.thread(humanCtx, { mailbox: "ada@example.com", message: "msg-human" });
  assert.equal(humanThread.messages[0].aiGenerated, undefined, "Ordinary human email must NOT be marked aiGenerated");

  const aiThread = await mail.thread(humanCtx, { mailbox: "ada@example.com", message: "msg-ai" });
  assert.equal(aiThread.messages[0].aiGenerated, true, "Email with data-ai-disclosure HTML banner MUST be marked aiGenerated");
});
