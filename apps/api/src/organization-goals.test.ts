import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { FlowDecision, FlowDiscover, FlowDocument, FlowFunction, FlowRunView } from "@open-workspace/automation-server/flows";
import { CHAT_REPOSITORY, type ChatRepository } from "@open-workspace/chat-server/repository";
import { firstFace, type AgentFace } from "@open-workspace/core/agent-face";
import { fileRef } from "@open-workspace/core/files";
import type { KnowledgeAnswer, KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { KNOWLEDGE_REPOSITORY, type KnowledgeRepository } from "@open-workspace/knowledge-server/repository";
import type { AuditRecord } from "@open-workspace/server-core/audit";
import { DOCUMENTS, type Documents } from "@open-workspace/server-core/documents";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServer, bearer, turnOnWithDefaults, type Headers } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": an employee addresses one signed message to the organization agent for review", async t => {
  const { createHomeserver } = await import(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url).href);
  const key = "internal-announcement-test-key";
  const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat", serverName: "chat.test" });
  const port = await matrix.listen(0);
  t.after(() => matrix.close());
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  let chat!: ChatRepository, documents!: Documents, knowledge!: KnowledgeRepository;
  const observer: ServerModule = {
    manifest: { id: "answerobserver", version: "0.1.0", platform: PLATFORM_API, testing: true, requires: [CHAT_REPOSITORY, DOCUMENTS, KNOWLEDGE_REPOSITORY] },
    start(_host, services) {
      chat = services.get(CHAT_REPOSITORY);
      documents = services.get(DOCUMENTS);
      knowledge = services.get(KNOWLEDGE_REPOSITORY);
      return {};
    },
  };
  const site = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "organization,authorization,admin,localization,files,drive,office,exchange,knowledge,calendar,todos,chat,notifications,automation,models,copilot,answerobserver",
    WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + port, WORKSPACE_CHAT_MATRIX_JWT_KEY: key, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}) }, [...installed, observer]).finally(() => { if (pg) t.after(() => pg.stop()); });
  const admin = await site.person("ada", "owner"), reviewer = await site.person("bob", "member"), colleague = await site.person("carol", "member");
  const ok = async (id: string, input: object, who: Headers = admin) => {
    const out = await site.capability(id, input, who);
    assert.equal(out.status, 200, id + ": " + JSON.stringify(out.body));
    return out.body;
  };
  const { account, credential } = await ok("identity.serviceaccount.create", { name: "Atlas", responsible: "bob", purpose: "Post reviewed announcements" });
  const room = await ok("chat.conversation.create", { kind: "space", name: "All hands", people: ["bob", "carol"] });
  const other = await ok("chat.conversation.create", { kind: "space", name: "Other space", people: ["bob", "carol"] });
  const grant = { account: account.id, conversation: room.id, enabled: true };
  assert.equal((await site.capability("chat.announcement.publisher", grant, colleague)).status, 403);
  await ok("chat.announcement.publisher", grant);
  const signedIn = await site.token({ grant_type: "client_credentials", client_id: account.id, client_secret: credential.secret });
  assert.equal(signedIn.status, 200);
  const service = bearer(signedIn.body.access_token);
  const personal = await ok("drive.folder.create", { name: "Private colleague folder" }, colleague);
  for (const [id, args] of [
    ["drive.file.read", { id: personal.id }],
    ["chat.message.list", { conversation: room.id }],
    ["chat.message.send", { conversation: room.id, text: "Direct publication is unavailable" }],
  ] as const) assert.ok([403, 404].includes((await site.capability(id, args, service)).status), id);
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  let releaseSlot!: () => void;
  const hold = new Promise<void>(resolve => { releaseSlot = resolve; });
  let occupyingSlot = false;
  const occupied = "Keep this synthetic writer slot busy.";
  const withdrawn = "This queued goal must never reach the provider.";
  const inFlight = "Lodestar deadline while the file is shared?";
  let messageWait = "";
  let reading = false;
  let finishReading!: () => void;
  let heldAnswer = Promise.resolve();
  const model = await startModelStub({ async onChat(prompt: string) {
    if (prompt.includes(occupied)) { occupyingSlot = true; await hold; }
    if (prompt.includes(inFlight) || messageWait && prompt.includes(messageWait)) { reading = true; await heldAnswer; }
  } });
  t.after(() => model.close());
  await site.database.accounts.addAdministrator("ada@example.com", Date.now());
  await site.database.accounts.claimAdministrator("ada@example.com", "ada");
  const connection = await ok("models.connection.create", { preset: "openai-compatible", name: "Organization writer", limits: { concurrency: 1, timeoutMs: 20_000 }, address: model.url, key: model.key });
  assert.equal((await ok("models.connection.test", { id: connection.id })).ok, true);
  await ok("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
  assert.deepEqual(await turnOnWithDefaults((id, args) => site.capability(id, args, admin), ["automation.aiSteps"]), ["automation.aiSteps"]);
  const { templates }: FlowDiscover = await ok("automation.template.list", {});
  const template = templates.find(template => template.id === "addressed-announcement")?.definition;
  assert.ok(template);
  function definition(space: string) {
    const def: FlowDocument = structuredClone(template!);
    const review = def.do[1].announcement;
    assert.ok("call" in review);
    review.with = { ...review.with, conversation: space };
    return def;
  }
  const create = async (def: FlowDocument) => ok("automation.flow.create", { definition: def });
  const enabled = async (id: string, revision: number) => ok("automation.flow.turnon", { id, revision, serviceAccount: account.id, taskOwner: "bob" });
  const unrelated = "The other person privately wrote cobalt-13894.";
  await ok("chat.message.send", { conversation: room.id, text: unrelated });
  const malformed = definition(room.id);
  malformed.do.push(structuredClone(malformed.do[0]));
  const general = await create(malformed);
  assert.notEqual((await site.capability("automation.flow.turnon", { id: general.id, revision: general.draftRevision, serviceAccount: account.id }, admin)).status, 200);
  const flow = await create(definition(room.id));
  assert.notEqual((await site.capability("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision }, admin)).status, 200);
  await enabled(flow.id, flow.draftRevision);
  const offers = async (conversation = room.id) => (await ok("chat.conversation.get", { conversation }, colleague)).mentionableOrganizationAgents as { id: string; name: string; face: AgentFace }[];
  const [agent] = await offers();
  assert.equal(agent?.name, "Atlas");
  assert.notEqual(agent.id, account.id);
  assert.deepEqual(await offers(other.id), []);
  const home = async (who = colleague) => (await ok("chat.agent.home", {}, who)).spaces;
  const profile = { face: { shape: "mug", color: "#f2384b", eyes: "#202124" }, persona: "precise", homeSpace: room.id };
  const change = { id: account.id, expectedVersion: account.version, agentProfile: profile };
  assert.deepEqual(agent.face, firstFace(account.id));
  assert.deepEqual(await home(), []);
  assert.equal((await site.capability("identity.serviceaccount.update", change, colleague)).status, 403);
  assert.notEqual((await site.capability("identity.serviceaccount.update", { ...change, agentProfile: { ...profile, persona: "approve automatically" } }, admin)).status, 200);
  const saved = await ok("identity.serviceaccount.update", change);
  assert.deepEqual(saved.agentProfile, profile);
  assert.equal((await site.capability("identity.serviceaccount.update", change, admin)).status, 409);
  assert.deepEqual((await offers())[0].face, profile.face);
  assert.deepEqual(await home(), [{ conversation: room.id, space: room.name, address: agent.id, name: account.name, face: profile.face }]);
  const homeTool = (await site.mcp("tools/call", { name: "chat_agent_home", arguments: {} }, colleague)).body.result;
  assert.notEqual(homeTool.isError, true);
  assert.deepEqual(JSON.parse(homeTool.content[0].text).spaces, await home());
  const outsider = await site.person("dana", "member");
  assert.deepEqual(await home(outsider), []);
  const serviceHome = await site.capability("chat.agent.home", {}, service);
  assert.equal(serviceHome.status, 200);
  assert.deepEqual(serviceHome.body.spaces, []);
  await t.test("the space agent cites shared files and a repeated question respects revocation", async t => {
    await turnOnWithDefaults((id, args) => site.capability(id, args, admin), ["knowledge.answers"]);
    const subject = { kind: "user", id: account.id };
    const doc = async (name: string, text: string) => (await ok("office.document.create", { kind: "doc", name, text })).id as string;
    const shared = await doc("Weekly brief", "Lodestar reports are due Friday.");
    // One restricted file occupies a full page of higher-ranked matches. It is readable by the service alone.
    const hidden = await doc("Private notes", Array(100).fill("Lodestar Lodestar Lodestar private notes say Wednesday.").join("\n"));
    const elsewhere = await doc("Other room", "Lodestar in the other room says Monday.");
    for (const file of [shared, hidden, elsewhere]) await ok("drive.access.grant", { id: file, subject, role: "viewer" });
    await ok("chat.file.grant", { conversation: room.id, files: [shared], to: "conversation", role: "viewer" });
    await ok("chat.file.grant", { conversation: other.id, files: [elsewhere], to: "conversation", role: "viewer" });
    await ok("chat.message.send", { conversation: room.id, text: "Weekly attachments", files: [shared, hidden] });
    await ok("chat.message.send", { conversation: other.id, text: "Other room attachment", files: [elsewhere] });
    const until = Date.now() + 30_000;
    const ranked = () => site.database.knowledge.search({ workspace: "default", words: ["lodestar"], module: "drive",
      resources: [fileRef("default", shared), fileRef("default", hidden)], limit: 101 });
    while ((await ranked()).length < 101) {
      assert.ok(Date.now() < until, "the files should reach the index"); await wait(60);
    }
    assert.deepEqual((await ranked()).map(hit => hit.passage.resource.id), [...Array(100).fill(hidden), shared]);
    const question = { conversation: room.id, address: agent.id, question: "Lodestar?" };
    assert.notEqual((await site.capability("chat.agent.ask", { ...question, conversation: other.id }, colleague)).status, 200);
    assert.notEqual((await site.capability("chat.agent.ask", question, service)).status, 200);
    const phrases = async () => JSON.stringify(await (await fetch(`http://127.0.0.1:${model.port}/stub/requests`)).json());
    await t.test("shared source search uses the same current audience over HTTP and MCP without calling a model", async () => {
      const before = await phrases();
      const page = await ok("chat.agent.sources", question, colleague);
      assert.deepEqual(page.passages.map((p: { resource: { id: string } }) => p.resource.id), [shared]);
      const reply = (await site.mcp("tools/call", { name: "chat_agent_sources", arguments: question }, colleague)).body.result;
      assert.deepEqual(JSON.parse(reply.content[0].text), page);
      assert.equal(await phrases(), before);
      assert.notEqual((await site.capability("chat.agent.sources", { ...question, conversation: other.id }, colleague)).status, 200);
    });
    await t.test("removing a member while their source lookup runs withdraws the result", async t => {
      const rank = knowledge.search.bind(knowledge);
      let reportRanked!: () => void, continueLookup!: () => void;
      const ranked = new Promise<void>(resolve => { reportRanked = resolve; });
      const resume = new Promise<void>(resolve => { continueLookup = resolve; });
      t.mock.method(knowledge, "search", async (...args: Parameters<typeof rank>) => {
        const rows = await rank(...args);
        reportRanked();
        await resume;
        return rows;
      });
      const lookup = site.capability("chat.agent.sources", question, colleague);
      await ranked;
      try { await ok("chat.member.remove", { conversation: room.id, user: "carol" }); }
      finally { continueLookup(); }
      const response = await lookup;
      assert.ok(response.status !== 200 || response.body.passages.length === 0);
      assert.ok(!JSON.stringify(response.body).includes("Lodestar reports are due Friday."));
      await ok("chat.member.add", { conversation: room.id, people: ["carol"], history: { mode: "all" } });
    });
    await t.test("an unmatched question skips roster and Drive checks", async t => {
      const members = t.mock.method(chat, "members");
      const access = t.mock.method(documents, "allowed");
      const before = await phrases();
      assert.deepEqual(await ok("chat.agent.ask", { ...question, question: "Quasarunmatched?" }, colleague), { found: false, sources: [] });
      assert.deepEqual({ rosters: members.mock.callCount(), fileChecks: access.mock.callCount() }, { rosters: 0, fileChecks: 0 });
      assert.equal(await phrases(), before);
    });
    const scripted = await fetch(`http://127.0.0.1:${model.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-4.1", responses: [{ text: JSON.stringify({ found: true, answer: "Friday.", used: [1] }) }] }) });
    assert.ok(scripted.ok);
    await t.test("rank past a full page of inaccessible matches with one roster per check", async t => {
      const rosters = t.mock.method(chat, "members");
      const access = t.mock.method(documents, "allowed");
      const search = t.mock.method(knowledge, "search");
      const answer: KnowledgeAnswer = await ok("chat.agent.ask", question, colleague);
      assert.deepEqual([answer.answer, answer.sources.map(source => [source.resource.id, source.anchor.kind])], ["Friday.", [[shared, "paragraph"]]]);
      assert.deepEqual(search.mock.calls.map(call => Boolean(call.arguments[0].after)), [false, true]);
      assert.equal(rosters.mock.callCount(), 3, "ranking, sending to the provider and returning the answer");
      const checked = access.mock.calls.filter(call => call.arguments[1] === hidden).map(call => call.arguments[0].user);
      assert.ok(checked.length);
      assert.equal(checked.length, new Set(checked).size, "the inaccessible file is checked at most once per member despite its 100 passages");
    });
    const before = await phrases();
    assert.ok(before.includes("Lodestar reports are due Friday."));
    assert.ok(before.includes("Precise: exact and brief"));
    for (const privateText of ["private notes say Wednesday", "other room says Monday"]) assert.ok(!before.includes(privateText));
    await ok("drive.access.revoke", { id: shared, subject });
    const reply = (await site.mcp("tools/call", { name: "chat_agent_ask", arguments: question }, colleague)).body.result;
    assert.notEqual(reply.isError, true, JSON.stringify(reply));
    assert.deepEqual(JSON.parse(reply.content[0].text), { found: false, sources: [] });
    await ok("drive.access.grant", { id: shared, subject, role: "viewer" });
    await ok("drive.access.revoke", { id: shared, subject: { kind: "chat.conversation", id: room.id } });
    assert.deepEqual(await ok("chat.agent.ask", question, colleague), { found: false, sources: [] });
    assert.equal(await phrases(), before, "the model received no passages after either revocation");
    await ok("chat.file.grant", { conversation: room.id, files: [shared], to: "conversation", role: "viewer" });
    const queuedQuestion = "Lodestar deadline queued for the space?";
    for (const losesAccess of [subject, { kind: "chat.conversation", id: room.id }]) {
      reading = false;
      heldAnswer = new Promise(resolve => { finishReading = resolve; });
      const pending = site.capability("chat.agent.ask", { ...question, question: inFlight }, colleague);
      let queued: ReturnType<typeof site.capability> | undefined;
      try {
        const untilRead = Date.now() + 5000;
        while (!reading && Date.now() < untilRead) await wait(25);
        assert.ok(reading, "the shared passage reached the provider");
        if (losesAccess.kind === "chat.conversation") {
          queued = site.capability("chat.agent.ask", { ...question, question: queuedQuestion }, colleague);
          const waiting = () => site.database.work.tasks.list({ workspace: "default", queue: "models." + connection.id, states: ["queued"], limit: 1 });
          const untilQueued = Date.now() + 5000;
          while (!(await waiting()).length && Date.now() < untilQueued) await wait(25);
          assert.ok((await waiting()).length, "the second question has selected passages and is waiting for a model slot");
        }
        await ok("drive.access.revoke", { id: shared, subject: losesAccess });
      } finally { finishReading(); }
      assert.notEqual((await pending).status, 200, "an answer cannot return passages the service or the audience lost");
      if (queued) {
        assert.notEqual((await queued).status, 200);
        assert.ok(!(await phrases()).includes(queuedQuestion), "the queued question was refused before sending passages");
      } else await ok("drive.access.grant", { id: shared, subject, role: "viewer" });
    }
  });
  await t.test("the space manager can share cited messages within the current audience's common history", async () => {
    const word = "Micaquartz";
    const question = { conversation: room.id, address: agent.id, question: word };
    const member = await site.person("eli", "member");
    const started = await ok("chat.message.send", { conversation: room.id, text: "Review milestones" });
    const message = await ok("chat.message.send", { conversation: room.id, thread: started.id, text: word + " ships Tuesday." });
    const dm = await ok("chat.conversation.create", { kind: "direct", people: ["carol"] });
    const secret = await ok("chat.message.send", { conversation: dm.id, text: word + " private DM is crimson." });
    await ok("chat.message.send", { conversation: other.id, text: word + " other team is amber." });
    const waitForText = async (id: string, text: string) => {
      const end = Date.now() + 10_000;
      while (!(await ok("knowledge.search", { query: word, module: "chat" }, colleague)).passages.some((p: KnowledgeAnswer["sources"][number]) => p.resource.id === id && p.text === text)) {
        assert.ok(Date.now() < end, "the worker should index the current message revision"); await wait(40);
      }
    };
    await waitForText(message.id, message.text);
    await waitForText(secret.id, secret.text);
    const privateTask = await ok("todos.item.create", { title: word + " private pricing is violet" }, colleague);
    assert.ok((await ok("knowledge.search", { query: word, module: "todos" }, colleague)).passages.some((p: KnowledgeAnswer["sources"][number]) => p.resource.id === privateTask.id));
    const opt = (agentMessageAnswers: boolean) => ({ conversation: room.id, settings: { agentMessageAnswers } });
    const empty = { found: false, sources: [] };
    const ask = (who = colleague) => ok("chat.agent.ask", question, who);
    assert.deepEqual(await ask(), empty);
    assert.equal((await site.capability("chat.conversation.update", opt(true), colleague)).status, 403);
    await ok("chat.conversation.update", opt(true));
    const shared = await ok("chat.agent.sources", question, colleague);
    assert.deepEqual(shared.passages.map((p: KnowledgeAnswer["sources"][number]) => p.resource.id), [message.id]);
    async function reply() {
      const request = await fetch(`http://127.0.0.1:${model.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-4.1", responses: [{ text: JSON.stringify({ found: true, answer: "The cited message.", used: [1] }) }] }) });
      assert.equal(request.status, 200);
    }
    await reply();
    const tool = (await site.mcp("tools/call", { name: "chat_agent_ask", arguments: question }, colleague)).body.result;
    assert.notEqual(tool.isError, true);
    const cited: KnowledgeAnswer = JSON.parse(tool.content[0].text);
    assert.deepEqual(cited.sources.map(p => [p.resource.id, p.anchor, p.text]), [[message.id, { kind: "message", conversation: room.id, thread: started.id }, message.text]]);
    assert.equal((await ok("chat.message.get", { conversation: room.id, message: message.id }, colleague)).text, cited.sources[0].text);
    const prompts = JSON.stringify(await (await fetch(`http://127.0.0.1:${model.port}/stub/requests`)).json());
    for (const hidden of [secret.text, privateTask.title, word + " other team is amber."]) assert.ok(!prompts.includes(hidden), hidden);
    assert.notEqual((await site.capability("chat.message.list", { conversation: room.id }, service)).status, 200);
    assert.notEqual((await site.capability("chat.agent.ask", { ...question, conversation: dm.id }, colleague)).status, 200);
    assert.notEqual((await site.capability("chat.agent.ask", question, member)).status, 200);

    const whileAnswering = async (change: () => Promise<unknown>) => {
      reading = false;
      await reply();
      messageWait = word + " during update";
      heldAnswer = new Promise(resolve => { finishReading = resolve; });
      const pending = site.capability("chat.agent.ask", { ...question, question: messageWait }, colleague);
      try {
        const end = Date.now() + 10_000;
        while (!reading && Date.now() < end) await wait(20);
        assert.ok(reading, "the selected message should have reached the provider");
        await change();
      } finally { finishReading(); messageWait = ""; }
      assert.notEqual((await pending).status, 200, "a stale reply must not reach the employee");
    };
    await whileAnswering(() => ok("chat.member.add", { conversation: room.id, people: ["eli"], history: { mode: "none" } }));
    assert.deepEqual(await ask(), empty, "a new member cannot expose earlier history through someone else's question");
    assert.deepEqual(await ask(member), empty);
    await ok("chat.member.remove", { conversation: room.id, user: "eli" });
    await whileAnswering(() => ok("chat.conversation.update", opt(false)));
    assert.deepEqual(await ask(), empty);
    await ok("chat.conversation.update", opt(true));
    const updated = word + " ships Wednesday.";
    await whileAnswering(() => ok("chat.message.edit", { conversation: room.id, message: message.id, text: updated }));
    await waitForText(message.id, updated);
    await reply();
    const latest: KnowledgeAnswer = await ask();
    assert.equal(latest.sources[0].text, updated);
    assert.notEqual(latest.sources[0].revision, cited.sources[0].revision);
    await whileAnswering(() => ok("chat.message.remove", { conversation: room.id, message: message.id }));
    assert.deepEqual(await ask(), empty);
    assert.notEqual((await site.capability("knowledge.passage.get", { id: cited.sources[0].id }, colleague)).status, 200);
    // A personal assistant uses the employee's own authorized Knowledge capability. Only participants get this DM.
    const personal = { question: "crimson", module: "chat" };
    await reply();
    const privateAnswer: KnowledgeAnswer = await ok("knowledge.answer", personal, colleague);
    assert.deepEqual(privateAnswer.sources.map(p => [p.resource.id, p.anchor]), [[secret.id, { kind: "message", conversation: dm.id }]]);
    assert.deepEqual(await ok("knowledge.answer", personal, reviewer), empty);
    await ok("chat.conversation.update", opt(false));
  });
  const goal = "Please summarize the private project brief in Drive.";
  const draft = "I can only read your addressed message. Please paste the information you want summarized.";
  const script = await fetch(model.url.replace(/\/v1\/?$/, "") + "/stub/script", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-4.1", responses: Array.from({ length: 6 }, () => ({ text: JSON.stringify({ text: draft }) })) }) });
  assert.ok(script.ok);
  const selected = (id: string, conversation = room.id, address = agent.id) => ({ id, conversation, text: "@Atlas " + goal, mentions: [
    { ref: { kind: "organizationAgent", id: address, resource: { workspace: "default", type: "chat.conversation", id: conversation } }, start: 0, length: 6 },
  ] });
  const manual = { id: flow.id, mode: "live", input: { goal } };
  for (const who of [colleague, admin]) assert.notEqual((await site.capability("automation.flow.run", manual, who)).status, 200);
  const mcp = (await site.mcp("tools/call", { name: "automation_flow_run", arguments: manual }, admin)).body;
  assert.ok(mcp.error || mcp.result.isError);
  await ok("chat.message.send", { conversation: room.id, text: "@Atlas This is ordinary text." }, colleague);
  assert.notEqual((await site.capability("chat.message.send", selected("wrong-space", other.id), colleague)).status, 200);
  const program = await site.app("Carol's assistant", colleague, "read write");
  const delegated = await site.capability("chat.message.send", selected("delegated-goal"), program.headers);
  if (await site.confirm(delegated.body, colleague)) assert.notEqual((await site.capability("chat.message.send", selected("delegated-goal"), program.headers)).status, 200);
  else assert.notEqual(delegated.status, 200);
  const runs = async (): Promise<FlowRunView[]> => ok("automation.run.list", { flow: flow.id, format: "document" });
  const messages = async () => (await ok("chat.message.list", { conversation: room.id }, colleague)).messages.filter((m: { sender: { organizationAgent?: boolean } }) => m.sender.organizationAgent);
  async function review() {
    const end = Date.now() + 20_000;
    do {
      const list: FlowDecision[] = await ok("automation.decision.list", {}, reviewer);
      const next = list.find(entry => entry.flow === flow.id && entry.state === "pending");
      if (next) return next;
      const failed = (await runs()).find(run => run.state === "failed");
      if (failed) assert.fail(JSON.stringify(await ok("automation.run.get", { id: failed.id })));
      await wait(50);
    } while (Date.now() < end);
    assert.fail("The addressed goal did not reach the responsible reviewer.");
  }
  async function ended(id: string) {
    const until = Date.now() + 20_000;
    do {
      const run: FlowRunView = await ok("automation.run.get", { id });
      if (["done", "failed", "cancelled"].includes(run.state)) return run;
      await wait(50);
    } while (Date.now() < until);
    assert.fail("The addressed goal did not finish.");
  }
  await t.test("a service account's search and organization Flow respect source permissions", async t => {
    const query = { query: "Canopyprobe", module: "drive", ranking: "keyword" };
    const team = await ok("drive.drive.create", { name: "Program research" });
    await ok("drive.drive.member.add", { id: team.id, userId: account.id, role: "viewer" });
    const shared = await ok("office.document.create", { kind: "doc", folder: team.id, name: "Shared report", text: "Canopyprobe shared observations." });
    const privateFile = await ok("office.document.create", { kind: "doc", name: "Private report", text: "Canopyprobe private observations." });
    const employeeSearch = async (): Promise<KnowledgeSearchPage> => ok("knowledge.search", query);
    await t.waitFor(async () => assert.equal((await employeeSearch()).passages.length, 2), { timeout: 15_000 });
    const { passages } = await employeeSearch();
    const sharedHit = passages.find(p => p.resource.id === shared.id)!, privateHit = passages.find(p => p.resource.id === privateFile.id)!;
    const functions: FlowFunction[] = await ok("automation.function.list", {});
    const open = functions.find(f => f.id === "knowledge.passage.get");
    assert.ok(open);
    const flow = await create({ document: { dsl: template!.document.dsl, namespace: "test", name: "read-indexed-source", version: "1.0.0" },
      input: { schema: { format: "json", document: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } } },
      do: [{ open: { call: open.name, with: { id: "${ $workflow.input.id }" } } }] });
    await ok("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision, serviceAccount: account.id });
    async function run(id: string) {
      const started = await ok("automation.flow.run", { id: flow.id, mode: "live", input: { id } });
      await ended(started.run);
      const view: FlowRunView = await ok("automation.run.get", { id: started.run }, service);
      assert.equal(view.actor?.id, account.id);
      return view;
    }
    const opened = await run(sharedHit.id);
    assert.deepEqual([opened.state, opened.answer], ["done", sharedHit]);
    const reads: AuditRecord[] = await ok("admin.audit.list", { actor: account.id, capability: "drive.file.read" });
    assert.equal(reads.filter(read => read.channel === "automation" && read.outcome === "done" && read.operation?.resource?.id === shared.id).length, 1);
    assert.deepEqual((await ok("knowledge.search", query, service)).passages, [sharedHit]);
    const outside = await run(privateHit.id);
    assert.equal(outside.steps[0].state, "failed");
    await ok("drive.drive.update", { id: team.id, settings: { allowViewerCopies: false }, expectedVersion: 0 });
    assert.equal((await site.capability("drive.file.read", { id: shared.id }, service)).status, 403);
    const withdrawn = await run(sharedHit.id);
    assert.equal(withdrawn.steps[0].state, "failed");
    assert.deepEqual((await ok("knowledge.search", query, service)).passages, []);
    assert.deepEqual(await ok("knowledge.passage.get", { id: sharedHit.id }), sharedHit);
  });
  const original = selected("employee-goal-1");
  const posted = await ok("chat.message.send", original, colleague);
  assert.deepEqual([posted.sender.kind, posted.sender.id], ["person", "carol"]);
  await ok("chat.message.send", original, colleague);
  const decision = await review();
  const pendingRun: FlowRunView = await ok("automation.run.get", { id: decision.run });
  assert.ok(pendingRun.event);
  const receipt = await site.database.work.outbox.get(pendingRun.event);
  assert.deepEqual([receipt?.type, receipt?.actorkind, receipt?.actorid, receipt?.data], [
    "chat.organizationgoal.addressed", "person", "carol", { address: agent.id, author: "carol", conversation: room.id, message: posted.id },
  ]);
  assert.equal(decision.requirePerson, true);
  assert.deepEqual(decision.approvers.map(person => person.id), ["bob"]);
  assert.ok(decision.message.endsWith(draft));
  assert.deepEqual(await messages(), []);
  assert.notEqual((await site.capability("automation.decision.answer", { id: decision.id, approved: true }, colleague)).status, 200);
  await ok("automation.decision.answer", { id: decision.id, approved: true }, reviewer);
  assert.equal((await ended(decision.run)).state, "done");
  assert.deepEqual((await messages()).map((m: { text: string; sender: { id: string } }) => [m.sender.id, m.text]), [[account.id, draft]]);
  assert.deepEqual((await messages())[0].sender.face, profile.face);
  assert.equal((await runs()).length, 1);
  const requests = await (await fetch(`http://127.0.0.1:${model.port}/stub/requests`)).json() as { path: string; tools: string[]; messages: { content: string }[] }[];
  const writing = requests.filter(r => r.path === "/v1/chat/completions" && r.messages.some(m => m.content.includes(goal)));
  assert.equal(writing.length, 1);
  assert.deepEqual(writing[0].tools, []);
  const prompt = writing[0].messages.map(m => m.content).join("\n");
  assert.ok(prompt.includes("cannot read that source"));
  assert.ok(prompt.includes("Precise: exact and brief"));
  assert.match(writing[0].messages[0].content, /cannot open attachments or links.*paste the relevant text/);
  assert.ok(!prompt.includes(unrelated) && !prompt.includes(personal.id) && !prompt.includes(room.id));
  const second = selected("employee-goal-2");
  await ok("chat.message.send", second, colleague);
  const pending = await review();
  await ok("chat.message.edit", { conversation: room.id, message: second.id, text: "The employee withdrew that goal." }, colleague);
  await ok("automation.decision.answer", { id: pending.id, approved: true }, reviewer);
  assert.equal((await ended(pending.run)).state, "failed");
  assert.equal((await messages()).length, 1);
  const history = await site.capability("automation.run.get", { id: decision.run }, service);
  assert.equal(history.status, 200);
  assert.ok(!JSON.stringify(history.body).includes(goal) && !JSON.stringify(history.body).includes(draft), "the service token cannot read the private goal through run history");

  const before = new Set((await runs()).map(run => run.id));
  await ok("chat.message.send", { ...selected("slot-holder"), text: "@Atlas " + occupied }, colleague);
  try {
    const deadline = Date.now() + 10_000;
    while (!occupyingSlot && Date.now() < deadline) await wait(25);
    assert.ok(occupyingSlot, "the model provider is holding the only slot");
    await ok("chat.message.send", { ...selected("withdrawn"), text: "@Atlas " + withdrawn }, colleague);
    const until = Date.now() + 10_000;
    const waiting = () => site.database.work.tasks.list({ workspace: "default", queue: "models." + connection.id, states: ["queued"], limit: 5 });
    while (!(await waiting()).length && Date.now() < until) await wait(25);
    assert.ok((await waiting()).length, "the second model work is already in the occupied provider queue");
    await ok("chat.message.edit", { conversation: room.id, message: "withdrawn", text: "The employee withdrew this before the provider call." }, colleague);
  } finally { releaseSlot(); }
  const recent = (await runs()).filter(run => !before.has(run.id));
  assert.equal(recent.length, 2);
  const active = await reviewForNew();
  async function reviewForNew() {
    const until = Date.now() + 10_000;
    while (Date.now() < until) {
      const list: FlowDecision[] = await ok("automation.decision.list", {}, reviewer);
      const review = list.find(d => recent.some(run => run.id === d.run) && d.state === "pending");
      if (review) return review;
      await wait(40);
    }
    assert.fail("The worker occupying the slot did not finish.");
  }
  await ok("automation.decision.answer", { id: active.id, approved: false }, reviewer);
  for (const run of recent) assert.equal((await ended(run.id)).state, run.id === active.run ? "done" : "failed");
  const afterQueue = await (await fetch(`http://127.0.0.1:${model.port}/stub/requests`)).json();
  assert.ok(!JSON.stringify(afterQueue).includes(withdrawn), "the provider never received the withdrawn goal");

  const duplicate = await create(definition(room.id));
  await enabled(duplicate.id, duplicate.draftRevision);
  assert.deepEqual(await offers(), [], "ambiguous same-service bindings are unavailable");
  await ok("automation.flow.turnoff", { id: duplicate.id });
  const otherService = (await ok("identity.serviceaccount.create", { name: "ATLAS", responsible: "ada", purpose: "Review other goals" })).account;
  await ok("chat.announcement.publisher", { ...grant, account: otherService.id });
  await ok("automation.flow.turnon", { id: duplicate.id, revision: duplicate.draftRevision, serviceAccount: otherService.id });
  assert.deepEqual(await offers(), [], "two differently owned services with visually equivalent names cannot be confused");
  await ok("automation.flow.turnoff", { id: duplicate.id });
  await ok("automation.flow.turnoff", { id: flow.id });
  await enabled(flow.id, flow.draftRevision);
  const [next] = await offers();
  assert.notEqual(next.id, agent.id, "a fresh activation cannot spend an older address");
  assert.notEqual((await site.capability("chat.message.send", selected("stale-address"), colleague)).status, 200);
  const renamed = await ok("identity.serviceaccount.update", { id: account.id, expectedVersion: saved.version, name: "Tess" });
  assert.equal((await home())[0].name, "Tess");
  assert.equal((await messages())[0].sender.name, "Tess");
  assert.deepEqual((await messages())[0].sender.face, profile.face);
  await ok("chat.announcement.publisher", { ...grant, enabled: false });
  assert.deepEqual(await offers(), []);
  assert.deepEqual(await home(), []);
  const cleared = await ok("identity.serviceaccount.update", { id: account.id, expectedVersion: renamed.version, agentProfile: null });
  assert.equal(cleared.agentProfile, undefined);
  await ok("chat.announcement.publisher", grant);
  assert.deepEqual((await offers())[0].face, firstFace(account.id));
  assert.deepEqual(await home(), []);
});
