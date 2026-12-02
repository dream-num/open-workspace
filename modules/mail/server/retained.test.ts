import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConfigValue } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { memoryMail } from "./memory.ts";
import { stalwartProvider } from "./providers/stalwart.ts";
import { createMail } from "./service.ts";
import { mailSettingsOf } from "./settings.ts";

const server = "https://mail.example.test", workspace = "retained-org";
const address = "historic@example.test", via = "next@example.test";
const retained = { server, account: "original-id", readerAccount: "reader-id", former: "former" };
const context: ExecutionContext = {
  workspace, role: "member", scopes: ["read", "write"], actor: { kind: "person", id: "successor", name: "Successor" },
  channel: "http", requestId: "read-retained",
};

test("a retained mailbox uses its original two native accounts and rejects changes before contacting the provider", async () => {
  let currentServer = server, currentReader = retained.readerAccount, currentOriginal = retained.account;
  const contacts: string[] = [];
  const settings = mailSettingsOf({ value: async <T extends ConfigValue>(key: string) => ({
    "mail.stalwart.mode": "connected", "mail.stalwart.url": currentServer,
  })[key] as T | undefined, secret: async () => "disposable" });
  const provider = stalwartProvider(() => Promise.resolve({ url: currentServer, user: "admin", secret: "disposable" }), {
    fetch: async (input, init) => {
      const url = new URL(String(input));
      contacts.push(url.pathname);
      if (url.pathname === "/.well-known/jmap") return Response.json({ apiUrl: "/jmap/", primaryAccounts: { "urn:ietf:params:jmap:mail": currentReader },
        accounts: { [currentReader]: { name: via, isPersonal: true }, [currentOriginal]: { name: address, isPersonal: false } } });
      const { methodCalls } = JSON.parse(String(init?.body));
      assert.equal(methodCalls[0][0], "Mailbox/get");
      assert.equal(methodCalls[0][1].accountId, retained.account);
      return Response.json({ methodResponses: [["Mailbox/get", { list: [{ id: "inbox", name: "Inbox", role: "inbox" }] }, "m"]] });
    },
  });
  const repository = memoryMail();
  await repository.putBinding({ workspace, user: context.actor.id, provider: "stalwart", address: via, state: "active", createdAt: 1 });
  await repository.putBinding({ workspace, user: context.actor.id, provider: "stalwart", address, via, retained, kind: "delegated", state: "active", createdAt: 2 });
  const service = createMail({ repository, provider, settings });
  const kept = (await service.mailboxes(context)).find(box => box.address === address);
  assert.deepEqual(kept?.rights, { read: true, sendAs: false, manage: false });
  const mailbox = address, messages = ["message"];
  for (const command of [
    () => service.star(context, { mailbox, message: messages[0], starred: true }),
    () => service.mark(context, { mailbox, messages, seen: true }), () => service.move(context, { mailbox, messages, to: "trash" }),
    () => service.labelCreate(context, { mailbox, name: "Change" }), () => service.labelRename(context, { mailbox, label: "label", name: "Change" }),
    () => service.labelDelete(context, { mailbox, label: "label" }), () => service.label(context, { mailbox, messages, add: ["label"] }),
    () => service.use(context, mailbox, "sendAs"), () => service.signatureGet(context, mailbox), () => service.vacationGet(context, mailbox),
  ]) await assert.rejects(command, { code: "forbidden" });
  assert.deepEqual(contacts, []);
  await service.folders(context, { mailbox });
  assert.deepEqual(contacts, ["/.well-known/jmap", "/jmap/"]);
  currentReader = "new-reader";
  await assert.rejects(service.folders(context, { mailbox }), { code: "forbidden" });
  currentReader = retained.readerAccount; currentOriginal = "new-source";
  await assert.rejects(service.folders(context, { mailbox }), { code: "forbidden" });
  currentOriginal = retained.account; currentServer = "https://replacement.example.test";
  await assert.rejects(service.folders(context, { mailbox }), { code: "forbidden" });
  await repository.removeBinding(workspace, context.actor.id, via);
  assert.equal((await service.mailboxes(context)).length, 0);
  await assert.rejects(service.use(context, mailbox), { code: "forbidden" });
});

function checkpoint() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

test("binding and retaining the same mailbox recheck current grants and membership at commit", async () => {
  const original = { workspace, address, user: "former", provider: "stalwart", state: "active", createdAt: 1 } as const;
  const own = { ...original, address: via, user: "successor" };
  const repository = memoryMail();
  await repository.putBinding(original);
  await repository.putBinding(own);
  const settings = mailSettingsOf({ value: async <T extends ConfigValue>(key: string) => key === "mail.stalwart.mode" ? "connected" as T : undefined, secret: async () => "disposable" });
  const provider = stalwartProvider(async () => ({ url: server, user: "admin", secret: "disposable" }));
  const client = await provider.client(workspace);
  const started = checkpoint(), resume = checkpoint();
  let active = true, holdMember = false, outboxUnavailable = true;
  const events: string[] = [];
  const service = createMail({
    settings, repository, provider: { ...provider,
      client: async () => ({ ...client, retainedAccess: async () => { if (holdMember) active = false; return retained; } }),
      hasMailbox: async () => { started.release(); await resume.wait; return true; },
    },
    activeMember: async (_workspace, user) => user === own.user && active,
    events: { publish: async (_context: unknown, type: string) => {
      if (outboxUnavailable) throw new Error("Outbox unavailable");
      events.push(type);
    } } as never,
  });
  const admin = { ...context, role: "admin" as const };
  const input = { former: original.user, successor: own.user, address, via };
  holdMember = true;
  await assert.rejects(service.retain(admin, input), { code: "precondition_failed" });
  assert.deepEqual(await repository.bindings(workspace), [original, own]);
  holdMember = false; active = true;
  await assert.rejects(service.retain(admin, input), /Outbox unavailable/);
  assert.deepEqual(await repository.bindings(workspace), [original, own]);
  outboxUnavailable = false;
  const pendingBind = service.bind(admin, { user: "other", address, bound: true });
  await started.wait;
  await service.retain(admin, input);
  resume.release();
  await assert.rejects(pendingBind, { code: "conflict" });
  await assert.rejects(service.bind(admin, { user: "other", address: via, bound: true }), { code: "conflict" });
  await service.retain(admin, input);
  assert.deepEqual(events, ["mail.mailbox.retained"]);
  assert.deepEqual((await repository.bindings(workspace)).map(row => row.user), [own.user, own.user]);
});
