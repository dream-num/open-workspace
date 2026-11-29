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
