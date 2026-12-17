import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, type TestContext } from "node:test";
import { authorizationDetailType, type AuthorizationDetail } from "@open-workspace/core/grant";
import { copilotScenario } from "./copilot-testing.ts";
import { accountsServer, almostNothing, turnOnWithDefaults, type Headers } from "./testing.ts";

/*
 * The Workspace Agent's identity and rules (WA1) through the server's ways in, over HTTP and MCP, on SQLite and
 * PostgreSQL: WAT-01, WAT-05, WAT-09 and WAT-22 to WAT-27 of docs/requirements-workspace-agent.md, as far as the server
 * holds them; what a person sees of them is tests/workspace-agent.spec.ts. The model is the stand-in of tests/support.
 */

const KEY = "stub-key-for-tests";
const root = fileURLToPath(new URL("../../../", import.meta.url));
let stub: { port: number; url: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [join(root, "tests/support/model-stub.mjs")], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});
after(() => stub.stop());
beforeEach(() => fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" }));
const script = (responses: object[]) =>
  fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "gpt-4.1", responses }) });
interface Asked { path: string; tools: string[]; messages: { role: string; content: unknown }[] }
const asked = async () => ((await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json()) as Asked[]).filter((request) => request.path === "/v1/chat/completions");

/** The workspace's English names for agents (decision 0043); the Chinese ones are told by their script. */
const english = ["Mochi", "Pixel", "Nova", "Atlas", "Juniper", "Echo", "Orbit", "Sage", "Biscuit", "Comet", "Kiwi", "Tofu"];
const chinese = /^[\u4e00-\u9fff]+$/;
const MODULES = "files,drive,office,admin,organization,authorization,localization,models,modelsfixture,copilot";
const readPolicy: AuthorizationDetail = { type: authorizationDetailType, actions: ["read"], resource: { kind: "copilot.policy" } };
interface Rule { key: string; value: string | boolean; level: string; groups?: string[]; locked?: { level: string; reason: string }; own?: string | boolean; version: number; overridden?: boolean; choices: { value: string | boolean; available: boolean; reason?: string }[] }
interface Explained { decision: string; rule: { key: string; value: string; level: string; groups?: string[]; locked?: { level: string; reason: string } }; because: string; installed: boolean; effect: string; rules: { key: string; decision: string }[] }
interface Run { state: string; answer: string; error?: string; ask?: { id: string; question: string; capability: string }; steps: { capability: string; outcome: string; reason?: string }[] }

async function workspace(context: TestContext, db: Record<string, string>, variables: Record<string, string> = {}) {
  const server = await accountsServer(context, { ...db, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_MODULES: MODULES, ...variables });
  const { capability, database, mcp } = server;
  await database.accounts.addAdministrator("ada@example.com", Date.now());
  const ada = await server.person("ada", "owner");
  await database.accounts.claimAdministrator("ada@example.com", "ada");
  /** A call that must succeed, answering its body. */
  const ok = async <T = Record<string, unknown>>(id: string, input: object, who: Headers): Promise<T> => {
    const answer = await capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  /** A tool over MCP, answering its value and whether it was an error. */
  const tool = async <T = Record<string, unknown>>(name: string, args: object, headers: Headers) => {
    const result = (await mcp("tools/call", { name, arguments: args }, headers)).body.result as { isError?: boolean; structuredContent?: unknown; content: { text: string }[] };
    let value: unknown = result.structuredContent;
    if (value === undefined) { try { value = JSON.parse(result.content[0].text); } catch { value = result.content[0].text; } }
    return { value: value as T, isError: result.isError };
  };
  const made = await ok<{ id: string }>("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: KEY }, ada);
  await ok("models.connection.test", { id: made.id }, ada);
  await ok("models.default.set", { kind: "chat", model: { connection: made.id, model: "gpt-4.1" } }, ada);
  // A default is only proposed (decision 0054): Copilot is turned on with it.
  await turnOnWithDefaults((id, input) => capability(id, input, ada));
  const until = async (run: string, who: Headers, done: (view: Run) => boolean) => {
    for (let tries = 0; tries < 400; tries++) {
      const view = (await ok<{ run: Run }>("copilot.run.read", { id: run }, who)).run;
      if (done(view)) return view;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail(`run ${run} did not get there`);
  };
  const ended = (view: Run) => ["done", "failed", "cancelled"].includes(view.state);
  const rule = async (key: string, who: Headers) => (await ok<Rule[]>("copilot.policy.get", {}, who)).find((entry) => entry.key === key)!;
  const setting = (key: string, value: unknown, expectedVersion: number, extra: object = {}) => ok("admin.setting.change", { key, value, expectedVersion, ...extra }, ada);
  return { ...server, ada, ok, tool, until, ended, rule, setting };
}

copilotScenario("My agents only shows the signed-in person's face and pauses only their own same-named agent", async (context, db) => {
  const { ada, person, ok } = await workspace(context, db);
  const grace = await person("grace", "member");
  const configure = async (who: Headers, shape: string) => {
    const current = await ok<{ version: number }>("copilot.agent.get", {}, who);
    const face = { shape, color: "#14b3a5", eyes: "#202124" };
    return ok<{ id: string; face: typeof face }>("copilot.agent.update", { name: "Juniper", face, expectedVersion: current.version }, who);
  };
  const list = async (who: Headers) => (await ok<{ agents: { kind: string; id: string; face?: object; state: string }[] }>("identity.agent.list", {}, who))
    .agents.filter(agent => agent.kind === "inside").map(agent => [agent.id, agent.face, agent.state]);
  const first = await configure(ada, "book"), second = await configure(grace, "bunny");
  assert.notEqual(first.id, second.id);
  assert.deepEqual(await list(ada), [[first.id, first.face, "active"]]);
  assert.deepEqual(await list(grace), [[second.id, second.face, "active"]]);
  await ok("identity.agent.pause", {}, grace);
  assert.deepEqual(await list(ada), [[first.id, first.face, "active"]]);
  assert.deepEqual(await list(grace), [[second.id, second.face, "paused"]]);
});

copilotScenario("each person is offered an agent of their own with a name from their language's list, a persona and a face; Ada renames it Mochi and changes its face within the set, and Copilot answers as Mochi (WAT-01, WAT-26)", async (context, db) => {
  const server = await workspace(context, db);
  const { ok, tool, ada, capability, database, app } = server;
  const bob = await server.person("bob", "member");
  // A member goes by a name on the organization's list: it is never offered to an agent.
  await database.accounts.putUser({ id: "kiwi", name: "Kiwi Chen", email: "kiwi@example.com" }, Date.now(), true);
  await database.organization.putMember("default", "kiwi", "member", "active", "test", Date.now());
  await ok("localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: 0 } } }, bob);

  type Agent = { id: string; name: string; label: string; persona: string; face: { shape: string; color: string; eyes: string }; firstFace: object; state: string; version: number };
  const savedPicture = async ({ shape, color, eyes }: Agent["face"]) => {
    // A completed profile save already has a PNG, before a browser or notification asks for it.
    const png = await readFile(join(server.data, "agent-faces", `v1-${shape}-${color.slice(1)}-${eyes.slice(1)}-idle.png`));
    const url = `/workspace-api/agent-faces/v1/${shape}/${color.slice(1)}/${eyes.slice(1)}/idle.png`;
    const response = await server.server.app.inject({ method: "GET", url });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.rawPayload, png);
    return png;
  };
  const first = await ok<Agent>("copilot.agent.get", {}, ada);
  const original = await savedPicture(first.face);
  assert.ok(english.includes(first.name), first.name);
  assert.equal(first.label, `${first.name} · ada's agent`);
  assert.deepEqual([first.face, first.state, first.version], [first.firstFace, "active", 1]);
  assert.match(first.face.color, /^#[0-9a-f]{6}$/);
  assert.equal(first.persona, "cheerful");
  // The same agent on the next read: it was made once.
  assert.equal((await ok<Agent>("copilot.agent.get", {}, ada)).id, first.id);
  const bobs = await ok<Agent>("copilot.agent.get", {}, bob);
  assert.match(bobs.name, chinese, `Bob reads Chinese: ${bobs.name}`);
  assert.notEqual(bobs.id, first.id);
  assert.deepEqual(bobs.face, bobs.firstFace, "Bob's agent has a face of its own, picked from its id");

  // The organization's own list, which a member's name never comes from.
  await server.setting("copilot.agentNames", ["Kiwi", "Tofu"], 0);
  const grace = await server.person("grace", "member");
  assert.equal((await ok<Agent>("copilot.agent.get", {}, grace)).name, "Tofu");

  // Ada names it Mochi, gives it another persona and another face, draws again and resets; a member's name is refused.
  assert.equal((await capability("copilot.agent.update", { name: "Kiwi", expectedVersion: 1 }, ada)).status, 409);
  const named = await ok<Agent>("copilot.agent.update", { name: "Mochi", persona: "calm", face: { shape: "ghost", color: "#9334E6", eyes: "#ffffff" }, expectedVersion: 1 }, ada);
  assert.notDeepEqual(await savedPicture(named.face), original);
  assert.deepEqual([named.name, named.label, named.persona, named.face, named.version], ["Mochi", "Mochi · ada's agent", "calm", { shape: "ghost", color: "#9334e6", eyes: "#ffffff" }, 2]);
  const drawn = await ok<Agent>("copilot.agent.update", { face: { shape: "rocket", color: "#00897b", eyes: "#202124" }, expectedVersion: 2 }, ada);
  assert.equal(drawn.face.shape, "rocket");
  assert.deepEqual((await ok<Agent>("copilot.agent.update", { face: drawn.firstFace, expectedVersion: 3 }, ada)).face, first.firstFace);
  // No upload and no face from elsewhere: only a shape of the set with two colors is taken.
  assert.equal((await capability("copilot.agent.update", { picture: "data:image/png;base64,AAAA", expectedVersion: 4 }, ada)).status, 400);
  assert.equal((await capability("copilot.agent.update", { face: { shape: "dragon", color: "#000000", eyes: "#ffffff" }, expectedVersion: 4 }, ada)).status, 400);
  assert.equal((await capability("copilot.agent.update", { name: "Late", expectedVersion: 2 }, ada)).status, 409, "a change read at an older version is refused");

  // Copilot answers as Mochi, for Ada, with Mochi's persona.
  await script([{ text: "Hello, I am Mochi." }]);
  const started = await ok<{ id: string }>("copilot.run.start", { prompt: "Who are you?" }, ada);
  assert.equal((await server.until(started.id, ada, server.ended)).answer, "Hello, I am Mochi.");
  const system = String((await asked()).at(-1)!.messages[0].content);
  assert.match(system, /^You are Mochi, ada's Workspace Agent/);
  assert.match(system, /Calm: steady and reassuring/);

  // The same over MCP, by an assistant Ada uses.
  const other = await app("Bob's agent reader", ada, { items: [{ type: authorizationDetailType, actions: ["read"], resource: { kind: "copilot.agent", id: bobs.id } }] });
  const denied = await tool<{ detail: { resolution: string } }>("copilot_agent_get", {}, other.headers);
  assert.deepEqual([denied.isError, denied.value.detail.resolution], [true, "approve_yourself"]);
  const resource = { kind: "copilot.agent", id: first.id };
  const assistant = await app("Ada's assistant", ada, { items: [
    { type: authorizationDetailType, actions: ["read"], resource },
    { type: authorizationDetailType, actions: ["edit"], resource },
  ] });
  const read = await tool<Agent>("copilot_agent_get", {}, assistant.headers);
  assert.deepEqual([read.value.name, read.value.version], ["Mochi", 4]);
  const renamed = await tool<Agent>("copilot_agent_update", { name: "Mochi Two", expectedVersion: 4 }, assistant.headers);
  assert.equal(renamed.isError, undefined, JSON.stringify(renamed.value));
  assert.equal(renamed.value.label, "Mochi Two · ada's agent");
  assert.equal((await tool("copilot_agent_update", { name: "Kiwi Chen", expectedVersion: 5 }, assistant.headers)).isError, true);

  // The face's still twin, drawn on the server by Open Bot Avatar for where nothing moves (decision 0061, point 5):
  // over HTTP and MCP, named by the agent's label, in a state and a mood, from the agent's face or a face given.
  type Still = { face: { shape: string; color: string; eyes: string }; state: string; mood: string; label: string; svg: string };
  const kept = (await ok<Agent>("copilot.agent.get", {}, ada)).face;
  const still = await ok<Still>("copilot.agent.face", { state: "waiting", mood: "happy", size: 48 }, ada);
  assert.deepEqual([still.face, still.state, still.mood, still.label], [kept, "waiting", "happy", "Mochi Two · ada's agent"]);
  assert.match(still.svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 100 100" width="48" height="48" role="img" aria-label="Mochi Two · ada&#39;s agent"/);
  assert.match(still.svg, new RegExp(`fill="${kept.color}"`), "drawn in the agent's body color");
  assert.doesNotMatch(still.svg, /<script|<foreignObject|\son[a-z]+=|xlink:href="(?!#)/i, "a still holds no script and no outside link");
  assert.equal((await ok<Still>("copilot.agent.face", { state: "waiting", mood: "happy", size: 48 }, ada)).svg, still.svg, "the same face, state and mood give the same SVG");
  const given = await tool<Still>("copilot_agent_face", { face: { shape: "chat-bubble", color: "#1F7CF2", eyes: "#ffffff" } }, assistant.headers);
  assert.deepEqual([given.isError, given.value.face, given.value.state], [undefined, { shape: "chat-bubble", color: "#1f7cf2", eyes: "#ffffff" }, "idle"]);
  assert.match(given.value.svg, /fill="#1f7cf2"/);
  assert.equal((await ok<Agent>("copilot.agent.get", {}, ada)).version, 5, "drawing a face given keeps nothing");
  assert.equal((await capability("copilot.agent.face", { face: { shape: "dragon", color: "#000000", eyes: "#ffffff" } }, ada)).status, 400);

  // Each change is an event.
  const events = (await ok<{ type: string; data: { changed?: string[] } }[]>("admin.event.list", { limit: 100 }, ada)).filter((event) => event.type.startsWith("copilot.agent."));
  assert.equal(events.filter((event) => event.type === "copilot.agent.created").length, 3);
  // Ada's agent was first given a name drawn at random from the list, which is Mochi one time in twelve: then naming it
  // Mochi changes only its persona and its face.
  const namedChange = first.name === "Mochi" ? "persona,face" : "name,persona,face";
  assert.deepEqual(events.filter((event) => event.type === "copilot.agent.changed").map((event) => event.data.changed!.join(",")).sort(), ["face", "face", "name", namedChange].sort());
  // Administrators see every agent with its state; a member does not.
  const agents = await ok<Agent[]>("copilot.agent.list", {}, ada);
  assert.deepEqual(agents.map((agent) => agent.label).sort(), ["Mochi Two · ada's agent", `${bobs.name} · bob's agent`, "Tofu · grace's agent"].sort());
  assert.equal((await capability("copilot.agent.list", {}, bob)).status, 403);
});

copilotScenario("the administrator fixes the organization at Suggest: Ada's choice shows as overridden with the reason, and her agent proposes every change (WAT-05)", async (context, db) => {
  const server = await workspace(context, db);
  const { ok, ada, tool, app } = server;
  const bob = await server.person("bob", "member");
  // Bob chooses For me and others; the person's default is For me.
  assert.deepEqual([(await server.rule("copilot.agentAutonomy", bob)).value, (await server.rule("copilot.agentAutonomy", bob)).level], ["forMe", "default"]);
  const chose = await ok<Rule>("copilot.policy.update", { key: "copilot.agentAutonomy", value: "forMeAndOthers", expectedVersion: 0 }, bob);
  assert.deepEqual([chose.value, chose.level, chose.own], ["forMeAndOthers", "person", "forMeAndOthers"]);
  const sheet = (await ok<{ id: string }>("office.document.create", { kind: "sheet", name: "Plan", rows: [["Task"]] }, bob)).id;

  await server.setting("copilot.agentAutonomy", "suggest", 0, { lock: "Agents propose everything during the pilot." });
  const overridden = await server.rule("copilot.agentAutonomy", bob);
  assert.deepEqual([overridden.value, overridden.level, overridden.own, overridden.overridden, overridden.locked], ["suggest", "organization", "forMeAndOthers", true, { level: "organization", reason: "Agents propose everything during the pilot." }]);
  assert.deepEqual(overridden.choices.filter((choice) => choice.available).map((choice) => choice.value), ["suggest"]);
  assert.match(overridden.choices.find((choice) => choice.value === "forMe")!.reason!, /^Locked by the organization: Agents propose everything/);
  assert.equal((await server.capability("copilot.policy.update", { key: "copilot.agentAutonomy", value: "forMe", expectedVersion: 1 }, bob)).status, 403);

  // A change now waits for Bob, with the rule that asks.
  const explained = await ok<Explained>("copilot.policy.explain", { capability: "office.sheet.write" }, bob);
  assert.deepEqual([explained.decision, explained.rule.key, explained.rule.level], ["ask", "copilot.agentAutonomy", "organization"]);
  await script([
    { toolCalls: [{ name: "find_workspace_tools", arguments: { query: "office.sheet.write" } }] },
    { toolCalls: [{ name: "office_sheet_write", arguments: { id: sheet, cell: "A2", rows: [["Write the plan"]] } }] },
    { text: "I proposed it." },
  ]);
  const started = await ok<{ id: string }>("copilot.run.start", { prompt: "Add a task." }, bob);
  const waiting = await server.until(started.id, bob, view => view.state === "waiting" || server.ended(view));
  assert.ok((await asked()).some(request => request.tools.includes("office_sheet_write")), "the workspace catalog offered the spreadsheet write");
  assert.equal(waiting.state, "waiting", JSON.stringify(waiting.steps));
  assert.equal(waiting.ask!.capability, "office.sheet.write");
  assert.match(waiting.ask!.question, /^May .+ · bob's agent call office\.sheet\.write\? The agent asks first: copilot\.agentAutonomy is suggest, set by the organization\./);
  await ok("workspace.request.decide", { id: waiting.ask!.id, decision: "decline" }, bob);
  assert.equal((await server.until(started.id, bob, server.ended)).steps[0].outcome, "declined");
  assert.deepEqual((await ok<{ values: unknown[][] }>("office.sheet.read", { id: sheet, range: "A2" }, bob)).values, [[null]]);
  // Reading is still done directly.
  assert.equal((await ok<Explained>("copilot.policy.explain", { capability: "office.sheet.read" }, bob)).decision, "allowed");
  // A program sees the same over MCP.
  const assistant = await app("Bob's assistant", bob, { items: [readPolicy] });
  const rules = await tool<Rule[]>("copilot_policy_get", {}, assistant.headers);
  assert.equal(rules.value.find((entry) => entry.key === "copilot.agentAutonomy")!.overridden, true);
  void ada;
});

copilotScenario("Ada is removed from the organization: her agent is suspended at once, its question lapses, and nothing is done for it any more (WAT-09)", async (context, db) => {
  const server = await workspace(context, db);
  const { ok, ada, capability } = server;
  const bob = await server.person("bob", "member");
  const agent = await ok<{ id: string; label: string }>("copilot.agent.get", {}, bob);
  await script([{ toolCalls: [{ name: "modelsfixture_text_summarize", arguments: { text: "Quarterly numbers." } }] }, { text: "Never reached." }]);
  const started = await ok<{ id: string }>("copilot.run.start", { prompt: "Summarize the numbers." }, bob);
  const waiting = await server.until(started.id, bob, (view) => view.state === "waiting");
  assert.ok(waiting.ask);

  await ok("organization.member.remove", { userId: "bob" }, ada);
  // The run that waited for Bob ends at once, and what it asked lapses unanswered.
  let run: { state: string; error?: string; steps: { outcome: string }[] } | undefined;
  for (let tries = 0; tries < 200; tries++) {
    run = await server.database.copilot.run("default", started.id);
    if (run && ["cancelled", "failed", "done"].includes(run.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(run!.state, "cancelled");
  assert.match(run!.error ?? "", /suspended/);
  assert.notEqual(run!.steps[0].outcome, "done");
  // Administrators see the agent suspended; Bob can no longer reach it.
  const listed = await ok<{ id: string; state: string }[]>("copilot.agent.list", {}, ada);
  assert.deepEqual(listed.find((entry) => entry.id === agent.id)?.state, "suspended");
  assert.notEqual((await capability("copilot.agent.get", {}, bob)).status, 200);
  // Only one model call was made: the summary was never asked for again.
  assert.equal((await asked()).length, 1);
});

copilotScenario("four levels, the strictest winning: the deployment forbids outside mail, the organization asks before deleting, Sales forbids posting in Chat while Projects allows it (WAT-22, WAT-23, WAT-25)", async (context, db) => {
  const server = await workspace(context, db, { WORKSPACE_COPILOT_AGENT_OUTSIDE_MAIL: "forbidden" });
  const { ok, ada, capability } = server;
  const member = await server.person("member", "member");
  const grace = await server.person("grace", "member");
  const group = async (name: string) => (await ok<{ id: string }>("organization.group.save", { name }, ada)).id;
  const sales = await group("Sales");
  const projects = await group("Projects");
  for (const id of [sales, projects]) await ok("organization.group.add", { id, kind: "user", member: "member" }, ada);

  // The organization asks before deleting; IT sets Sales to forbid posting while Projects allows it.
  await server.setting("copilot.agentDestructiveActions", "ask", 0, { lock: "Deleting is always asked." });
  await ok("admin.setting.change", { groupId: sales, key: "copilot.agentSpeaksChat", value: "forbidden", expectedVersion: 0 }, ada);
  await ok("admin.setting.change", { groupId: projects, key: "copilot.agentSpeaksChat", value: "allowed", expectedVersion: 0 }, ada);
  // Non-admins cannot change group policy exceptions, nor unlock what the organization locked.
  assert.notEqual((await capability("admin.setting.change", { groupId: projects, key: "copilot.agentSpeaksChat", value: "forbidden", expectedVersion: 1 }, grace)).status, 200);
  assert.notEqual((await capability("admin.setting.change", { groupId: sales, key: "copilot.agentDestructiveActions", value: "allowed", expectedVersion: 0 }, grace)).status, 200);

  const chat = await server.rule("copilot.agentSpeaksChat", member);
  assert.deepEqual([chat.value, chat.level, chat.groups], ["forbidden", "group", [sales]]);
  const deleting = await server.rule("copilot.agentDestructiveActions", member);
  assert.deepEqual([deleting.value, deleting.level, deleting.locked?.level], ["ask", "organization", "organization"]);
  const mail = await server.rule("copilot.agentOutsideMail", member);
  assert.deepEqual([mail.value, mail.level], ["forbidden", "deployment"]);

  // The agent posts in no channel, deletes nothing without asking, and sends no outside mail.
  const posting = await ok<Explained>("copilot.policy.explain", { capability: "chat.message.send" }, member);
  assert.deepEqual([posting.decision, posting.rule.key, posting.rule.level, posting.rule.groups], ["forbidden", "copilot.agentSpeaksChat", "group", [sales]]);
  const trashing = await ok<Explained>("copilot.policy.explain", { capability: "copilot.session.remove" }, member);
  assert.deepEqual([trashing.decision, trashing.effect], ["ask", "destructive"]);
  // WAT-23: the person asks before anything that leaves the workspace, at once; outside mail is not offered, with why.
  const leaving = await ok<Rule>("copilot.policy.update", { key: "copilot.agentExternalActions", value: "ask", expectedVersion: 0 }, member);
  assert.deepEqual([leaving.value, leaving.level], ["ask", "person"]);
  const offered = await server.rule("copilot.agentOutsideMail", member);
  assert.deepEqual(offered.choices.map((choice) => [choice.value, choice.available, choice.reason]),
    [["forbidden", true, undefined], ["ask", false, "The deployment forbids it."], ["allowed", false, "The deployment forbids it."]]);
  assert.equal((await capability("copilot.policy.update", { key: "copilot.agentOutsideMail", value: "allowed", expectedVersion: 0 }, member)).status, 403);
  // Nothing a person sets loosens a group's rule: Projects' allowance does not lift Sales's ban.
  assert.equal((await capability("copilot.policy.update", { key: "copilot.agentSpeaksChat", value: "allowed", expectedVersion: 0 }, member)).status, 403);

  // The other members of Sales and Projects keep what the deployment and the organization set, and nothing of Sales's.
  // Under For me, speaking for its person affects others, so it is asked first; nothing forbids it.
  assert.deepEqual((await ok<Explained>("copilot.policy.explain", { capability: "chat.message.send" }, grace)).rule.key, "copilot.agentAutonomy");
  assert.equal((await ok<Explained>("copilot.policy.explain", { capability: "mail.message.reply" }, grace)).decision, "forbidden");
});

copilotScenario("a program asks over MCP which deployment rule forbids outside mail (WAT-27)", async (context, db) => {
  const server = await workspace(context, db, { WORKSPACE_COPILOT_AGENT_OUTSIDE_MAIL: "forbidden" });
  const member = await server.person("member", "member");
  const assistant = await server.app("The member's assistant", member, { items: [readPolicy] });
  const sending = await server.tool<Explained>("copilot_policy_explain", { capability: "mail.message.send" }, assistant.headers);
  assert.equal(sending.isError, undefined, JSON.stringify(sending.value));
  assert.deepEqual([sending.value.installed, sending.value.effect, sending.value.decision, sending.value.rule.key, sending.value.rule.level],
    [false, "external", "forbidden", "copilot.agentOutsideMail", "deployment"]);
});

copilotScenario("a program asks over MCP what Ada's agent may do with mail.message.send: ask first, with the level and the setting it comes from (WAT-27)", async (context, db) => {
  const server = await workspace(context, db);
  const { ok, tool, app } = server;
  await server.setting("copilot.agentSpeaksMail", "ask", 0);
  const input = { capability: "mail.message.send" };
  assert.equal((await ok<Explained>("copilot.policy.explain", input, server.ada)).rule.key, "copilot.agentSpeaksMail");
  assert.equal((await server.capability("copilot.policy.explain", { capability: "not a capability" }, server.ada)).status, 400);
  const assistant = await app("Ada's assistant", server.ada, { items: [readPolicy] });
  const answer = await tool<Explained>("copilot_policy_explain", input, assistant.headers);
  assert.equal(answer.isError, undefined, JSON.stringify(answer.value));
  assert.deepEqual([answer.value.installed, answer.value.effect, answer.value.decision, answer.value.rule.key, answer.value.rule.value, answer.value.rule.level],
    [false, "external", "ask", "copilot.agentSpeaksMail", "ask", "organization"]);
  assert.match(answer.value.because, /^The agent asks its person first: copilot\.agentSpeaksMail is ask, set by the organization\.$/);
  // Every rule that applies is listed with what it says.
  assert.deepEqual(answer.value.rules.map((entry) => `${entry.key} ${entry.decision}`), [
    "copilot.agentAppMail allowed", "copilot.agentExternalActions ask", "copilot.agentSpeaksMail ask", "copilot.agentOutsideMail ask", "copilot.agentAutonomy ask",
  ]);
});

copilotScenario("an administrator forbids writing to Drive in the middle of a run: the next write is refused with the rule and the level, the run goes on, and the audit names both (WAT-24, WSA-065)", async (context, db) => {
  const server = await workspace(context, db);
  const { ok, ada } = server;
  const bob = await server.person("bob", "member");
  const sheet = (await ok<{ id: string }>("office.document.create", { kind: "sheet", name: "Totals", rows: [["Month", "Total"]] }, bob)).id;
  const agent = await ok<{ id: string; label: string }>("copilot.agent.get", {}, bob);
  // Compare both delegations before any policy changes, on the same person's sheet.
  const app = await server.app("Bob's sheet assistant", bob, almostNothing);
  const write = { id: sheet, cell: "A2", rows: [["January", 1]] };
  const outside = await server.capability("office.sheet.write", write, app.headers);
  assert.deepEqual([outside.status, outside.body.detail], [403, { resolution: "approve_yourself", act: "edit" }]);
  const program = await server.tool<{ detail: { resolution: string; act: string } }>("office_sheet_write", write, app.headers);
  assert.equal(program.isError, true);
  assert.deepEqual(program.value.detail, outside.body.detail);
  // The run writes once, then asks the person before a call that leaves the workspace, then writes again.
  await script([
    { toolCalls: [{ name: "office_sheet_write", arguments: write }] },
    { toolCalls: [{ name: "modelsfixture_text_summarize", arguments: { text: "January." } }] },
    // The summary is a model call of its own.
    { text: "January is in." },
    { toolCalls: [{ name: "office_sheet_write", arguments: { id: sheet, cell: "A3", rows: [["February", 2]] } }] },
    { toolCalls: [{ name: "office_sheet_read", arguments: { id: sheet, range: "A1:B3" } }] },
    { text: "I could write January only." },
  ]);
  const started = await ok<{ id: string }>("copilot.run.start", { prompt: "Fill in the totals." }, bob);
  const waiting = await server.until(started.id, bob, (view) => view.state === "waiting");
  assert.equal(waiting.steps[0].outcome, "done");
  // While the run waits, the organization makes Drive read only for agents.
  await server.setting("copilot.agentAppDrive", "read", 0);
  await ok("workspace.request.decide", { id: waiting.ask!.id, decision: "approve" }, bob);
  const run = await server.until(started.id, bob, server.ended);
  assert.deepEqual(run.steps.map((step) => [step.capability, step.outcome]),
    [["office.sheet.write", "done"], ["modelsfixture.text.summarize", "done"], ["office.sheet.write", "refused"], ["office.sheet.read", "done"]]);
  // A sheet is a Drive file: Drive's rule holds for it, at the gate, before the call is made.
  assert.match(run.steps[2].reason!, /copilot\.agentAppDrive is read, set by the organization/);
  assert.deepEqual((await ok<{ values: unknown[][] }>("office.sheet.read", { id: sheet, range: "A2:A3" }, bob)).values, [["January"], [null]]);
  // The audit names the person and their agent, the run, and the refusal.
  const audit = await ok<{ actor: { id: string; agent?: { id: string; name: string } }; outcome: string; correlationId?: string; operation?: { rule?: object } }[]>("admin.audit.list", { capability: "office.sheet.write" }, ada);
  const outsideAudit = audit.filter(record => !record.actor.agent);
  assert.deepEqual(outsideAudit.map(record => [record.actor.id, record.outcome]), [["bob", "forbidden"], ["bob", "forbidden"]]);
  const insideAudit = audit.filter(record => record.correlationId === `copilot.run:${started.id}`);
  assert.deepEqual(insideAudit.map((record) => [record.actor.id, record.actor.agent?.id, record.outcome, record.correlationId, record.operation?.rule]).reverse(), [
    ["bob", agent.id, "done", `copilot.run:${started.id}`, undefined],
    ["bob", agent.id, "forbidden", `copilot.run:${started.id}`, { key: "copilot.agentAppDrive", level: "organization", decision: "forbidden" }],
  ]);
  assert.equal(insideAudit[0].actor.agent?.name, agent.label);
  // Behind the gate, the authorization service holds the agent to the same rule wherever a module asks it.
  const explainedWrite = await ok<Explained>("copilot.policy.explain", { capability: "drive.folder.create" }, bob);
  assert.deepEqual([explainedWrite.decision, explainedWrite.rule.key], ["forbidden", "copilot.agentAppDrive"]);
  // An app turned off altogether is refused at the gate, with the rule and the level, and the audit says so.
  await server.setting("copilot.agentAppOffice", "off", 0);
  await script([{ toolCalls: [{ name: "office_sheet_read", arguments: { id: sheet, range: "A1" } }] }, { text: "I may not open sheets." }]);
  const second = await ok<{ id: string }>("copilot.run.start", { prompt: "Read A1." }, bob);
  const refused = await server.until(second.id, bob, server.ended);
  assert.equal(refused.steps[0].outcome, "refused");
  assert.match(refused.steps[0].reason!, /copilot\.agentAppOffice is off, set by the organization/);
  const gate = await ok<{ outcome: string; operation?: { rule?: { key: string; level: string } } }[]>("admin.audit.list", { capability: "office.sheet.read" }, ada);
  assert.deepEqual(gate[0].operation?.rule, { key: "copilot.agentAppOffice", level: "organization", decision: "forbidden" });
  // The person themselves is not held to their agent's rules.
  assert.equal((await server.capability("office.sheet.write", { id: sheet, cell: "A3", rows: [["February", 2]] }, bob)).status, 200);
});
