import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { PROTECTED_REASON, type BrowserApproval } from "@open-workspace/core/protection";
import type { AuditRecord } from "@open-workspace/server-core/audit";
import type { Placement } from "@open-workspace/server-core/authorization";
import type { BrowserKeys, BrowserStanding } from "@open-workspace/server-core/browsers";
import { memoryAccess } from "./memory.ts";
import { protectionOf } from "./protection.ts";
import { createAuthorization } from "./service.ts";

/*
 * Protection as a policy extension (EN2, decision 0044): the condition on protected content, decided from the key's
 * standing as it is at each ask. An open collaboration connection is asked again every two seconds with the context
 * it opened with (W8), so what is decided here is what puts a revoked browser out within five seconds (EAT-03).
 */

const HOUR = 3600_000;
// Finance is a Team Drive Mia manages, with the sheet "budget" in it; "notes" is Ada's own.
const tree = new Map<string, Placement>([
  ["finance", { owner: "finance", parents: [], boundary: { id: "finance", role: "manager" } }],
  ["budget", { owner: "finance", parents: ["finance"], boundary: { id: "finance", role: "viewer" } }],
  ["notes", { owner: "ada", parents: [] }],
]);

function world() {
  let clock = 10 * HOUR;
  const repository = memoryAccess();
  const base = createAuthorization({
    repository, groupsOf: async () => [], isMember: async () => true, policy: async () => ({ floors: {}, shareWithMembers: true }), now: () => clock,
  });
  const standing = new Map<string, BrowserStanding>();
  const keys: BrowserKeys = {
    standing: async (user, key) => { const found = standing.get(key); return found?.user === user ? structuredClone(found) : undefined; },
    list: async () => [], decide: async () => undefined, revoke: async () => undefined, forget: async () => {},
  };
  const audit: AuditRecord[] = [];
  const protection = protectionOf({
    repository, service: base, browsers: keys, now: () => clock,
    audit: { add: async (record) => { audit.push(record); }, list: async () => [], atomically: (change) => change(undefined as never) },
  });
  const authorization = protection.extend(base);
  authorization.register({
    type: "drive.file",
    async resolve(_workspace, ids, context) {
      // Mia manages Finance; for anyone else the Drive gives a viewer's role.
      return new Map(ids.filter((id) => tree.has(id)).map((id) => {
        const placement = tree.get(id)!;
        const role = context.actor.id === "mia" ? "manager" as const : "viewer" as const;
        return [id, placement.boundary ? { ...placement, boundary: { ...placement.boundary, role } } : placement];
      }));
    },
  });
  const approved = (place: string, until = clock + 90 * 24 * HOUR): BrowserApproval =>
    ({ id: place, workspace: "acme", place: { type: "drive.file", id: place }, state: "approved", requestedAt: clock, expiresAt: until });
  return {
    authorization, protection, standing, audit, approved,
    tick: (ms: number) => { clock += ms; }, now: () => clock,
  };
}
const ada = (browser?: ExecutionContext["browser"], change: Partial<ExecutionContext> = {}): ExecutionContext =>
  ({ workspace: "acme", role: "member", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "page", requestId: "r", ...(browser ? { browser } : {}), ...change });
const mia: ExecutionContext = { workspace: "acme", role: "member", actor: { id: "mia", name: "Mia", kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "r" };
const budget = { workspace: "acme", type: "drive.file", id: "budget" };
const refusal = async (work: Promise<unknown>) => {
  try { await work; } catch (error) { return { message: (error as Error).message, need: ((error as { toBody(): { detail?: { need?: string } } }).toBody().detail)?.need }; }
  assert.fail("it was allowed");
};
const run = (protection: ReturnType<typeof protectionOf>, id: string, input: object, context: ExecutionContext) =>
  protection.capabilities.find((capability) => capability.definition.id === id)!.run(input as never, context) as Promise<unknown>;

test("an unprotected file is not asked about; a protected one is refused to every way in without a browser", async () => {
  const { authorization, protection } = world();
  await authorization.protect!(ada(), { ...budget, id: "notes" }, "open");
  await run(protection, "authorization.protection.set", { resource: { type: "drive.file", id: "finance" } }, mia);
  for (const context of [ada(), ada(undefined, { channel: "mcp" }), ada({ key: "k", hardware: false, provedAt: 0 }, { channel: "http" }),
    ada({ key: "k", hardware: false, provedAt: 0 }, { actor: { id: "ada", name: "Ada", kind: "person", agent: { id: "mochi", name: "Mochi" } } }),
    ada(undefined, { actor: { id: "system", name: "Open Workspace", kind: "system" } })]) {
    assert.deepEqual(await refusal(authorization.protect!(context, budget, "open")), { message: PROTECTED_REASON, need: "browser" });
  }
  assert.deepEqual((await authorization.protectedPlaces!("acme", budget)).map((place) => place.id), ["finance"]);
  assert.deepEqual([...await authorization.protectedAmong!("acme", "drive.file", tree)].sort(), ["budget", "finance"]);
  for (const id of ["budget", "finance", "notes"]) {
    const one = new Map([[id, tree.get(id)!]]);
    assert.deepEqual([...await authorization.protectedAmong!("acme", "drive.file", one)], id === "notes" ? [] : [id]);
    assert.equal((await authorization.protectedAmong!("elsewhere", "drive.file", one)).size, 0);
  }
});

test("EAT-03: the key's standing is asked at each check, so a revocation ends an open connection's next check", async () => {
  const { authorization, protection, standing, approved, tick, now, audit } = world();
  await run(protection, "authorization.protection.set", { resource: { type: "drive.file", id: "finance" }, reverifyHours: 2 }, mia);
  const opened = ada({ key: "laptop", hardware: false, provedAt: now() });
  standing.set("laptop", { key: "laptop", user: "ada", hardware: false, verifiedAt: now(), provedAt: now(), approvals: [approved("finance")] });
  await authorization.protect!(opened, budget, "open");
  await authorization.protect!(opened, budget, "collaborate");
  assert.deepEqual(audit.map((record) => [record.capability, record.operation?.browser?.key]), [["authorization.protected.open", "laptop"]], "an opening is audited, not each check of a connection");

  // The connection keeps the context it opened with; the page's proofs keep the key's standing fresh.
  tick(4 * 60_000);
  standing.get("laptop")!.provedAt = now();
  tick(4 * 60_000);
  await authorization.protect!(opened, budget, "collaborate");
  // Without a new proof for five minutes, the connection's next check refuses it.
  tick(2 * 60_000);
  assert.equal((await refusal(authorization.protect!(opened, budget, "collaborate"))).need, "proof");
  standing.get("laptop")!.provedAt = now();
  await authorization.protect!(opened, budget, "collaborate");
  // Revoked from her phone: the very next check, two seconds at most later, refuses it.
  standing.delete("laptop");
  tick(2000);
  assert.equal((await refusal(authorization.protect!(opened, budget, "collaborate"))).need, "approval");
  assert.equal(audit.at(-1)?.capability, "authorization.protected.refuse");
});

test("ENT-023: a software key needs WebAuthn again after the interval, a hardware key does not; exports ask each time", async () => {
  const { authorization, protection, standing, approved, tick, now } = world();
  await run(protection, "authorization.protection.set", { resource: { type: "drive.file", id: "finance" }, reverifyHours: 1 }, mia);
  standing.set("soft", { key: "soft", user: "ada", hardware: false, verifiedAt: now(), provedAt: now(), approvals: [approved("finance")] });
  standing.set("tpm", { key: "tpm", user: "ada", hardware: true, verifiedAt: now(), provedAt: now(), approvals: [approved("finance")] });
  await authorization.protect!(ada({ key: "soft", hardware: false, provedAt: now() }), budget, "export");
  tick(6 * 60_000);
  assert.equal((await refusal(authorization.protect!(ada({ key: "soft", hardware: false, provedAt: now() }), budget, "export"))).need, "verification");
  await authorization.protect!(ada({ key: "soft", hardware: false, provedAt: now() }), budget, "open");
  tick(HOUR);
  assert.equal((await refusal(authorization.protect!(ada({ key: "soft", hardware: false, provedAt: now() }), budget, "open"))).need, "verification");
  await authorization.protect!(ada({ key: "tpm", hardware: true, provedAt: now() }), budget, "open");
  // A protection that does not ask on export, and an approval that lapsed.
  await run(protection, "authorization.protection.set", { resource: { type: "drive.file", id: "finance" }, exportVerify: false }, mia);
  await authorization.protect!(ada({ key: "tpm", hardware: true, provedAt: now() }), budget, "export");
  standing.get("tpm")!.approvals = [approved("finance", now() - 1)];
  assert.equal((await refusal(authorization.protect!(ada({ key: "tpm", hardware: true, provedAt: now() }), budget, "open"))).need, "approval");
});

test("ENT-020: administrators and a Team Drive's managers protect; the explanation names the protection", async () => {
  const { authorization, protection } = world();
  const set = (context: ExecutionContext, id: string) => run(protection, "authorization.protection.set", { resource: { type: "drive.file", id } }, context);
  assert.match((await refusal(set(ada(), "finance"))).message, /administrators/);
  assert.match((await refusal(set(mia, "notes"))).message, /administrators/, "a manager protects within her Drive only");
  await set({ ...mia, role: "admin" }, "notes");
  const placed = await set(mia, "budget") as { approvers: string; reverifyHours: number; exportVerify: boolean; approvalDays: number };
  assert.deepEqual([placed.approvers, placed.reverifyHours, placed.exportVerify, placed.approvalDays], ["managers", 16, true, 90], "the published defaults");
  const explained = await authorization.explain(ada(), budget);
  assert.deepEqual(explained.protection, { places: [{ type: "drive.file", id: "budget" }], allowed: false, reason: PROTECTED_REASON });
  assert.equal(explained.actions.read.allowed, true, "who may read stays the sharing's answer");
  assert.deepEqual(await run(protection, "authorization.protection.remove", { resource: { type: "drive.file", id: "budget" } }, mia), { removed: true });
  assert.equal((await authorization.explain(ada(), budget)).protection, undefined);
});
