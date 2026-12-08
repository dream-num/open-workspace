import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { DAY_MS } from "@open-workspace/core/request";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import { memoryTasks } from "../tasks/memory.ts";
import { createTasks } from "../tasks/queue.ts";
import { memoryRequests } from "./memory.ts";
import { createRequests, refusalWith, type RequestNews } from "./service.ts";

const person = (id: string, role: WorkspaceRole = "member", more: Partial<ExecutionContext> = {}): ExecutionContext => ({
  workspace: "default", role, actor: { id, name: id, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: `r-${id}`, ...more,
});
const app = { client: "assistant", name: "Assistant", grant: "g1" };
const refusal = async (work: Promise<unknown>) => {
  try { await work; } catch (error) { if (error instanceof WorkspaceError) return error.toBody(); throw error; }
  return assert.fail("It was not refused.");
};

function setup() {
  let clock = 1_000_000;
  const news: RequestNews[] = [];
  const published: string[] = [];
  const shared = new Map<string, string>();
  const drives: Record<string, string[]> = { sales: ["grace", "hedy"] };
  const requests = createRequests({
    repository: memoryRequests(), now: () => clock, administrators: async () => ["root"],
    events: { publish: async (_context, type) => { published.push(type.split(".")[2]); return undefined as never; } },
  });
  requests.listen(async (entry) => { news.push(entry); });
  requests.registerManagers({
    type: "drive.drive",
    managedBy: async (context) => Object.entries(drives).filter(([, people]) => people.includes(context.actor.id)).map(([id]) => id),
    people: async (_workspace, id) => drives[id] ?? [],
  });
  requests.registerAccess({
    type: "drive.file",
    async route(_context, resource) {
      if (resource.id === "nowhere") return undefined;
      // A file of the sales drive goes to its managers; a personal one to its owner, who may have left.
      return { name: "Quote", payload: { role: "editor" }, route: resource.id.startsWith("sales/") ? [[{ kind: "managers", type: "drive.drive", id: "sales" }]]
        : [[{ kind: "person", id: "owen" }], [{ kind: "managers", type: "drive.drive", id: "gone" }]] };
    },
    async approve(request, decider) {
      if (request.resource!.id === "sales/locked") throw new WorkspaceError("forbidden", "The drive takes no one from outside it.");
      shared.set(`${request.resource!.id}:${request.asker.id}`, `${(request.payload as { role: string }).role} by ${decider.actor.id}`);
    },
  });
  return { requests, news, published, shared, drives, pass: (ms: number) => { clock += ms; }, now: () => clock };
}

test("a request for access goes to any one of a shared drive's managers, who alone see it, and approving gives the access once (AGP-033)", async () => {
  const { requests, news, published, shared } = setup();
  const asked = (await requests.askAccess(person("ada", "member", { delegation: app }), { type: "drive.file", id: "sales/q1" }, "edit", { message: "For the quote" }))!;
  assert.deepEqual([asked.kind, asked.state, asked.route, asked.resource, asked.message], ["access", "waiting", [["managers:drive.drive:sales"], ["administrators"]], { type: "drive.file", id: "sales/q1", name: "Quote" }, "For the quote"]);
  assert.deepEqual(news.map((entry) => [entry.what, entry.recipients]), [["asked", ["grace", "hedy"]]]);
  // Asking again while it waits is the same request, and tells nobody twice.
  assert.equal((await requests.askAccess(person("ada", "member", { delegation: app }), { type: "drive.file", id: "sales/q1" }, "edit"))!.id, asked.id);
  assert.equal(news.length, 1);
  assert.equal(await requests.askAccess(person("ada"), { type: "drive.file", id: "nowhere" }, "edit"), undefined);
  assert.equal(await requests.askAccess(person("ada"), { type: "mail.mailbox", id: "m" }, "read"), undefined, "no module answers for the type");

  const ids = async (who: ExecutionContext, role: "asker" | "decider") => (await requests.list(who, { role })).map((request) => request.id);
  assert.deepEqual(await ids(person("ada"), "asker"), [asked.id]);
  assert.deepEqual(await ids(person("ada"), "decider"), []);
  assert.deepEqual(await ids(person("grace"), "decider"), [asked.id]);
  assert.deepEqual(await ids(person("hedy"), "decider"), [asked.id]);
  assert.deepEqual(await ids(person("root", "admin"), "decider"), [], "the administrators' stage is not in turn");
  assert.deepEqual(await ids(person("ivan"), "decider"), []);
  assert.equal((await refusal(requests.get(person("ivan"), asked.id))).code, "not_found");
  assert.equal((await refusal(requests.get(person("root", "admin"), asked.id))).code, "not_found");
  const seen = await requests.get(person("grace"), asked.id);
  assert.deepEqual([seen.mayDecide, seen.deciders, seen.stage, seen.stages, seen.link, seen.app], [true, [{ kind: "managers", type: "drive.drive", id: "sales" }], 0, 2, `/#/requests/${asked.id}`, { client: "assistant", name: "Assistant" }]);
  assert.equal("payload" in seen || "key" in seen || "route" in seen, false, "what the service keeps for itself is not shown");
  assert.equal((await requests.get(person("ada"), asked.id)).mayDecide, false);

  // Whoever asked does not decide, nor does a manager through an app.
  assert.equal((await refusal(requests.decide(person("ada"), asked.id, "approve"))).code, "not_found");
  // Through an app a manager is no decider, and the request is not the app's to see.
  assert.equal((await refusal(requests.decide(person("grace", "member", { delegation: app }), asked.id, "approve"))).code, "not_found");
  // The app that asked sees it, and is told that a decision is its person's own.
  const through = await refusal(requests.decide(person("ada", "member", { delegation: app }), asked.id, "approve"));
  assert.deepEqual([through.code, (through.detail as { resolution: string }).resolution], ["forbidden", "approve_yourself"]);
  assert.equal((await refusal(requests.decide(person("grace", "member", { actor: { id: "grace", name: "grace", kind: "person", agent: { id: "a", name: "Mochi" } } }), asked.id, "approve"))).code, "not_found");

  const approved = await requests.decide(person("hedy"), asked.id, "approve");
  assert.deepEqual([approved.state, approved.decidedBy, approved.mayDecide], ["approved", { id: "hedy", name: "hedy" }, false]);
  assert.deepEqual([...shared], [["sales/q1:ada", "editor by hedy"]]);
  // Approving twice is one approval; the other manager is told it is decided, and may not undo it.
  assert.equal((await requests.decide(person("hedy"), asked.id, "approve")).state, "approved");
  assert.equal((await refusal(requests.decide(person("grace"), asked.id, "decline"))).code, "not_found", "it no longer waits for her");
  assert.equal((await refusal(requests.decide(person("hedy"), asked.id, "decline"))).code, "conflict");
  assert.equal(shared.size, 1);
  assert.deepEqual(news.slice(1).map((entry) => [entry.what, entry.recipients]), [["approved", ["ada"]]]);
  assert.deepEqual(published, ["created", "approved"]);
  assert.deepEqual(await ids(person("grace"), "decider"), []);
});

test("an approval the resource's rules refuse leaves the request waiting, and a decline says why", async () => {
  const { requests, news } = setup();
  const locked = (await requests.askAccess(person("ada"), { type: "drive.file", id: "sales/locked" }, "edit"))!;
  assert.equal((await refusal(requests.decide(person("grace"), locked.id, "approve"))).message, "The drive takes no one from outside it.");
  assert.equal((await requests.get(person("ada"), locked.id)).state, "waiting");
  const declined = await requests.decide(person("grace"), locked.id, "decline", " Ask the sales lead ");
  assert.deepEqual([declined.state, declined.reason], ["declined", "Ask the sales lead"]);
  assert.deepEqual(news.at(-1)?.what, "declined");
  // Whoever asked may ask again: a new request.
  assert.notEqual((await requests.askAccess(person("ada"), { type: "drive.file", id: "sales/locked" }, "edit"))!.id, locked.id);
});

test("an owner who does not answer within the request's life hands it to the administrators, and after them it lapses (AGP-033)", async () => {
  const { requests, news, published, pass } = setup();
  const asked = (await requests.askAccess(person("ada"), { type: "drive.file", id: "mine" }, "read"))!;
  // The drive named second has no managers, so its stage is left out.
  assert.deepEqual(asked.route, [["person:owen"], ["administrators"]]);
  assert.equal(asked.expiresAt - asked.createdAt, 7 * DAY_MS);
  pass(7 * DAY_MS - 1);
  assert.deepEqual(await requests.sweep(), { escalated: 0, lapsed: 0 });
  pass(1);
  assert.deepEqual(await requests.sweep(), { escalated: 1, lapsed: 0 });
  assert.deepEqual(news.map((entry) => [entry.what, entry.recipients]), [["asked", ["owen"]], ["escalated", ["root"]]]);
  assert.equal((await refusal(requests.decide(person("owen"), asked.id, "approve"))).code, "not_found", "the owner's turn is over");
  const seen = await requests.get(person("root", "admin"), asked.id);
  assert.deepEqual([seen.stage, seen.deciders, seen.mayDecide, seen.expiresAt - seen.createdAt], [1, [{ kind: "administrators" }], true, 14 * DAY_MS]);
  pass(7 * DAY_MS);
  assert.deepEqual(await requests.sweep(), { escalated: 0, lapsed: 1 });
  const lapsed = await requests.get(person("ada"), asked.id);
  assert.equal(lapsed.state, "lapsed");
  assert.match(refusalWith({ ...asked, state: "lapsed" }, "ask_resource_owner", "").message, /lapsed: nobody decided it within its life/);
  assert.equal((await refusal(requests.decide(person("root", "admin"), asked.id, "approve"))).code, "not_found");
  assert.deepEqual(published, ["created", "escalated", "lapsed"]);
  assert.deepEqual(news.at(-1), { what: "lapsed", request: { ...asked, state: "lapsed", stage: 1, expiresAt: asked.createdAt + 14 * DAY_MS, decidedAt: asked.createdAt + 14 * DAY_MS }, recipients: ["ada"] });
});

test("a confirmation is its person's to decide, a service account's goes to those who answer for it, and an exception to the administrator named", async () => {
  const { requests, drives, news, pass } = setup();
  requests.registerManagers({ type: "identity.serviceaccount", managedBy: async (context) => context.actor.id === "lead" ? ["robot"] : [], people: async (_workspace, id) => id === "robot" ? ["lead"] : [] });
  void drives;
  const definition = { id: "mail.message.send", description: "Sends a mail." };
  const act = { capability: definition.id, input: { to: ["chen@example.com"], attachments: [{ id: "f1", version: "3" }] }, targets: [{ type: "mail.mailbox", id: "m1" }] };
  const asks = { decision: "ask" as const, rule: { key: "external", level: "default" }, because: "It reaches outside the workspace." };
  const ada = person("ada", "member", { delegation: app });
  const first = (await requests.confirmation(ada, definition, act, asks, { make: true }))!;
  assert.deepEqual([first.kind, first.route, first.shown, first.resource, first.rule, first.capability], ["confirmation", [["person:ada"]],
    { recipients: ["chen@example.com"], attachments: [{ id: "f1", version: "3" }] }, { type: "mail.mailbox", id: "m1" }, { key: "external", level: "default" }, "mail.message.send"]);
  assert.deepEqual(news.map((entry) => [entry.what, entry.recipients]), [["asked", ["ada"]]], "the app asked, so its person is told");
  assert.equal(await requests.confirmation({ ...ada, delegation: { ...app, grant: "g2" } }, definition, act, asks, { make: false }), undefined, "another grant's act is another asking");
  assert.equal((await requests.confirmation(ada, definition, act, asks, { make: true }))!.id, first.id);
  // A recipient more is another act.
  const wider = (await requests.confirmation(ada, definition, { ...act, input: { ...act.input, to: ["chen@example.com", "li@example.com"] } }, asks, { make: true }))!;
  assert.notEqual(wider.id, first.id);
  await requests.decide(person("ada"), first.id, "approve");
  assert.equal((await requests.confirmation(ada, definition, act, asks, { make: true }))!.state, "approved");
  assert.equal(await requests.used(first.id), true);
  assert.equal(await requests.used(first.id), false, "its act runs once");
  // Used, it is asked anew only when the pipeline says its receipt is gone.
  assert.equal((await requests.confirmation(ada, definition, act, asks, { make: true }))!.id, first.id);
  const again = (await requests.confirmation(ada, definition, act, asks, { make: true, renew: true }))!;
  assert.deepEqual([again.id === first.id, again.state], [false, "waiting"]);
  // A person's confirmation is theirs alone: no administrator sees or decides it, and undecided it lapses.
  assert.deepEqual((await requests.list(person("root", "admin"), { role: "decider" })).map((request) => request.id), []);
  assert.equal((await refusal(requests.decide(person("root", "admin"), wider.id, "approve"))).code, "not_found");
  // The asking made anew is a millisecond younger than the one it follows, so that it is the newest of its key.
  pass(7 * DAY_MS + 1);
  assert.deepEqual(await requests.sweep(), { escalated: 0, lapsed: 2 });
  assert.equal((await requests.get(person("ada"), wider.id)).state, "lapsed");
  assert.equal((await refusal(requests.decide(person("root", "admin"), wider.id, "approve"))).code, "not_found");

  const robot: ExecutionContext = { workspace: "default", actor: { id: "robot", name: "Robot", kind: "service" }, scopes: ["read", "write"], channel: "mcp", requestId: "r" };
  const service = (await requests.confirmation(robot, definition, act, { ...asks, rule: { key: "external", level: "organization" } }, { make: true }))!;
  assert.deepEqual(service.route, [["managers:identity.serviceaccount:robot"], ["administrators"]]);
  assert.deepEqual(news.at(-1)?.recipients, ["lead"]);
  assert.deepEqual((await requests.list(person("lead"), { role: "decider" })).map((request) => request.id), [service.id]);
  assert.deepEqual((await requests.list(robot, { role: "decider" })), [], "a service account decides nothing");
  assert.equal((await requests.decide(person("lead"), service.id, "approve")).state, "approved");

  const forbids = { decision: "forbidden" as const, rule: { key: "data.leaves", level: "organization" }, because: "Quote data stays inside.", exception: { administrator: "root" } };
  const exception = (await requests.confirmation(ada, definition, act, forbids, { make: true }))!;
  assert.deepEqual([exception.kind, exception.route], ["exception", [["person:root"], ["administrators"]]]);
  assert.equal((await refusal(requests.decide(person("ada"), exception.id, "approve"))).code, "not_found", "nobody excepts themselves");
  assert.equal((await requests.decide(person("root", "admin"), exception.id, "approve")).state, "approved");
});

test("governed service actions follow the current human assignment through approval and execution", async () => {
  let owner: string | undefined = "lead";
  let version = 1;
  let enabled = true;
  const approvers = () => owner ? [owner] : ["root", "rae"];
  const requests = createRequests({
    repository: memoryRequests(), administrators: async () => ["root", "rae"],
    taskReviewers: () => ({ forRun: async (workspace, run, service) => enabled && workspace === "default" && run === "r1" && service === "robot"
      ? { flow: "team", revision: 3, version, owner, approvers: approvers() } : undefined }),
  });
  requests.registerManagers({ type: "automation.taskowner", people: async () => approvers(),
    managedBy: async context => approvers().includes(context.actor.id) ? ["team"] : [] });
  requests.registerManagers({ type: "identity.serviceaccount", people: async () => ["custodian"],
    managedBy: async context => context.actor.id === "custodian" ? ["robot"] : [] });
  const robot: ExecutionContext = { workspace: "default", actor: { kind: "service", name: "Robot", id: "robot" }, scopes: ["write"], channel: "mcp", requestId: "same" };
  const worker: ExecutionContext = { ...robot, channel: "automation", flowStep: { file: "team", organizationReviewRun: "r1" } };
  const definition = { id: "mail.message.send", description: "Sends the reviewed update." };
  const act = { capability: definition.id, input: { to: ["team@example.test"] }, targets: [] };
  const rule = { decision: "ask" as const, rule: { key: "organization-task", level: "organization" }, because: "The team asked for an update." };
  const ask = (as: ExecutionContext) => requests.confirmation(as, definition, act, rule, { make: true });
  const notified: RequestNews[] = [];
  requests.listen(async entry => { notified.push(entry); });
  const first = (await ask(worker))!;
  assert.deepEqual(notified.at(-1)?.recipients, ["lead"]);
  assert.deepEqual(first.route, [["managers:automation.taskowner:team"]]);
  const raw = (await ask(robot))!;
  assert.notEqual(raw.id, first.id);
  assert.deepEqual((await requests.list(robot, { role: "asker" })).map(request => request.id), [raw.id]);
  for (const unauthorized of [robot, person("custodian"), person("root", "admin"), person("lead", "member", { flowStep: { file: "team" } }), person("lead", "member", { delegation: app })]) {
    assert.equal(await requests.concerns(unauthorized, first.id), false);
    assert.equal((await refusal(requests.decide(unauthorized, first.id, "approve"))).code, "not_found");
  }
  assert.deepEqual((await requests.decide(person("lead"), first.id, "approve")).decidedBy, { id: "lead", name: "lead" });
  owner = "next";
  version++;
  assert.equal(await requests.used(first.id), false);
  assert.equal(await requests.concerns(person("lead"), first.id), false);
  const next = (await ask(worker))!;
  assert.notEqual(next.id, first.id);
  assert.deepEqual((await requests.list(person("next"), { role: "decider" })).map(request => request.id), [next.id]);
  owner = undefined;
  version++;
  await requests.refreshManagers("default", "automation.taskowner", "team");
  assert.deepEqual(notified.at(-1)?.recipients, ["root", "rae"]);
  assert.equal(notified.at(-1)?.request.id, next.id);
  assert.equal((await refusal(requests.decide(person("next"), next.id, "approve"))).code, "not_found");
  assert.deepEqual((await requests.list(person("root", "admin"), { role: "decider" })).map(request => request.id), [next.id]);
  const decisions = await Promise.allSettled(["root", "rae"].map(id => requests.decide(person(id, "admin"), next.id, "approve")));
  assert.equal(decisions.filter(result => result.status === "fulfilled").length, 1);
  assert.deepEqual((await Promise.all([requests.used(next.id), requests.used(next.id)])).sort(), [false, true]);
  enabled = false;
  assert.equal((await refusal(ask(worker))).code, "forbidden");
  assert.equal((await ask(robot))?.id, raw.id);
});

test("a person's Workspace Agent follows only the requests it made, before and after its person's decision", async () => {
  const { requests } = setup();
  const ada = person("ada");
  const agent: ExecutionContext = { ...ada, channel: "mcp", actor: { ...ada.actor, agent: { id: "a", name: "Mochi" } } };
  const throughApp: ExecutionContext = { ...ada, channel: "mcp", delegation: app };
  const ask = (caller: ExecutionContext, key: string) => requests.ask(caller, { kind: "confirmation", key, route: [[{ kind: "person", id: ada.actor.id }]] });
  const own = await ask(agent, "agent-confirmation");
  const other = await ask(throughApp, "app-confirmation");

  async function checkVisibility(state: "waiting" | "approved") {
    assert.deepEqual((await requests.list(agent, {})).map((request) => request.id), [own.id]);
    assert.deepEqual(await requests.list(agent, { role: "decider" }), []);
    assert.equal((await requests.get(agent, own.id)).state, state);
    assert.equal(await requests.concerns(agent, own.id), true);
    assert.equal((await refusal(requests.get(agent, other.id))).code, "not_found");
    assert.equal(await requests.concerns(agent, other.id), false);
    assert.deepEqual((await requests.list(throughApp, {})).map((request) => request.id), [other.id]);
    assert.deepEqual((await requests.list(ada, {})).map((request) => request.id).sort(), [own.id, other.id].sort());
    assert.equal((await requests.get(ada, other.id)).state, state);
  }

  await checkVisibility("waiting");
  assert.deepEqual((await requests.list(ada, { role: "decider" })).map((request) => request.id).sort(), [own.id, other.id].sort());
  await requests.decide(ada, own.id, "approve");
  await requests.decide(ada, other.id, "approve");
  await checkVisibility("approved");
});

test("an app or a task's credential decides nothing, and sees and takes back only what it asked itself", async () => {
  const { requests } = setup();
  const other = { client: "other", name: "Other", grant: "g9" };
  const asked = (await requests.askAccess(person("ada", "member", { delegation: app }), { type: "drive.file", id: "sales/q3" }, "edit"))!;
  const mine = (await requests.askAccess(person("ada"), { type: "drive.file", id: "sales/q4" }, "edit"))!;
  // Grace manages the drive; through an app, or a task's credential, she is no decider and sees nothing of it.
  for (const delegation of [app, { ...app, task: "t1" }]) {
    const grace = person("grace", "member", { delegation });
    assert.deepEqual(await requests.list(grace, { role: "decider" }), []);
    assert.equal((await refusal(requests.get(grace, asked.id))).code, "not_found");
    assert.equal(await requests.concerns(grace, asked.id), false, "nor do its events reach her app");
  }
  assert.equal(await requests.concerns(person("grace"), asked.id), true);
  // Ada's other app sees neither her own request nor her first app's, and takes neither back.
  const otherApp = person("ada", "member", { delegation: other });
  assert.deepEqual(await requests.list(otherApp, { role: "asker" }), []);
  for (const id of [asked.id, mine.id]) {
    assert.equal(await requests.concerns(otherApp, id), false);
    assert.equal((await refusal(requests.cancel(otherApp, id))).code, "not_found");
  }
  // The app that asked follows it and takes it back; Ada herself sees both.
  const viaApp = person("ada", "member", { delegation: app });
  assert.deepEqual((await requests.list(viaApp, { role: "asker" })).map((request) => request.id), [asked.id]);
  assert.equal((await refusal(requests.cancel(viaApp, mine.id))).code, "not_found");
  assert.equal((await requests.cancel(viaApp, asked.id)).state, "cancelled");
  assert.deepEqual((await requests.list(person("ada"), { role: "asker" })).map((request) => request.id).sort(), [asked.id, mine.id].sort());
});

test("a list keeps the caller's own requests before it counts them, so that others' do not crowd them out", async () => {
  const { requests, pass } = setup();
  const viaApp = person("ada", "member", { delegation: app });
  const theApps = (await requests.askAccess(viaApp, { type: "drive.file", id: "sales/a" }, "edit"))!;
  // Ada then asks more herself, in the page: newer, and none of them the app's.
  for (const id of ["sales/b", "sales/c", "sales/d", "sales/e"]) { pass(1); await requests.askAccess(person("ada"), { type: "drive.file", id }, "edit"); }
  assert.deepEqual((await requests.list(viaApp, { role: "asker", limit: 2 })).map((request) => request.id), [theApps.id]);
  assert.equal((await requests.list(person("ada"), { role: "asker", limit: 2 })).length, 2, "the limit still holds");
});

test("nobody decides their own request for access or exception, except where they are the organization's one person", async () => {
  for (const alone of [false, true]) {
    let clock = 1_000_000;
    const requests = createRequests({ repository: memoryRequests(), now: () => clock, administrators: async () => ["root", "rae"], alone: async () => alone });
    requests.registerAccess({ type: "drive.file", route: async () => ({ route: [[{ kind: "person", id: "owen" }]] }), approve: async () => {} });
    const root = person("root", "admin");
    // An administrator's own request for access reaches the administrators once its owner did not answer.
    const access = (await requests.askAccess(root, { type: "drive.file", id: "q" }, "edit"))!;
    clock += 7 * DAY_MS;
    await requests.sweep();
    // An exception the rule names its asker for.
    const definition = { id: "mail.message.send", description: "Sends a mail." };
    const act = { capability: definition.id, input: { to: ["chen@example.com"] }, targets: [] };
    const forbids = { decision: "forbidden" as const, rule: { key: "data.leaves", level: "organization" }, because: "Quote data stays inside.", exception: { administrator: "root" } };
    const exception = (await requests.confirmation(person("root", "admin", { delegation: app }), definition, act, forbids, { make: true }))!;
    for (const [request, resolution] of [[access, "ask_resource_owner"], [exception, "ask_admin"]] as const) {
      const seen = await requests.get(root, request.id);
      assert.equal(seen.mayDecide, alone);
      assert.equal((await requests.list(root, { role: "decider" })).some((entry) => entry.id === request.id), alone);
      if (alone) {
        assert.equal((await requests.decide(root, request.id, "approve")).state, "approved", "the one person decides what they asked");
        continue;
      }
      const refused = await refusal(requests.decide(root, request.id, "approve"));
      assert.deepEqual([refused.code, (refused.detail as { resolution: string }).resolution], ["forbidden", resolution]);
      assert.equal((await requests.get(root, request.id)).state, "waiting");
    }
    // Another administrator decides the access; the exception is the named administrator's alone.
    if (!alone) assert.equal((await requests.decide(person("rae", "admin"), access.id, "approve")).state, "approved");
  }
});

test("a confirmation is bound to what its capability resolved the act to do, not to its input alone (AGP-031)", async () => {
  const { requests, published } = setup();
  const definition = { id: "mail.draft.send", description: "Sends a draft." };
  const asks = { decision: "ask" as const, rule: { key: "external", level: "default" }, because: "It reaches outside the workspace." };
  const ada = person("ada", "member", { delegation: app });
  const act = (to: string[]) => ({ capability: definition.id, input: { mailbox: "m1", draft: "d1" }, targets: [], resolved: { shown: { recipients: to }, bound: { text: "digest" } } });
  const first = (await requests.confirmation(ada, definition, act(["chen@example.com"]), asks, { make: true }))!;
  assert.deepEqual(first.shown, { recipients: ["chen@example.com"] }, "what the draft holds is shown, not its id");
  assert.equal((await requests.confirmation(ada, definition, act(["chen@example.com"]), asks, { make: true }))!.id, first.id);
  // The draft gained a recipient while it waited: what it showed would no longer happen, so it is taken back.
  const wider = (await requests.confirmation(ada, definition, act(["chen@example.com", "li@example.com"]), asks, { make: true }))!;
  assert.notEqual(wider.id, first.id);
  assert.equal((await requests.get(person("ada"), first.id)).state, "cancelled");
  assert.ok(published.includes("cancelled"));
  await requests.decide(person("ada"), wider.id, "approve");
  // Approved for those two, it answers for those two only.
  assert.equal((await requests.confirmation(ada, definition, act(["chen@example.com", "li@example.com"]), asks, { make: false }))!.id, wider.id);
  assert.equal(await requests.confirmation(ada, definition, act(["chen@example.com", "evil@example.com"]), asks, { make: false }), undefined);
  // What cannot be resolved now is answered only by a confirmation whose act ran: an unused one lets nothing through.
  assert.equal(await requests.confirmation(ada, definition, act([]), asks, { make: true, unresolved: true }), undefined);
  assert.equal(await requests.used(wider.id), true);
  assert.equal((await requests.confirmation(ada, definition, act([]), asks, { make: true, unresolved: true }))!.id, wider.id);
});

test("whoever asked takes a request back, and nobody else does", async () => {
  const { requests, published } = setup();
  const asked = (await requests.askAccess(person("ada"), { type: "drive.file", id: "sales/q2" }, "read"))!;
  assert.equal((await refusal(requests.cancel(person("grace"), asked.id))).code, "forbidden");
  assert.equal((await requests.cancel(person("ada"), asked.id)).state, "cancelled");
  assert.equal((await requests.cancel(person("ada"), asked.id)).state, "cancelled");
  assert.equal((await refusal(requests.decide(person("grace"), asked.id, "approve"))).code, "not_found");
  assert.deepEqual(published, ["created", "cancelled"]);
});

test("a task whose step waits for a request goes on when it is approved, and fails with the reason when it is declined or lapses (AGP-031)", async () => {
  let clock = 1_000_000;
  const tasks = createTasks({ repository: memoryTasks(), now: () => clock, asked: (id) => requests.standing(id) });
  const requests = createRequests({ repository: memoryRequests(), now: () => clock, tasks });
  requests.registerAccess({ type: "drive.file", route: async () => ({ route: [[{ kind: "person", id: "grace" }]] }), approve: async (request) => { open.add(request.resource!.id); } });
  tasks.defineQueue({ name: "work", concurrency: 2, timeoutMs: 1000, maxWaiting: 9, maxWaitingPerOrganization: 9, organizationShare: 2 });
  const open = new Set<string>();
  let runs = 0;
  tasks.define({ kind: "test.file.process", queue: "work", description: "Works on a file it may have to ask for.", async run({ id }: { id: string }, { context }) {
    if (!open.has(id)) throw refusalWith((await requests.askAccess(context, { type: "drive.file", id }, "edit"))!, "ask_resource_owner", "You may not edit it.");
    return ++runs;
  } });
  const turn = async () => { await tasks.tick(); await tasks.idle(); };
  const start = async (id: string) => (await tasks.enqueue("test.file.process", { id }, person("ada"))).id;
  const [approved, declined, lapses] = [await start("a"), await start("b"), await start("c")];
  await turn();
  await turn();
  const waiting = await Promise.all([approved, declined, lapses].map((id) => tasks.get(id)));
  assert.deepEqual(waiting.map((task) => task?.state), ["waiting", "waiting", "waiting"]);
  const asked = await requests.list(person("grace"), { role: "decider" });
  assert.deepEqual(asked.map((request) => request.task).sort(), [approved, declined, lapses].sort());
  const of = (task: string) => asked.find((request) => request.task === task)!.id;
  assert.equal(waiting[0]?.waitingFor, `A decision on request ${of(approved)}.`);
  assert.deepEqual((waiting[0]?.error?.detail as { request: { id: string; state: string } }).request.state, "waiting");
  // Nothing happens while nobody decides.
  clock += 60_000;
  await turn();
  assert.equal(runs, 0);

  await requests.decide(person("grace"), of(approved), "approve");
  await requests.decide(person("grace"), of(declined), "decline", "Not this one");
  await turn();
  await turn();
  const done = await tasks.get(approved);
  assert.deepEqual([done?.state, done?.output, runs], ["done", 1, 1]);
  const refused = await tasks.get(declined);
  assert.deepEqual([refused?.state, refused?.error?.code, refused?.error?.message], ["failed", "forbidden", `Request ${of(declined)} was declined: Not this one`]);
  assert.equal((await tasks.get(lapses))?.state, "waiting");

  clock += 7 * DAY_MS;
  // The request has one more stage, the administrators': the task wakes by itself, finds it waiting and waits on.
  assert.deepEqual(await requests.sweep(), { escalated: 1, lapsed: 0 });
  clock += 120_000;
  await turn();
  assert.equal((await tasks.get(lapses))?.state, "waiting");
  clock += 7 * DAY_MS;
  assert.deepEqual(await requests.sweep(), { escalated: 0, lapsed: 1 });
  await turn();
  const lapsed = await tasks.get(lapses);
  assert.deepEqual([lapsed?.state, lapsed?.error?.message], ["failed", `Request ${of(lapses)} lapsed: nobody decided it within its life.`]);
  assert.equal(runs, 1);
});

test("an act asked about under an appointment goes to whom its role says, and is withdrawn with the reason when it can no longer happen (AX1)", async () => {
  const { requests, news, published } = setup();
  requests.registerManagers({ type: "chat.conversation", managedBy: async (context) => ["grace", "hedy"].includes(context.actor.id) ? ["space-1"] : [], people: async () => ["grace", "hedy"] });
  const definition = { id: "chat.message.post", description: "Posts a message." };
  const act = { capability: definition.id, input: { conversation: "space-1", text: "Hello" }, targets: [] };
  const asks = { decision: "ask" as const, rule: { key: "workspace.agentAppointment", level: "appointment" }, because: "The agent asks a manager." };
  const agent = person("ada", "member", { actor: { id: "ada", name: "ada", kind: "person", agent: { id: "agent-ada", name: "Mochi" } } });
  const deciders = [[{ kind: "managers" as const, type: "chat.conversation", id: "space-1" }]];
  const asked = (await requests.confirmation(agent, definition, act, asks, { make: true, under: "d1", deciders }))!;
  assert.deepEqual([asked.route, asked.key.startsWith("appointment:")], [[["managers:chat.conversation:space-1"]], true]);
  // The same act asked by the agent's own rules, or under another appointment, is another asking.
  const own = (await requests.confirmation(agent, definition, act, { ...asks, rule: { key: "copilot.agentAppChat", level: "default" } }, { make: true }))!;
  const other = (await requests.confirmation(agent, definition, act, asks, { make: true, under: "d2", deciders }))!;
  assert.deepEqual([own.id === asked.id, other.id === asked.id, own.route], [false, false, [["person:ada"]]]);
  news.length = 0;
  // The appointment ended: the request is taken back, whoever it waited on is told with the reason, and it cannot be approved.
  const withdrawn = (await requests.withdraw("default", asked.id, "The agent's appointment to this space was stopped."))!;
  assert.deepEqual([withdrawn.state, withdrawn.reason, published.at(-1)], ["cancelled", "The agent's appointment to this space was stopped.", "cancelled"]);
  assert.deepEqual(news.map((entry) => [entry.what, entry.recipients.sort()]), [["cancelled", ["ada", "grace", "hedy"]]]);
  assert.equal((await refusal(requests.decide(person("grace"), asked.id, "approve"))).code, "not_found", "it is gone for those it waited on");
  assert.deepEqual((await requests.list(person("grace"), { role: "decider" })).map((request) => request.id), [other.id], "the managers see it gone");
  assert.match(refusalWith(withdrawn, "approve_yourself", "").message, /was taken back: The agent's appointment to this space was stopped\./);
  // Only a waiting request of the organization is withdrawn, once.
  assert.equal(await requests.withdraw("default", asked.id, "Again."), undefined);
  assert.equal(await requests.withdraw("other", other.id, "Not ours."), undefined);
  assert.equal(await requests.withdraw("default", "none", "Nothing."), undefined);
  assert.equal(news.length, 1);
});

test("multi-approver access requests require N distinct approvers, block duplicate votes, and honor escalateToAdministrators: false", async () => {
  let clock = 2_000_000;
  const published: string[] = [];
  const news: RequestNews[] = [];
  const approvalsExecuted: string[] = [];
  const requests = createRequests({
    repository: memoryRequests(),
    now: () => clock,
    administrators: async () => ["root"],
    events: { publish: async (_context, type) => { published.push(type.split(".")[2]); return undefined as never; } },
  });
  requests.listen(async (entry) => { news.push(entry); });
  requests.registerAccess({
    type: "drive.file",
    async route(_context, resource) {
      return {
        name: "Board Policy",
        payload: { role: "viewer" },
        route: [[{ kind: "person", id: "grace" }, { kind: "person", id: "hedy" }, { kind: "person", id: "ivan" }]],
        requiredApprovals: resource.id === "quorum-3" ? 3 : 2,
        escalateToAdministrators: false,
      };
    },
    async approve(request, decider) {
      approvalsExecuted.push(`${request.id}:${decider.actor.id}`);
    },
  });

  const asked = (await requests.askAccess(person("ada"), { type: "drive.file", id: "quorum-2" }, "read"))!;
  assert.equal(asked.requiredApprovals, 2);
  assert.deepEqual(asked.approvals, []);
  assert.deepEqual(asked.route, [["person:grace", "person:hedy", "person:ivan"]], "administrators stage is omitted when escalateToAdministrators is false");
  assert.deepEqual(published, ["created"]);

  // Approver 1 (Grace) approves: stays waiting at 1/2, accessProvider.approve NOT called yet.
  clock += 100;
  const first = await requests.decide(person("grace"), asked.id, "approve", "Looks good");
  assert.equal(first.state, "waiting");
  assert.equal(first.requiredApprovals, 2);
  assert.equal(first.approvals?.length, 1);
  assert.deepEqual(first.approvals?.[0], { id: "grace", name: "grace", at: 2_000_100, reason: "Looks good" });
  assert.equal(first.mayDecide, false, "approver who already voted may not decide again");
  assert.deepEqual(approvalsExecuted, []);
  assert.deepEqual(published, ["created"], "partial approval does not emit terminal approved event");
  assert.deepEqual(news.map((n) => n.what), ["asked"]);

  // Grace's pending decider queue excludes the request she already approved; Hedy still sees it.
  assert.deepEqual((await requests.list(person("grace"), { role: "decider", states: ["waiting"] })).map((r) => r.id), []);
  assert.deepEqual((await requests.list(person("hedy"), { role: "decider", states: ["waiting"] })).map((r) => r.id), [asked.id]);
  assert.equal((await requests.get(person("hedy"), asked.id)).mayDecide, true);
  assert.equal((await requests.get(person("grace"), asked.id)).mayDecide, false);

  // Grace trying to approve a second time is rejected with conflict.
  assert.equal((await refusal(requests.decide(person("grace"), asked.id, "approve"))).code, "conflict");
  assert.deepEqual(approvalsExecuted, []);

  // Approver 2 (Hedy) approves: reaches 2/2, executes approve ONCE, transitions to approved.
  clock += 200;
  const second = await requests.decide(person("hedy"), asked.id, "approve");
  assert.equal(second.state, "approved");
  assert.equal(second.requiredApprovals, 2);
  assert.equal(second.approvals?.length, 2);
  assert.deepEqual(second.approvals?.map((v) => v.id), ["grace", "hedy"]);
  assert.deepEqual(second.decidedBy, { id: "hedy", name: "hedy" });
  assert.deepEqual(approvalsExecuted, [`${asked.id}:hedy`]);
  assert.deepEqual(published, ["created", "approved"]);
  assert.deepEqual(news.map((n) => n.what), ["asked", "approved"]);
  // Grace can still view the completed request she helped approve.
  assert.equal((await requests.get(person("grace"), asked.id)).state, "approved");
  // Ivan can no longer approve once quorum is complete.
  assert.equal((await refusal(requests.decide(person("ivan"), asked.id, "approve"))).code, "not_found");
});

test("multi-approver 3-of-3 quorum supports decision handlers and fails closed on any decline", async () => {
  let clock = 3_000_000;
  const handlerCalls: string[] = [];
  const requests = createRequests({ repository: memoryRequests(), now: () => clock });
  requests.registerDecisionHandler?.({
    capability: "drive.publish.request",
    async decide(request, decider, decision) {
      handlerCalls.push(`${request.id}:${decider.actor.id}:${decision}`);
    },
  });

  // Invalid requiredApprovals values are rejected.
  for (const invalid of [0, -1, 21, 1.5]) {
    assert.equal(
      (await refusal(requests.ask(person("ada"), {
        kind: "confirmation", key: `bad-${invalid}`, route: [[{ kind: "person", id: "grace" }]], requiredApprovals: invalid,
      }))).code,
      "invalid_input",
    );
  }

  // Case A: 3-approver request reaches 3/3 -> handler called ONCE on final approval.
  const pubOk = await requests.ask(person("ada"), {
    kind: "confirmation",
    key: "publish-ok",
    capability: "drive.publish.request",
    route: [[{ kind: "person", id: "grace" }, { kind: "person", id: "hedy" }, { kind: "person", id: "ivan" }]],
    requiredApprovals: 3,
    escalateToAdministrators: false,
  });
  clock += 10;
  assert.equal((await requests.decide(person("grace"), pubOk.id, "approve")).state, "waiting");
  assert.deepEqual(handlerCalls, []);
  clock += 10;
  const afterTwo = await requests.decide(person("hedy"), pubOk.id, "approve");
  assert.equal(afterTwo.state, "waiting");
  assert.equal(afterTwo.approvals?.length, 2);
  assert.deepEqual(handlerCalls, []);
  clock += 10;
  const afterThree = await requests.decide(person("ivan"), pubOk.id, "approve");
  assert.equal(afterThree.state, "approved");
  assert.deepEqual(afterThree.approvals?.map((v) => v.id), ["grace", "hedy", "ivan"]);
  assert.deepEqual(handlerCalls, [`${pubOk.id}:ivan:approve`]);

  // Case B: 3-approver request declined after 1 partial approval -> immediately declined, approve never called.
  const pubDecline = await requests.ask(person("ada"), {
    kind: "confirmation",
    key: "publish-decline",
    capability: "drive.publish.request",
    route: [[{ kind: "person", id: "grace" }, { kind: "person", id: "hedy" }, { kind: "person", id: "ivan" }]],
    requiredApprovals: 3,
    escalateToAdministrators: false,
  });
  clock += 10;
  assert.equal((await requests.decide(person("grace"), pubDecline.id, "approve")).state, "waiting");
  clock += 10;
  const declined = await requests.decide(person("hedy"), pubDecline.id, "decline", "Missing sign-off section");
  assert.equal(declined.state, "declined");
  assert.equal(declined.reason, "Missing sign-off section");
  assert.equal(declined.approvals?.length, 1);
  assert.deepEqual(handlerCalls, [`${pubOk.id}:ivan:approve`, `${pubDecline.id}:hedy:decline`]);
  assert.equal((await refusal(requests.decide(person("ivan"), pubDecline.id, "approve"))).code, "not_found");
});
