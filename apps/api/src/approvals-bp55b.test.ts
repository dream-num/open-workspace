import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { accountRoutes, type PasskeyCreation } from "@open-workspace/core/accounts";
import {
  approvalStarterTemplates,
  approvalsEvents,
  type ApprovalHubItem,
  type ApprovalRequestDetail,
  type ApprovalRoutePreview,
  type ApprovalTemplateView,
} from "@open-workspace/core/approvals";
import type { ExecutionContext } from "@open-workspace/core/context";
import { APPROVAL_CARD_ACTIONS, type ApprovalCardActionsPort } from "@open-workspace/server-core/approvals";
import { AGENT_ACCOUNTS, type AgentAccounts } from "@open-workspace/server-core/agents";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ServerModule } from "@open-workspace/server-core/module";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { softwareAuthenticator } from "@open-workspace/identity-server/authenticator";
import { nameFirstAdministrator } from "./first-administrator.ts";
import { installed } from "./modules.ts";
import { accountsServer, PAGE, type Headers } from "./testing.ts";

/*
 * BP55 Step 2 — Approvals Hub, Templates, Conditional & DoA Chains, Record-Level READ Visibility,
 * Interactive Chat Cards & Phone-Link Decisions, AX1 Never-List & Explicit Delegation,
 * Read-Only Smart-Table Reporting Sync, BP21 Legal Hold Preservation & BP54 Trajectory Capture.
 *
 * Verified across BOTH SQLite and PostgreSQL.
 */

type Engine = "sqlite" | "postgres";
const page: Headers = { origin: PAGE };
const madePassword = () => `${randomBytes(24).toString("base64url")}A1!`;

async function setup(context: TestContext, engine: Engine) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());

  let registry!: CapabilityRegistry;
  let cardActions!: ApprovalCardActionsPort;
  let agentAccounts!: AgentAccounts;

  const observer: ServerModule = {
    manifest: {
      id: "testapprovalsbp55b",
      version: "1.0.0",
      platform: 1,
      optional: [
        CAPABILITIES,
        { ...APPROVAL_CARD_ACTIONS, lookup: "on-use" },
        { ...AGENT_ACCOUNTS, lookup: "on-use" },
      ],
    },
    async start(_host, services) {
      registry = services.find(CAPABILITIES)!;
      return {
        // Defer lookup of on-use ports until after all modules start
        status: () => ({ ready: true }),
      };
    },
  };
  let servicesRef: { find: <T>(t: unknown) => T | undefined } | undefined;
  const observerWithPorts: ServerModule = {
    manifest: observer.manifest,
    async start(_host, services) {
      registry = services.find(CAPABILITIES)!;
      servicesRef = services as unknown as { find: <T>(t: unknown) => T | undefined };
      return {};
    },
  };

  const modules: ServerModule[] = [...installed, observerWithPorts];
  const server = await accountsServer(context, {
    WORKSPACE_AUTH: "accounts",
    WORKSPACE_OIDC_ISSUER: "",
    WORKSPACE_OIDC_CLIENT_ID: "",
    WORKSPACE_WORKER: "embedded",
    ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }, modules);
  cardActions = servicesRef!.find<ApprovalCardActionsPort>(APPROVAL_CARD_ACTIONS)!;
  agentAccounts = servicesRef!.find<AgentAccounts>(AGENT_ACCOUNTS)!;

  const { call, capability, database, mcp } = server;

  const sessionOf = (response: { headers: Record<string, unknown> }): Headers => {
    const cookies = [response.headers["set-cookie"]].flat().filter((v): v is string => typeof v === "string");
    const session = cookies.map((v) => v.split(";")[0]).find((v) => v.startsWith("ow_session=") && v.length > "ow_session=".length);
    assert.ok(session, "session cookie present");
    return { cookie: session, origin: PAGE };
  };
  const tokenIn = (text: string) => /#\/join\/([\w-]+)/.exec(text)![1];

  // Owner Ada
  const printed = await nameFirstAdministrator(server.config, "ada@example.com");
  const device = softwareAuthenticator("ES256", true);
  const options = await call("POST", accountRoutes.passkeyCreation, { token: tokenIn(printed), name: "Ada Lovelace" }, page);
  const made = await call("POST", accountRoutes.create, {
    token: tokenIn(printed), name: "Ada Lovelace", credential: device.create(options.body as PasskeyCreation, PAGE), passkeyName: "Ada Key",
  }, page);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const ada = sessionOf(made);
  const adaInfo = (await call("GET", "/workspace-api/session", undefined, ada)).body as { principal: { user: { id: string }; workspace: { id: string } } };
  const adaId = adaInfo.principal.user.id;
  const orgId = adaInfo.principal.workspace.id;

  const join = async (email: string, name: string, role: "member" | "guest" = "member") => {
    const invited = await capability("organization.invitation.create", { email, role, link: true }, ada);
    assert.equal(invited.status, 200, JSON.stringify(invited.body));
    const created = await call("POST", accountRoutes.create, {
      token: tokenIn(invited.body.link as string), name, password: madePassword(),
    }, page);
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const headers = sessionOf(created);
    const info = (await call("GET", "/workspace-api/session", undefined, headers)).body as { principal: { user: { id: string } } };
    return { headers, id: info.principal.user.id };
  };

  const grace = await join("grace@example.com", "Grace Hopper");
  const linus = await join("linus@example.com", "Linus Torvalds");
  const carol = await join("carol@example.com", "Carol CFO");
  const bob = await join("bob@example.com", "Bob Colleague");
  const eve = await join("eve@example.com", "Eve CopyTo");
  const frank = await join("frank@example.com", "Frank Extra");
  const gus = await join("gus@partner.example", "Gus Guest", "guest");

  const ok = async <T = unknown>(id: string, input: object, who: Headers): Promise<T> => {
    const res = await capability(id, input, who);
    assert.equal(res.status, 200, `${id}: expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
    return res.body as T;
  };

  // Set up Departments: Engineering (Grace, Linus, Bob) & Finance (Carol)
  const engDept = await ok<{ id: string }>("organization.department.create", { name: "Engineering", code: "ENG" }, ada);
  const finDept = await ok<{ id: string }>("organization.department.create", { name: "Finance", code: "FIN" }, ada);

  await ok("organization.member.departments.set", { userId: grace.id, primaryDepartmentId: engDept.id }, ada);
  await ok("organization.member.departments.set", { userId: linus.id, primaryDepartmentId: engDept.id }, ada);
  await ok("organization.member.departments.set", { userId: bob.id, primaryDepartmentId: engDept.id }, ada);
  await ok("organization.member.departments.set", { userId: carol.id, primaryDepartmentId: finDept.id }, ada);
  await ok("organization.member.departments.set", { userId: eve.id, primaryDepartmentId: engDept.id }, ada);
  await ok("organization.member.departments.set", { userId: frank.id, primaryDepartmentId: engDept.id }, ada);

  // Set manager hierarchy: Grace -> Linus -> Carol
  await ok("organization.member.profile.update", { userId: grace.id, managerId: linus.id, title: "Senior Engineer" }, ada);
  await ok("organization.member.profile.update", { userId: linus.id, managerId: carol.id, title: "Engineering Manager" }, ada);
  await ok("organization.member.profile.update", { userId: carol.id, title: "VP Finance" }, ada);

  // Create BP57B functional org roles with DoA limits & SoD conflict
  const finRole = await ok<{ id: string }>("organization.role.create", {
    name: "Finance Head",
    description: "Approves expenses over 10,000",
    approvalLimit: { amount: 50000, currency: "USD" },
  }, ada);
  await ok("organization.role.holder.assign", { roleId: finRole.id, userId: carol.id, departmentId: null }, ada);

  const procRole = await ok<{ id: string }>("organization.role.create", {
    name: "Procurement Officer",
    description: "Procurement step",
    approvalLimit: { amount: 10000, currency: "USD" },
  }, ada);
  await ok("organization.role.holder.assign", { roleId: procRole.id, userId: linus.id, departmentId: null }, ada);
  await ok("organization.role.conflict.add", {
    roleAId: procRole.id,
    roleBId: finRole.id,
    reason: "Procurement Officer cannot also approve Finance release",
  }, ada);

  const outboxTypes = async (): Promise<string[]> => {
    const events = await database.work.outbox.list({ workspace: orgId, limit: 500 });
    return events.map((e) => e.type);
  };

  return {
    server, ok, capability, mcp, database, registry, cardActions, agentAccounts, outboxTypes,
    orgId, ada, adaId, grace, linus, carol, bob, eve, frank, gus,
    engDeptId: engDept.id,
    finDeptId: finDept.id,
    finRoleId: finRole.id,
    procRoleId: procRole.id,
  };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: BP55 Step 2 full lifecycle — Expense >10k, strict B.4 visibility, return/resubmit, immutable versioning, unified hub + MCP, Chat card & AP3 phone link, AX1 never-list + delegation, away delegate, dept admin, read-only reporting sync & BP21 legal hold`, async (t) => {
    const fx = await setup(t, engine);
    const {
      ok, capability, mcp, registry, cardActions, agentAccounts, outboxTypes,
      orgId, ada, adaId, grace, linus, carol, bob, eve, frank, gus,
      engDeptId, finDeptId, finRoleId,
    } = fx;

    // 1. Discover starters (all 5 built-in templates)
    const { starters } = await ok<{ starters: { slug: string }[] }>("approvals.template.starters", {}, grace.headers);
    assert.deepEqual(
      starters.map((s) => s.slug).sort(),
      ["business-trip", "contract-review", "expense-claim", "leave-request", "purchase-request"],
    );

    // 2. Publish Expense Claim template (>10,000 routes Manager -> Finance Head role!)
    // Deliberately set templateAdminIds: [adaId] (NOT Carol!) so Carol is ONLY a Step 2 approver for B.4 visibility testing!
    const expenseStarter = approvalStarterTemplates.find((s) => s.slug === "expense-claim")!;
    const expenseTemplate = await ok<ApprovalTemplateView>("approvals.template.create", {
      slug: "expense-claim",
      name: "Expense claim",
      description: expenseStarter.description,
      category: "finance",
      formSchema: expenseStarter.formSchema,
      chainSpec: {
        nodes: [
          { id: "step-mgr", kind: "step", label: "Direct manager", mode: "any_one", target: { kind: "manager", level: 1 } },
          {
            id: "branch-over-10k",
            kind: "branch",
            branches: [
              {
                id: "over-10k",
                label: "Over 10,000",
                when: { kind: "leaf", field: "totalAmount", op: "gt", value: 10000 },
                steps: [
                  { id: "step-fin", kind: "step", label: "Finance Head", mode: "any_one", target: { kind: "role", roleId: finRoleId } },
                ],
              },
            ],
            defaultSteps: [],
          },
        ],
      },
      templateAdminIds: [adaId],
      publish: true,
    }, ada);
    assert.equal(expenseTemplate.status, "published");
    assert.equal(expenseTemplate.activeVersion, 1);
    assert.ok(expenseTemplate.flowId, "published template binds a Flows backing id");

    // 3. Pre-submit route preview with tampered client totalAmount -> server computes 12,500 and resolves [Linus, Carol] with names!
    const draftValues = {
      title: "Q4 Summit Travel",
      currency: "USD",
      items: [
        { description: "Airfare", category: "Travel", amount: 7500 },
        { description: "Conference Booth", category: "Events", amount: 5000 },
      ],
      totalAmount: 1, // Tampered value MUST be recomputed to 12,500!
    };
    const preview = await ok<ApprovalRoutePreview>("approvals.request.preview", {
      templateId: expenseTemplate.id,
      formValues: draftValues,
    }, grace.headers);
    assert.equal(preview.amount, 12500);
    assert.equal(preview.computedValues.totalAmount, 12500);
    assert.deepEqual(preview.blockingErrors, []);
    assert.equal(preview.steps.length, 2);
    assert.equal(preview.steps[0].approvers[0].userId, linus.id);
    assert.equal(preview.steps[0].approvers[0].name, "Linus Torvalds");
    assert.equal(preview.steps[1].approvers[0].userId, carol.id);
    assert.equal(preview.steps[1].approvers[0].name, "Carol CFO");
    assert.equal(preview.steps[1].approvers[0].approvalLimit?.amount, 50000);

    // 4. Grace submits the request with Eve in copyTo
    const req = await ok<ApprovalRequestDetail>("approvals.request.create", {
      templateId: expenseTemplate.id,
      title: "Q4 Summit Travel",
      formValues: draftValues,
      copyToUserIds: [eve.id],
    }, grace.headers);
    assert.equal(req.status, "pending");
    assert.equal(req.templateVersion, 1);
    assert.equal(req.formValues.totalAmount, 12500);
    assert.equal(req.steps.length, 2);
    assert.equal(req.steps[0].status, "active");
    assert.equal(req.steps[1].status, "waiting");
    assert.ok(req.steps[0].ap3RequestId, "active step opens an AP3 phone/link request");

    // 5. STRICT B.4 RECORD-LEVEL READ VISIBILITY!
    // Submitter (Grace) can read
    assert.equal((await capability("approvals.request.get", { id: req.id }, grace.headers)).status, 200);
    // Active Step 1 approver (Linus) can read and sees it in awaiting_me
    assert.equal((await capability("approvals.request.get", { id: req.id }, linus.headers)).status, 200);
    const linusAwaiting = await ok<{ items: ApprovalHubItem[] }>("approvals.hub.list", { view: "awaiting_me" }, linus.headers);
    assert.ok(linusAwaiting.items.some((i) => i.id === req.id));
    // Copy-to recipient (Eve) can read and sees it in copied_to_me
    assert.equal((await capability("approvals.request.get", { id: req.id }, eve.headers)).status, 200);
    const eveCopied = await ok<{ items: ApprovalHubItem[] }>("approvals.hub.list", { view: "copied_to_me" }, eve.headers);
    assert.ok(eveCopied.items.some((i) => i.id === req.id));
    // Template admin (Ada) can read
    assert.equal((await capability("approvals.request.get", { id: req.id }, ada)).status, 200);

    // UPCOMING Step 2 approver (Carol) MUST NOT read BEFORE Step 1 completes!
    assert.equal(
      (await capability("approvals.request.get", { id: req.id }, carol.headers)).status,
      404,
      "Step 2 approver MUST NOT read request before Step 1 completes",
    );
    const carolHubBefore = await ok<{ items: ApprovalHubItem[] }>("approvals.hub.list", { view: "all" }, carol.headers);
    assert.ok(!carolHubBefore.items.some((i) => i.id === req.id), "Step 2 approver must not see unreached request in hub");

    // Ordinary colleague in the SAME department (Bob) MUST NOT read or comment!
    assert.equal(
      (await capability("approvals.request.get", { id: req.id }, bob.headers)).status,
      404,
      "Ordinary colleague in same department MUST NOT read approval record",
    );
    assert.equal(
      (await capability("approvals.request.comment", { id: req.id, body: "Snooping" }, bob.headers)).status,
      404,
    );
    const bobHub = await ok<{ items: ApprovalHubItem[] }>("approvals.hub.list", { view: "all" }, bob.headers);
    assert.ok(!bobHub.items.some((i) => i.id === req.id));

    // Guest (Gus) MUST be refused with 403!
    assert.equal((await capability("approvals.hub.list", { view: "all" }, gus.headers)).status, 403);

    // 6. Template versioning: Admin publishes v2 (removing Finance branch) while v1 request is in-flight!
    const v2 = await ok<ApprovalTemplateView>("approvals.template.update", {
      id: expenseTemplate.id,
      chainSpec: {
        nodes: [{ id: "step-mgr-only", kind: "step", label: "Manager only v2", mode: "any_one", target: { kind: "manager", level: 1 } }],
      },
      publish: true,
    }, ada);
    assert.equal(v2.activeVersion, 2);

    // 7. Return -> Edit -> Resubmit preserves full chain history AND stays locked to v1 (still routes to Finance Head Carol!)
    const returned = await ok<ApprovalRequestDetail>("approvals.request.return", {
      id: req.id,
      comment: "Please attach hotel folio and adjust airfare to 7,000.",
    }, linus.headers);
    assert.equal(returned.status, "returned");
    assert.equal(returned.steps[0].status, "returned");

    const resubmitted = await ok<ApprovalRequestDetail>("approvals.request.resubmit", {
      id: req.id,
      formValues: {
        title: "Q4 Summit Travel (Revised)",
        currency: "USD",
        items: [
          { description: "Airfare", category: "Travel", amount: 7000 },
          { description: "Conference Booth", category: "Events", amount: 5000 },
        ],
      },
      note: "Updated airfare to 7,000.",
    }, grace.headers);
    assert.equal(resubmitted.status, "pending");
    assert.equal(resubmitted.templateVersion, 1, "resubmitted request stays locked to v1 despite v2 publish");
    assert.equal(resubmitted.formValues.totalAmount, 12000);
    assert.equal(resubmitted.resubmissionCount, 1);
    assert.equal(resubmitted.steps[0].status, "returned", "original returned step preserved in history");
    assert.equal(resubmitted.steps[1].status, "active", "new Step 1 active");
    assert.equal(resubmitted.steps[2].status, "waiting", "v1 Finance Head step still in chain");

    // 8. AX1 Hard Security Invariant: Secretary summarizes & reminds, NEVER approves without explicit delegation!
    const linusAgent = await ok<{ id: string; name: string }>("copilot.agent.get", {}, linus.headers);
    const linusAgentCtx: ExecutionContext = {
      workspace: orgId,
      role: "member",
      scopes: ["read", "write"],
      channel: "mcp",
      requestId: randomUUID(),
      actor: { id: linus.id, name: "Linus Torvalds", kind: "person", agent: { id: linusAgent.id, name: linusAgent.name } },
    };
    const summaryRes = await registry.execute("approvals.request.summarize", { id: req.id, draftComment: true }, linusAgentCtx) as {
      summary: string; risks: string[]; policyChecks: string[]; suggestedComment?: string; decisionNotice: string;
    };
    assert.ok(summaryRes.summary.includes("12,000"));
    assert.ok(summaryRes.risks.length >= 1, "flags high-value / resubmission risks");
    assert.ok(summaryRes.suggestedComment);
    assert.match(summaryRes.decisionNotice, /person's decision/i);

    const remindRes = await registry.execute("approvals.request.remind", { id: req.id, message: "Gentle nudge" }, linusAgentCtx) as {
      remindedUserIds: string[];
    };
    assert.deepEqual(remindRes.remindedUserIds, [linus.id]);

    // Agent MUST be refused with 403 when trying to decide WITHOUT explicit AX1 delegation!
    await assert.rejects(
      registry.execute("approvals.request.decide", { id: req.id, decision: "approved" }, linusAgentCtx),
      (err: { code?: string; message?: string }) => err.code === "forbidden" && /never-list/i.test(err.message ?? ""),
      "approvals.request.decide MUST be refused for agents without explicit template delegation",
    );

    // Agent attempting to self-grant delegation MUST be refused!
    await assert.rejects(
      registry.execute("approvals.agent.delegation.set", { templateId: expenseTemplate.id, allowApprove: true, active: true }, { ...linusAgentCtx, channel: "http" }),
      (err: { code?: string }) => err.code === "forbidden",
    );

    // Linus grants explicit AX1 delegation capped at 500 USD -> 12,000 request STILL refused!
    await ok("approvals.agent.delegation.set", {
      templateId: expenseTemplate.id,
      allowApprove: true,
      allowDecline: false,
      maxAmount: 500,
      currency: "USD",
      active: true,
    }, linus.headers);
    await assert.rejects(
      registry.execute("approvals.request.decide", { id: req.id, decision: "approved" }, linusAgentCtx),
      (err: { code?: string; message?: string }) => err.code === "forbidden" && /exceeds your agent delegation cap/i.test(err.message ?? ""),
    );

    // Linus raises explicit AX1 cap to 20,000 -> personal agent approves Step 1 cleanly & stamps decidedByAgent!
    await ok("approvals.agent.delegation.set", {
      templateId: expenseTemplate.id,
      allowApprove: true,
      allowDecline: false,
      maxAmount: 20000,
      currency: "USD",
      active: true,
    }, linus.headers);
    const afterStep1 = await registry.execute("approvals.request.decide", {
      id: req.id,
      decision: "approved",
      comment: "Within policy limits.",
    }, linusAgentCtx) as ApprovalRequestDetail;
    assert.equal(afterStep1.steps[1].status, "approved");
    assert.equal(afterStep1.steps[1].decisions[0].decidedByAgent?.id, linusAgent.id);
    assert.equal(afterStep1.steps[2].status, "active", "Step 2 (Carol Finance Head) is now active!");

    // 9. NOW Carol (Step 2 approver) CAN read the request & see it in awaiting_me!
    const carolDetail = await ok<ApprovalRequestDetail>("approvals.request.get", { id: req.id }, carol.headers);
    assert.equal(carolDetail.canDecide, true);
    assert.equal(carolDetail.canAddApprover, true);

    // Dynamic addApprover: refuses adding submitter Grace (no self-approval!), succeeds adding Frank!
    assert.equal(
      (await capability("approvals.approver.add", { id: req.id, userId: grace.id, position: "after_current" }, carol.headers)).status,
      403,
      "Cannot add submitter as approver",
    );
    const withFrank = await ok<ApprovalRequestDetail>("approvals.approver.add", {
      id: req.id,
      userId: frank.id,
      position: "after_current",
      label: "Controller Final Sign-off",
    }, carol.headers);
    assert.equal(withFrank.steps.length, 4);

    // 10. Decide Step 2 via AP3 phone/link token (`workspace.request.decide`)!
    const step2Ap3Id = withFrank.steps[2].ap3RequestId;
    assert.ok(step2Ap3Id, "Step 2 opened an AP3 phone/link request");
    await ok("workspace.request.decide", { id: step2Ap3Id, decision: "approve", reason: "Approved from phone link" }, carol.headers);
    const afterCarol = await ok<ApprovalRequestDetail>("approvals.request.get", { id: req.id }, frank.headers);
    assert.equal(afterCarol.steps[2].status, "approved");
    assert.equal(afterCarol.steps[3].status, "active");

    // 11. Decide Step 3 (Frank) via Interactive Chat Card (`APPROVAL_CARD_ACTIONS.decideFromCard`), plus verify unauthorized Bob is refused!
    const bobCtx: ExecutionContext = {
      workspace: orgId,
      role: "member",
      scopes: ["read", "write"],
      channel: "http",
      requestId: randomUUID(),
      actor: { id: bob.id, name: "Bob Colleague", kind: "person" },
    };
    await assert.rejects(
      cardActions.decideFromCard(bobCtx, { requestId: req.id, decision: "approved" }),
      (err: { code?: string }) => err.code === "not_found" || err.code === "forbidden",
      "Unauthorized user deciding via Chat card MUST be refused",
    );
    const frankCtx: ExecutionContext = {
      workspace: orgId,
      role: "member",
      scopes: ["read", "write"],
      channel: "http",
      requestId: randomUUID(),
      actor: { id: frank.id, name: "Frank Extra", kind: "person" },
    };
    const cardAfter = await cardActions.decideFromCard(frankCtx, { requestId: req.id, decision: "approved", comment: "Approved in Chat" });
    assert.equal(cardAfter.status, "approved");
    assert.equal(cardAfter.canDecide, false);

    const finalReq = await ok<ApprovalRequestDetail>("approvals.request.get", { id: req.id }, grace.headers);
    assert.equal(finalReq.status, "approved");
    assert.ok(finalReq.completedAt !== null);

    // 12. Unified Approvals Hub + MCP parity: combine Template request + Drive file approval (BP55a)!
    const doc = await ok<{ id: string }>("office.document.create", { name: "Board Deck", kind: "doc" }, grace.headers);
    await ok("drive.approval.request", {
      fileId: doc.id,
      mode: "sequential",
      approvers: [{ kind: "user", userId: linus.id }],
      message: "Please sign off on Board Deck",
    }, grace.headers);

    const hubHttp = await ok<{ items: ApprovalHubItem[] }>("approvals.hub.list", { view: "all" }, linus.headers);
    assert.ok(hubHttp.items.some((i) => i.kind === "template" && i.id === req.id), "Hub includes template approval");
    assert.ok(hubHttp.items.some((i) => i.kind === "file" && i.fileId === doc.id), "Hub includes Drive file approval");

    const hubFileOnly = await ok<{ items: ApprovalHubItem[] }>("approvals.hub.list", { view: "awaiting_me", kind: "file" }, linus.headers);
    assert.equal(hubFileOnly.items.length, 1);
    assert.equal(hubFileOnly.items[0].fileId, doc.id);

    // Verify MCP parity (same hub & tools reachable over MCP)
    const mcpHub = await mcp("tools/call", { name: "approvals_hub_list", arguments: { view: "all" } }, linus.headers);
    const mcpParsed = JSON.parse((mcpHub.body as { result: { content: { text: string }[] } }).result.content[0].text) as { items: ApprovalHubItem[] };
    assert.ok(mcpParsed.items.some((i) => i.kind === "template" && i.id === req.id));
    assert.ok(mcpParsed.items.some((i) => i.kind === "file" && i.fileId === doc.id));

    // 13. Duplicate approver auto-pass + Away delegate ("on behalf of") + Withdraw!
    const dupTemplate = await ok<ApprovalTemplateView>("approvals.template.create", {
      slug: "dup-and-away",
      name: "Duplicate and Away Test",
      formSchema: { fields: [{ id: "title", label: "Title", type: "short_text", required: true }] },
      chainSpec: {
        nodes: [
          { id: "d1", kind: "step", label: "First pass", mode: "any_one", target: { kind: "users", userIds: [linus.id] } },
          { id: "d2", kind: "step", label: "Second pass (auto-pass)", mode: "any_one", target: { kind: "users", userIds: [linus.id] } },
        ],
      },
      publish: true,
    }, ada);

    // Linus sets Eve as away delegate right now
    await ok("approvals.delegate.set", {
      delegateUserId: eve.id,
      startsAt: Date.now() - 60_000,
      endsAt: Date.now() + 86_400_000,
      reason: "Annual leave",
      active: true,
    }, linus.headers);

    const awayReq = await ok<ApprovalRequestDetail>("approvals.request.create", {
      templateId: dupTemplate.id,
      formValues: { title: "Away & Auto-Pass Check" },
    }, grace.headers);
    assert.equal(awayReq.steps[0].assignedUsers[0].userId, eve.id);
    assert.equal(awayReq.steps[0].assignedUsers[0].onBehalfOfUserId, linus.id);
    assert.equal(awayReq.steps[0].assignedUsers[0].onBehalfOfName, "Linus Torvalds");

    // Eve approves Step 1 -> stamped "on behalf of Linus Torvalds" AND Step 2 auto-passes automatically!
    const awayDone = await ok<ApprovalRequestDetail>("approvals.request.decide", {
      id: awayReq.id,
      decision: "approved",
      comment: "Covering while Linus is out",
    }, eve.headers);
    assert.equal(awayDone.status, "approved");
    assert.equal(awayDone.steps[0].decisions[0].onBehalfOfUserId, linus.id);
    assert.equal(awayDone.steps[0].decisions[0].onBehalfOfName, "Linus Torvalds");
    assert.equal(awayDone.steps[1].status, "auto_passed", "duplicate approver second step auto-passed!");

    // Clear away delegate
    await ok("approvals.delegate.set", { active: false }, linus.headers);

    // Withdraw a pending request -> emits approvals.request.withdrawn
    const withdrawReq = await ok<ApprovalRequestDetail>("approvals.request.create", {
      templateId: dupTemplate.id,
      formValues: { title: "Withdrawn Check" },
    }, grace.headers);
    const withdrawn = await ok<ApprovalRequestDetail>("approvals.request.withdraw", {
      id: withdrawReq.id,
      reason: "No longer needed",
    }, grace.headers);
    assert.equal(withdrawn.status, "withdrawn");

    // 14. Verify ALL 7 declared approval events exist in the transactional outbox!
    const publishedTypes = new Set(await outboxTypes());
    for (const def of Object.values(approvalsEvents)) {
      assert.ok(publishedTypes.has(def.type), `Expected outbox to contain event ${def.type}`);
    }

    // 15. Department Admin Scoping (`approvals.templates.manage` scoped ONLY to Engineering!)
    const deptAdminRole = await ok<{ id: string }>("admin.role.create", {
      name: "Engineering Approval Admin",
      description: "Manages approval templates for Engineering only",
      privileges: ["approvals.templates.manage"],
    }, ada);
    await ok("admin.role.assignment.assign", {
      roleId: deptAdminRole.id,
      principalKind: "user",
      principalId: bob.id,
      scopeKind: "department",
      scopes: [{ departmentId: engDeptId, includeDescendants: true }],
    }, ada);

    // Bob CAN create a template scoped to Engineering
    const engTpl = await ok<ApprovalTemplateView>("approvals.template.create", {
      name: "Engineering Hardware Request",
      scopeDepartmentId: engDeptId,
      formSchema: { fields: [{ id: "item", label: "Item", type: "short_text", required: true }] },
      chainSpec: { nodes: [{ id: "s1", kind: "step", label: "Manager", mode: "any_one", target: { kind: "manager", level: 1 } }] },
      publish: true,
    }, bob.headers);
    assert.equal(engTpl.scopeDepartmentId, engDeptId);

    // Bob CANNOT create an org-wide template or a Finance-scoped template!
    assert.equal(
      (await capability("approvals.template.create", {
        name: "Unauthorized Org Template",
        scopeDepartmentId: null,
        formSchema: { fields: [{ id: "x", label: "X", type: "short_text" }] },
        chainSpec: { nodes: [{ id: "s1", kind: "step", label: "M", mode: "any_one", target: { kind: "manager", level: 1 } }] },
      }, bob.headers)).status,
      403,
    );
    assert.equal(
      (await capability("approvals.template.create", {
        name: "Unauthorized Finance Template",
        scopeDepartmentId: finDeptId,
        formSchema: { fields: [{ id: "x", label: "X", type: "short_text" }] },
        chainSpec: { nodes: [{ id: "s1", kind: "step", label: "M", mode: "any_one", target: { kind: "manager", level: 1 } }] },
      }, bob.headers)).status,
      403,
    );

    // 16. Read-only Smart-Table Reporting Sync (`approvals.reporting.sync` -> Base records locked read-only!)
    const baseFile = await ok<{ id: string }>("office.document.create", { name: "Expense Reporting Base", kind: "base" }, ada);
    const synced = await ok<{ fileId: string; tableId: string; syncedCount: number; readOnlyLocked: boolean; lockedRecordIds: string[] }>(
      "approvals.reporting.sync",
      { templateId: expenseTemplate.id, baseFileId: baseFile.id, tableName: "Expense Claims Log" },
      ada,
    );
    assert.equal(synced.fileId, baseFile.id);
    assert.ok(synced.syncedCount >= 1);
    assert.equal(synced.readOnlyLocked, true, "synced smart-table records MUST be locked read-only");
    assert.ok(synced.lockedRecordIds.length >= 1);

    // 17. BP21 Legal Hold Preservation during retention sweep!
    // Backdate completed_at so it would qualify for purge without a hold, then place a hold covering Grace!
    await ok("admin.retention.hold.create", {
      name: "Expense Audit Legal Hold",
      app: "all",
      targetUsers: [grace.id],
      reason: "Preserve all Grace approvals under audit hold",
    }, ada);
    const storedCompleted = await fx.database.approvals.getRequest(orgId, req.id);
    assert.ok(storedCompleted);
    await fx.database.approvals.putRequest({
      ...storedCompleted,
      createdAt: Date.now() - 400 * 86_400_000,
      completedAt: Date.now() - 400 * 86_400_000,
    });
    const sweep = await ok<{ inspected: number; preservedByHoldOrRule: number; purged: number; preservedIds: string[] }>(
      "approvals.retention.sweep",
      { olderThanDays: 30, dryRun: false },
      ada,
    );
    assert.ok(sweep.preservedByHoldOrRule >= 1, "Legal hold MUST preserve completed approval record");
    assert.ok(sweep.preservedIds.includes(req.id));
    assert.equal(sweep.purged, 0);
    // Record is still intact and readable!
    assert.equal((await capability("approvals.request.get", { id: req.id }, grace.headers)).status, 200);
  });
}
