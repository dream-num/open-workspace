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
import { COLLABORATION, type Collaboration } from "@open-workspace/office-server/collaboration";
import { APPROVAL_CARD_ACTIONS, type ApprovalCardActionsPort } from "@open-workspace/server-core/approvals";
import { AGENT_ACCOUNTS, type AgentAccounts } from "@open-workspace/server-core/agents";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ServerModule } from "@open-workspace/server-core/module";
import { softwareAuthenticator } from "@open-workspace/identity-server/authenticator";
import { nameFirstAdministrator } from "./first-administrator.ts";
import { installed } from "./modules.ts";
import { accountsServerOn, PAGE, type Headers } from "./testing.ts";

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

  let registry!: CapabilityRegistry;
  let cardActions!: ApprovalCardActionsPort;
  let agentAccounts!: AgentAccounts;
  let collaboration!: Collaboration;

  const observer: ServerModule = {
    manifest: {
      id: "testapprovalsbp55b",
      version: "1.0.0",
      platform: 1,
      optional: [
        CAPABILITIES,
        { ...COLLABORATION, lookup: "on-use" },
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
  const server = await accountsServerOn(context, engine, {
    WORKSPACE_AUTH: "accounts",
    WORKSPACE_OIDC_ISSUER: "",
    WORKSPACE_OIDC_CLIENT_ID: "",
    WORKSPACE_WORKER: "embedded",
  }, modules);
  cardActions = servicesRef!.find<ApprovalCardActionsPort>(APPROVAL_CARD_ACTIONS)!;
  agentAccounts = servicesRef!.find<AgentAccounts>(AGENT_ACCOUNTS)!;
  collaboration = servicesRef!.find<Collaboration>(COLLABORATION)!;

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
    server, ok, capability, mcp, database, registry, cardActions, agentAccounts, collaboration, outboxTypes,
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
      ok, capability, mcp, database, registry, cardActions, agentAccounts, outboxTypes,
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
    const executiveTemplate = await ok<ApprovalTemplateView>("approvals.template.create", {
      slug: "business-signoff", name: "Business sign-off", category: "finance",
      formSchema: expenseStarter.formSchema, templateAdminIds: [adaId], publish: true,
      chainSpec: { nodes: [{ id: "sign", kind: "step", label: "Sign-off", mode: "any_one", target: { kind: "organization_head" } }] },
    }, ada);
    const executivePreview = () => ok<ApprovalRoutePreview>("approvals.request.preview", {
      templateId: executiveTemplate.id, formValues: draftValues,
    }, grace.headers);
    const missingHead = await executivePreview();
    assert.ok(missingHead.blockingErrors.length);
    assert.deepEqual(missingHead.steps.flatMap(step => step.approvers), []);
    await ok("organization.organization.update", { headIds: [carol.id, grace.id] }, ada);
    const appointed = await executivePreview();
    assert.deepEqual(appointed.blockingErrors, []);
    assert.deepEqual(appointed.steps.flatMap(step => step.approvers.map(person => person.userId)), [carol.id]);
    await ok("organization.organization.update", { headIds: [] }, ada);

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

    // Guest (Gus) MUST be refused (availability: unsupported -> 501, hidden from MCP catalog)!
    const gusHubRes = await capability("approvals.hub.list", { view: "all" }, gus.headers);
    assert.ok(gusHubRes.status === 501 || gusHubRes.status === 403, `Expected guest refusal (501/403), got ${gusHubRes.status}`);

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

    // 11. Decide Step 3 (Frank) via Interactive Chat Card (`APPROVAL_CARD_ACTIONS.decideFromCard`), verifying card binding & unauthorized refusal!
    const frankStep3 = afterCarol.steps[3];
    const frankCardMessageId = `approval-card:${req.id}:${frankStep3.id}:${frank.id}`;
    const deliveredFrankCard = await database.approvals.getChatCard(orgId, frankCardMessageId);
    assert.ok(deliveredFrankCard, "Built-in Chat automatically delivers the interactive approval card to Frank");
    const frankCardConvId = deliveredFrankCard.conversationId;
    const bobCtx: ExecutionContext = {
      workspace: orgId,
      role: "member",
      scopes: ["read", "write"],
      channel: "http",
      requestId: randomUUID(),
      actor: { id: bob.id, name: "Bob Colleague", kind: "person" },
    };
    await assert.rejects(
      cardActions.decideFromCard(bobCtx, {
        requestId: req.id,
        messageId: frankCardMessageId,
        conversationId: frankCardConvId,
        decision: "approved",
      }),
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
    // Forged conversationId MUST be rejected with 404!
    await assert.rejects(
      cardActions.decideFromCard(frankCtx, {
        requestId: req.id,
        messageId: frankCardMessageId,
        conversationId: "conv-wrong",
        decision: "approved",
      }),
      (err: { code?: string }) => err.code === "not_found",
      "Mismatched conversationId MUST be rejected",
    );
    const cardAfter = await cardActions.decideFromCard(frankCtx, {
      requestId: req.id,
      messageId: frankCardMessageId,
      conversationId: frankCardConvId,
      decision: "approved",
      comment: "Approved in Chat",
    });
    assert.equal(cardAfter.status, "approved");
    assert.equal(cardAfter.canDecide, false);

    const finalReq = await ok<ApprovalRequestDetail>("approvals.request.get", { id: req.id }, grace.headers);
    assert.equal(finalReq.status, "approved");
    assert.ok(finalReq.completedAt !== null);
    const byResolution = (completedBefore: number) => ok<{ items: ApprovalHubItem[] }>("approvals.request.list", {
      view: "sent", state: "approved", completedFrom: finalReq.completedAt, completedBefore,
    }, grace.headers);
    const resolved = await byResolution(finalReq.completedAt + 1);
    assert.equal(resolved.items.find(item => item.id === req.id)?.completedAt, finalReq.completedAt);
    assert.equal((await byResolution(finalReq.completedAt)).items.length, 0);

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

  test(`${engine}: BP55 Step 2 security & correctness regressions (Findings #1-#14)`, async (t) => {
    const fx = await setup(t, engine);
    const {
      server, ok, capability, mcp, database, registry, cardActions, collaboration,
      orgId, ada, adaId, grace, linus, carol, bob, eve, frank, gus,
      engDeptId, finDeptId, finRoleId, procRoleId,
    } = fx;

    // -------------------------------------------------------------------------
    // Finding #1: Self-approval bypass via `allSkipped` MUST NEVER auto-approve!
    const selfSkipStopTpl = await ok<ApprovalTemplateView>("approvals.template.create", {
      slug: "self-skip-stop",
      name: "Self Skip Stop",
      formSchema: { fields: [{ id: "title", label: "Title", type: "short_text", required: true }] },
      chainSpec: { nodes: [{ id: "s1", kind: "step", label: "Grace Only", mode: "any_one", target: { kind: "users", userIds: [grace.id] } }] },
      specialCases: { approverIsSubmitter: "skip", noApproverFound: "stop_with_reason" },
      templateAdminIds: [grace.id],
      publish: true,
    }, ada);
    const blockedSelfRes = await capability("approvals.request.create", {
      templateId: selfSkipStopTpl.id,
      formValues: { title: "Self-approve attempt" },
    }, grace.headers);
    assert.equal(blockedSelfRes.status, 412, "allSkipped with no non-submitter fallback MUST reject submission");

    const selfSkipFallbackTpl = await ok<ApprovalTemplateView>("approvals.template.create", {
      slug: "self-skip-fallback",
      name: "Self Skip Fallback",
      formSchema: { fields: [{ id: "title", label: "Title", type: "short_text", required: true }] },
      chainSpec: { nodes: [{ id: "s1", kind: "step", label: "Grace Only", mode: "any_one", target: { kind: "users", userIds: [grace.id] } }] },
      specialCases: { approverIsSubmitter: "skip", noApproverFound: "route_to_template_admins" },
      templateAdminIds: [adaId],
      publish: true,
    }, ada);
    const fallbackSelfReq = await ok<ApprovalRequestDetail>("approvals.request.create", {
      templateId: selfSkipFallbackTpl.id,
      formValues: { title: "Self fallback routing" },
    }, grace.headers);
    assert.equal(fallbackSelfReq.status, "pending", "MUST remain pending on fallback approver, NEVER auto-approved");
    const activeFallbackStep = fallbackSelfReq.steps.find((s) => s.status === "active");
    assert.ok(activeFallbackStep);
    assert.ok(activeFallbackStep.assignedUsers.some((u) => u.userId === adaId));
    assert.ok(!activeFallbackStep.assignedUsers.some((u) => u.userId === grace.id));

    // -------------------------------------------------------------------------
    // Finding #2: DoA currency mismatch fail-closed, negative line items, & AX1 currency/maxAmount guard
    const doaNoFxTpl = await ok<ApprovalTemplateView>("approvals.template.create", {
      slug: "doa-no-fx",
      name: "DoA Missing FX",
      formSchema: {
        amountFieldId: "totalAmount",
        currencyFieldId: "currency",
        defaultCurrency: "USD",
        fields: [
          { id: "title", label: "Title", type: "short_text", required: true },
          { id: "currency", label: "Currency", type: "single_select", required: true, options: ["USD", "EUR"] },
          { id: "totalAmount", label: "Amount", type: "currency", required: true },
        ],
      },
      chainSpec: {
        nodes: [{
          id: "doa",
          kind: "step",
          label: "Finance DoA",
          mode: "any_one",
          target: {
            kind: "manager_chain",
            stopRule: { kind: "until_approval_limit", source: "role_holders", roleIds: [procRoleId, finRoleId], currency: "USD" },
          },
        }],
      },
      publish: true,
    }, ada);
    assert.equal(
      (await capability("approvals.request.create", {
        templateId: doaNoFxTpl.id,
        formValues: { title: "EUR without FX", currency: "EUR", totalAmount: 9000 },
      }, grace.headers)).status,
      412,
      "DoA currency mismatch without exchange rates MUST fail closed",
    );

    const expenseStarter = approvalStarterTemplates.find((s) => s.slug === "expense-claim")!;
    const negExpTpl = await ok<ApprovalTemplateView>("approvals.template.create", {
      slug: "expense-neg-check",
      name: "Expense Negative Check",
      formSchema: expenseStarter.formSchema,
      chainSpec: { nodes: [{ id: "s1", kind: "step", label: "Manager", mode: "any_one", target: { kind: "users", userIds: [linus.id] } }] },
      publish: true,
    }, ada);
    assert.equal(
      (await capability("approvals.request.create", {
        templateId: negExpTpl.id,
        formValues: {
          title: "Negative line-item bypass attempt",
          currency: "USD",
          items: [
            { description: "Big purchase", category: "HW", amount: 20000 },
            { description: "Negative offset", category: "HW", amount: -19990 },
          ],
        },
      }, grace.headers)).status,
      412,
      "Negative currency line-item values MUST be rejected",
    );

    // Negative AX1 maxAmount rejected at config time; currency mismatch (EUR req vs default USD delegation) rejected at decide time!
    assert.equal(
      (await capability("approvals.agent.delegation.set", { templateId: negExpTpl.id, allowApprove: true, maxAmount: -100 }, linus.headers)).status,
      400,
    );
    await ok("approvals.agent.delegation.set", {
      templateId: negExpTpl.id,
      allowApprove: true,
      maxAmount: 5000,
      currency: null, // inherits template defaultCurrency = "USD"
    }, linus.headers);
    const eurExpReq = await ok<ApprovalRequestDetail>("approvals.request.create", {
      templateId: negExpTpl.id,
      formValues: {
        title: "EUR Claim",
        currency: "EUR",
        items: [{ description: "Flight", category: "Travel", amount: 1000 }],
      },
    }, grace.headers);
    const linusAgent = await ok<{ id: string; name: string }>("copilot.agent.get", {}, linus.headers);
    const linusAgentCtx: ExecutionContext = {
      workspace: orgId,
      role: "member",
      scopes: ["read", "write"],
      channel: "mcp",
      requestId: randomUUID(),
      actor: { id: linus.id, name: "Linus Torvalds", kind: "person", agent: { id: linusAgent.id, name: linusAgent.name } },
    };
    await assert.rejects(
      registry.execute("approvals.request.decide", { id: eurExpReq.id, decision: "approved" }, linusAgentCtx),
      (err: { code?: string; message?: string }) => err.code === "forbidden" && /currency/i.test(err.message ?? ""),
      "AX1 delegation with null currency MUST enforce template default currency against EUR request",
    );

    // -------------------------------------------------------------------------
    // Finding #3: Immutable published template versions (v1 NEVER overwritten by draft saves or archive+republish!)
    const immTpl = await ok<ApprovalTemplateView>("approvals.template.create", {
      slug: "immutable-v1-check",
      name: "Immutable V1",
      formSchema: { fields: [{ id: "v1Field", label: "V1 Field", type: "short_text", required: true }] },
      chainSpec: { nodes: [{ id: "s1", kind: "step", label: "Linus Review", mode: "any_one", target: { kind: "users", userIds: [linus.id] } }] },
      publish: true,
    }, ada);
    assert.equal(immTpl.activeVersion, 1);

    // Save draft edits (`publish: false`) on already-published v1 -> MUST NOT overwrite v1 in approvals_template_versions!
    const afterDraftSave = await ok<ApprovalTemplateView>("approvals.template.update", {
      id: immTpl.id,
      name: "Draft Edited Name",
      formSchema: { fields: [{ id: "draftField", label: "Draft Field", type: "short_text", required: true }] },
      publish: false,
    }, ada);
    assert.equal(afterDraftSave.activeVersion, 1, "activeVersion stays pinned to published v1");
    const v1SnapAfterDraft = await database.approvals.getTemplateVersion(orgId, immTpl.id, 1);
    assert.equal(v1SnapAfterDraft?.name, "Immutable V1", "v1 snapshot row MUST stay untouched");
    assert.equal(v1SnapAfterDraft?.formSchema.fields[0].id, "v1Field", "v1 formSchema MUST stay untouched");

    // Non-admin submitter reading published template STILL sees immutable v1, NOT unpublished draft edits!
    const graceReadTpl = await ok<{ template: ApprovalTemplateView }>("approvals.template.get", { id: immTpl.id }, grace.headers);
    assert.equal(graceReadTpl.template.name, "Immutable V1");
    assert.equal(graceReadTpl.template.formSchema.fields[0].id, "v1Field");

    // Archive and re-publish -> MUST allocate v2, NEVER overwrite v1!
    await ok("approvals.template.archive", { id: immTpl.id }, ada);
    const republished = await ok<ApprovalTemplateView>("approvals.template.publish", { id: immTpl.id }, ada);
    assert.equal(republished.activeVersion, 2, "republishing archived template MUST allocate v2");
    const v1StillIntact = await database.approvals.getTemplateVersion(orgId, immTpl.id, 1);
    const v2Snap = await database.approvals.getTemplateVersion(orgId, immTpl.id, 2);
    assert.equal(v1StillIntact?.name, "Immutable V1");
    assert.equal(v2Snap?.name, "Draft Edited Name");

    // DB-level immutability: attempting to overwrite existing versionNumber=1 MUST fail!
    await assert.rejects(
      database.approvals.putTemplateVersion({ ...v1StillIntact!, name: "Tampered V1" }),
      "DB repository MUST refuse overwriting an existing template version row",
    );

    // -------------------------------------------------------------------------
    // Finding #4: Persisted read-only Bases reporting sync + non-empty table protection + tampering refusal after reopen!
    const existingBase = await ok<{ id: string }>("office.document.create", { name: "Mixed Reporting Base", kind: "base" }, ada);
    const initialRead = await ok<{ table: string; fields: { name: string }[] }>("office.base.read", { id: existingBase.id }, ada);
    const firstFieldName = initialRead.fields[0].name;
    // Populate the existing default table so it is NON-EMPTY!
    await ok("office.base.write", {
      id: existingBase.id,
      table: initialRead.table,
      records: [{ values: { [firstFieldName]: "Unrelated Existing Row" } }],
    }, ada);

    const syncRes = await ok<{ fileId: string; tableId: string; tableName: string; syncedCount: number; readOnlyLocked: boolean; lockedRecordIds: string[] }>(
      "approvals.reporting.sync",
      { templateId: negExpTpl.id, baseFileId: existingBase.id, tableName: "Audit Synced Claims" },
      ada,
    );
    assert.equal(syncRes.tableName, "Audit Synced Claims", "MUST create a new table rather than overwriting non-empty existingTables[0]");
    assert.equal(syncRes.readOnlyLocked, true, "readOnlyLocked MUST be verified true from persisted BASE_OBJECT_PERMISSION_PLUGIN");
    assert.ok(syncRes.lockedRecordIds.length >= 1);

    // Reopen the Base via office.base.read: confirm original table untouched AND reporting table populated!
    const origTableAfter = await ok<{ records: { values: Record<string, unknown> }[] }>(
      "office.base.read",
      { id: existingBase.id, table: initialRead.table },
      ada,
    );
    assert.equal(origTableAfter.records.length, 1, "original non-empty table MUST remain untouched");
    const lockedRecId = syncRes.lockedRecordIds[0];

    // Tampering (update) and deletion via office.base.write after reopen MUST be refused with 403!
    assert.equal(
      (await capability("office.base.write", {
        id: existingBase.id,
        table: syncRes.tableName,
        records: [{ id: lockedRecId, values: { Status: "approved" } }],
      }, ada)).status,
      403,
      "Editing a read-only synced approval record MUST be refused with 403 after reopen",
    );
    assert.equal(
      (await capability("office.base.write", {
        id: existingBase.id,
        table: syncRes.tableName,
        delete: [lockedRecId],
      }, ada)).status,
      403,
      "Deleting a read-only synced approval record MUST be refused with 403 after reopen",
    );
    assert.equal(
      (await capability("office.base.reshape", {
        id: existingBase.id,
        change: "delete_table",
        table: syncRes.tableName,
      }, ada)).status,
      403,
      "Deleting a table containing read-only synced approval records MUST be refused with 403",
    );

    // Live WebSocket collaboration (`apply-base-json1`) MUST ALSO refuse mutating or deleting synced approval reporting rows!
    const adaCollabCtx: ExecutionContext = {
      workspace: orgId,
      role: "owner",
      actor: { id: adaId, name: "Ada Lovelace", kind: "person" },
      scopes: ["read", "write", "admin"],
      channel: "page",
      requestId: randomUUID(),
    };
    const adaCollabCaller = { workspace: orgId, user: adaId, context: adaCollabCtx };
    const openedBase = await collaboration.open(adaCollabCaller, existingBase.id);
    const snapBase = await collaboration.read(adaCollabCaller, existingBase.id);
    const syncedTableSnap = (snapBase.snapshot as {
      tables?: Record<string, { fieldOrder?: string[]; records?: Record<string, { values?: Record<string, unknown> }> }>;
    }).tables?.[syncRes.tableId];
    const targetFieldId = syncedTableSnap?.fieldOrder?.[0] ?? "fld0";
    await assert.rejects(
      () => collaboration.submit(
        adaCollabCaller,
        existingBase.id,
        [{
          id: "base.mutation.apply-base-json1",
          params: {
            unitId: existingBase.id,
            op: [
              "tables",
              syncRes.tableId,
              ["records", lockedRecId, "values", targetFieldId, { r: "old", i: "Collab tampered approval row" }],
            ],
          },
        }],
        openedBase.revision,
      ),
      /locked|permission/i,
      "Live collaboration apply-base-json1 MUST refuse editing synced approval reporting row",
    );
    await assert.rejects(
      () => collaboration.submit(
        adaCollabCaller,
        existingBase.id,
        [{
          id: "base.mutation.apply-base-json1",
          params: {
            unitId: existingBase.id,
            op: ["tables", syncRes.tableId, "cellData", "0", "0", { i: { v: "Collab cellData bypass", t: 1 } }],
          },
        }],
        openedBase.revision,
      ),
      /locked|permission/i,
      "Live collaboration apply-base-json1 MUST refuse raw cellData tamper on synced approval reporting table",
    );

    // Round 1 Finding #3: Second `approvals.reporting.sync` after status transition (`pending` -> `approved`)
    // MUST succeed cleanly (trusted server sync skips ONLY approval locks), update the row to `approved`, AND keep it locked
    // against direct `office.base.write` AND WebSocket `apply-base-json1` (even if `reportingBaseFileId` is later cleared)!
    await ok("approvals.request.decide", { id: eurExpReq.id, decision: "approved", comment: "Approved for second sync" }, linus.headers);
    const secondSyncRes = await ok<{ fileId: string; tableId: string; tableName: string; syncedCount: number; readOnlyLocked: boolean; lockedRecordIds: string[] }>(
      "approvals.reporting.sync",
      { templateId: negExpTpl.id, baseFileId: existingBase.id, tableName: "Audit Synced Claims" },
      ada,
    );
    assert.equal(secondSyncRes.readOnlyLocked, true);
    assert.ok(secondSyncRes.syncedCount >= 1);
    const tableAfterSecondSync = await ok<{ records: { id: string; values: Record<string, unknown> }[] }>(
      "office.base.read",
      { id: existingBase.id, table: secondSyncRes.tableName },
      ada,
    );
    const syncedRowAfter = tableAfterSecondSync.records.find((r) => r.id === lockedRecId);
    assert.ok(syncedRowAfter, "previously synced approval row must still exist after second sync");
    assert.equal(syncedRowAfter.values.Status, "approved", "second reporting sync MUST update Status from pending to approved");
    assert.equal(
      (await capability("office.base.write", {
        id: existingBase.id,
        table: secondSyncRes.tableName,
        records: [{ id: lockedRecId, values: { Status: "declined" } }],
      }, ada)).status,
      403,
      "Synced approval row MUST remain locked against office.base.write after second sync",
    );
    const reopenedAfterSecondSync = await collaboration.open(adaCollabCaller, existingBase.id);
    await assert.rejects(
      () => collaboration.submit(
        adaCollabCaller,
        existingBase.id,
        [{
          id: "base.mutation.apply-base-json1",
          params: {
            unitId: existingBase.id,
            op: ["tables", secondSyncRes.tableId, ["records", lockedRecId, "values", targetFieldId, { r: "old", i: "Tamper after 2nd sync" }]],
          },
        }],
        reopenedAfterSecondSync.revision,
      ),
      /locked|permission/i,
      "Synced approval row MUST remain locked against apply-base-json1 after second sync",
    );
    // Clearing reportingBaseFileId on template MUST NOT drop locks on previously synced Base rows!
    const storedNegTpl = await database.approvals.getTemplate(orgId, negExpTpl.id);
    assert.ok(storedNegTpl);
    await database.approvals.putTemplate({ ...storedNegTpl, reportingBaseFileId: null });
    assert.equal(
      (await capability("office.base.write", {
        id: existingBase.id,
        table: secondSyncRes.tableName,
        records: [{ id: lockedRecId, values: { Status: "tampered_after_unbind" } }],
      }, ada)).status,
      403,
      "Clearing template.reportingBaseFileId MUST NOT release locks on previously synced reporting rows",
    );

    // -------------------------------------------------------------------------
    // Finding #5: Resubmission auto-pass bypass MUST NOT carry Cycle 1 approvals into Cycle 2!
    const resubAutoPassTpl = await ok<ApprovalTemplateView>("approvals.template.create", {
      slug: "resub-cycle-check",
      name: "Resubmit Cycle Check",
      formSchema: {
        fields: [
          { id: "title", label: "Title", type: "short_text", required: true },
          { id: "cycle", label: "Cycle", type: "short_text", required: true },
        ],
      },
      chainSpec: {
        nodes: [{
          id: "branch-cycle",
          kind: "branch",
          branches: [{
            id: "cycle-2",
            label: "Cycle 2 route",
            when: { kind: "leaf", field: "cycle", op: "eq", value: "c2" },
            steps: [
              { id: "c2-s1", kind: "step", label: "Bob First", mode: "any_one", target: { kind: "users", userIds: [bob.id] } },
              { id: "c2-s2", kind: "step", label: "Linus Second", mode: "any_one", target: { kind: "users", userIds: [linus.id] } },
            ],
          }],
          defaultSteps: [
            { id: "c1-s1", kind: "step", label: "Linus First", mode: "any_one", target: { kind: "users", userIds: [linus.id] } },
            { id: "c1-s2", kind: "step", label: "Carol Second", mode: "any_one", target: { kind: "users", userIds: [carol.id] } },
          ],
        }],
      },
      specialCases: { duplicateApprover: "auto_pass" },
      publish: true,
    }, ada);
    const resubReq = await ok<ApprovalRequestDetail>("approvals.request.create", {
      templateId: resubAutoPassTpl.id,
      formValues: { title: "Cycle test", cycle: "c1" },
    }, grace.headers);
    // Cycle 1: Linus approves Step 0 -> Carol returns Step 1
    await ok("approvals.request.decide", { id: resubReq.id, decision: "approved" }, linus.headers);
    await ok("approvals.request.return", { id: resubReq.id, comment: "Edit for cycle 2" }, carol.headers);
    // Cycle 2: Grace resubmits -> Step 2 (Bob), Step 3 (Linus)
    await ok("approvals.request.resubmit", {
      id: resubReq.id,
      formValues: { title: "Cycle test edited", cycle: "c2" },
    }, grace.headers);
    // Bob approves Step 2 -> Step 3 (Linus) MUST become "active" (NOT "auto_passed" from Cycle 1!)
    const afterBobC2 = await ok<ApprovalRequestDetail>("approvals.request.decide", { id: resubReq.id, decision: "approved" }, bob.headers);
    assert.equal(afterBobC2.status, "pending", "Cycle 1 approval by Linus MUST NOT auto-pass Cycle 2");
    const linusC2Step = afterBobC2.steps.find((s) => s.label === "Linus Second");
    assert.equal(linusC2Step?.status, "active", "Linus MUST explicitly re-approve edited resubmitted request");

    // -------------------------------------------------------------------------
    // Finding #6: Per-approver AP3 phone/link tokens for `"all"`-mode steps & `addApprover(current_step)`!
    const allModeTpl = await ok<ApprovalTemplateView>("approvals.template.create", {
      slug: "all-mode-ap3",
      name: "Dual Sign-Off All Mode",
      formSchema: { fields: [{ id: "title", label: "Title", type: "short_text", required: true }] },
      chainSpec: {
        nodes: [{ id: "s1", kind: "step", label: "Both Sign Off", mode: "all", target: { kind: "users", userIds: [linus.id, carol.id] } }],
      },
      publish: true,
    }, ada);
    const allReq = await ok<ApprovalRequestDetail>("approvals.request.create", {
      templateId: allModeTpl.id,
      formValues: { title: "All-mode AP3 test" },
    }, grace.headers);
    const linusAllView = await ok<ApprovalRequestDetail>("approvals.request.get", { id: allReq.id }, linus.headers);
    const carolAllView = await ok<ApprovalRequestDetail>("approvals.request.get", { id: allReq.id }, carol.headers);
    const linusAp3 = linusAllView.steps[0].ap3RequestId!;
    const carolAp3 = carolAllView.steps[0].ap3RequestId!;
    assert.ok(linusAp3 && carolAp3 && linusAp3 !== carolAp3, "each approver on an all-mode step MUST receive a distinct AP3 request id");

    // Dynamically add Frank to current_step -> Frank MUST receive his own live AP3 request id!
    await ok("approvals.approver.add", { id: allReq.id, userId: frank.id, position: "current_step" }, linus.headers);
    const frankAllView = await ok<ApprovalRequestDetail>("approvals.request.get", { id: allReq.id }, frank.headers);
    const frankAp3 = frankAllView.steps[0].ap3RequestId!;
    assert.ok(frankAp3 && frankAp3 !== linusAp3 && frankAp3 !== carolAp3, "dynamically added approver MUST receive a fresh AP3 request id");

    // All three approve via their independent AP3 phone links!
    await ok("workspace.request.decide", { id: linusAp3, decision: "approve", reason: "Linus via phone" }, linus.headers);
    const midAll = await ok<ApprovalRequestDetail>("approvals.request.get", { id: allReq.id }, grace.headers);
    assert.equal(midAll.status, "pending", "step remains active until all co-approvers decide");
    await ok("workspace.request.decide", { id: carolAp3, decision: "approve", reason: "Carol via phone" }, carol.headers);
    await ok("workspace.request.decide", { id: frankAp3, decision: "approve", reason: "Frank via phone" }, frank.headers);
    const doneAll = await ok<ApprovalRequestDetail>("approvals.request.get", { id: allReq.id }, grace.headers);
    assert.equal(doneAll.status, "approved");

    // -------------------------------------------------------------------------
    // Finding #7: Uniform 404 oracle prevention, paused agent blocked (AGP-041), filtered copyToUserIds
    const oracleReq = await ok<ApprovalRequestDetail>("approvals.request.create", {
      templateId: negExpTpl.id,
      formValues: {
        title: "Oracle & CopyTo Test",
        currency: "USD",
        items: [{ description: "Book", category: "Edu", amount: 50 }],
      },
      copyToUserIds: [gus.id, "nonexistent-user-xyz", eve.id],
    }, grace.headers);
    // Guest and nonexistent user filtered out; active member Eve preserved!
    assert.deepEqual(oracleReq.copyTo.map((c) => c.userId), [eve.id], "guest and invalid copyToUserIds MUST be filtered out");

    // Unauthorized Bob gets uniform 404 on decide, return, resubmit, and withdraw (zero status/existence leak!)
    assert.equal((await capability("approvals.request.decide", { id: oracleReq.id, decision: "approved" }, bob.headers)).status, 404);
    assert.equal((await capability("approvals.request.return", { id: oracleReq.id, comment: "Nope" }, bob.headers)).status, 404);
    assert.equal((await capability("approvals.request.resubmit", { id: oracleReq.id, formValues: {} }, bob.headers)).status, 404);
    assert.equal((await capability("approvals.request.withdraw", { id: oracleReq.id }, bob.headers)).status, 404);

    // Paused personal agent (AGP-041) with active AX1 delegation MUST be refused with 403!
    await ok("identity.agent.pause", {}, linus.headers);
    await assert.rejects(
      registry.execute("approvals.request.decide", { id: oracleReq.id, decision: "approved" }, linusAgentCtx),
      (err: { code?: string }) => err.code === "forbidden",
      "Paused personal agent with active AX1 delegation MUST NOT approve requests",
    );
    await ok("identity.agent.resume", {}, linus.headers);

    // -------------------------------------------------------------------------
    // Finding #8: BP21 Retention uses `app: "approvals"` and preserves holds on copyTo / away delegate / original approver!
    await ok("approvals.request.decide", { id: oracleReq.id, decision: "approved" }, linus.headers);
    const storedOracle = (await database.approvals.getRequest(orgId, oracleReq.id))!;
    await database.approvals.putRequest({
      ...storedOracle,
      createdAt: Date.now() - 400 * 86_400_000,
      completedAt: Date.now() - 400 * 86_400_000,
    });
    // Place legal hold specifically on app: "approvals" targeting copy-to recipient Eve!
    await ok("admin.retention.hold.create", {
      name: "Approvals CopyTo Hold",
      app: "approvals",
      targetUsers: [eve.id],
      reason: "Hold approvals where Eve is copied",
    }, ada);
    // Also create a second completed request NOT under any hold -> should be purged!
    const purgeableReq = await ok<ApprovalRequestDetail>("approvals.request.create", {
      templateId: negExpTpl.id,
      formValues: {
        title: "Purgeable Old Claim",
        currency: "USD",
        items: [{ description: "Pen", category: "Office", amount: 10 }],
      },
    }, grace.headers);
    await ok("approvals.request.decide", { id: purgeableReq.id, decision: "approved" }, linus.headers);
    const storedPurgeable = (await database.approvals.getRequest(orgId, purgeableReq.id))!;
    await database.approvals.putRequest({
      ...storedPurgeable,
      createdAt: Date.now() - 400 * 86_400_000,
      completedAt: Date.now() - 400 * 86_400_000,
    });
    const retSweep = await ok<{ inspected: number; preservedByHoldOrRule: number; purged: number; preservedIds: string[] }>(
      "approvals.retention.sweep",
      { olderThanDays: 30, dryRun: false },
      ada,
    );
    assert.ok(retSweep.preservedIds.includes(oracleReq.id), "app=approvals hold on copy-to recipient Eve MUST preserve request");
    assert.ok(!retSweep.preservedIds.includes(purgeableReq.id), "unheld request MUST be purged");
    assert.equal(retSweep.purged, 1);
    assert.equal(await database.approvals.getRequest(orgId, purgeableReq.id), undefined);

    // -------------------------------------------------------------------------
    // Finding #9: Stale Chat card from Step 0 CANNOT decide Step 1!
    const twoStepSameUserTpl = await ok<ApprovalTemplateView>("approvals.template.create", {
      slug: "stale-card-check",
      name: "Two Step Stale Card",
      formSchema: { fields: [{ id: "title", label: "Title", type: "short_text", required: true }] },
      chainSpec: {
        nodes: [
          { id: "s1", kind: "step", label: "Step 1 Linus", mode: "any_one", target: { kind: "users", userIds: [linus.id] } },
          { id: "s2", kind: "step", label: "Step 2 Linus", mode: "any_one", target: { kind: "users", userIds: [linus.id] } },
        ],
      },
      specialCases: { duplicateApprover: "ask_again" },
      publish: true,
    }, ada);
    const staleCardReq = await ok<ApprovalRequestDetail>("approvals.request.create", {
      templateId: twoStepSameUserTpl.id,
      formValues: { title: "Stale card test" },
    }, grace.headers);
    const step0Id = staleCardReq.steps[0].id;
    const step0MsgId = `approval-card:${staleCardReq.id}:${step0Id}:${linus.id}`;
    const deliveredStep0Card = await database.approvals.getChatCard(orgId, step0MsgId);
    assert.ok(deliveredStep0Card, "Built-in Chat automatically delivers the interactive approval card to Linus");
    const step0ConvId = deliveredStep0Card.conversationId;
    const linusCtx: ExecutionContext = {
      workspace: orgId,
      role: "member",
      scopes: ["read", "write"],
      channel: "http",
      requestId: randomUUID(),
      actor: { id: linus.id, name: "Linus Torvalds", kind: "person" },
    };
    const stateBefore = await cardActions.cardState(linusCtx, { requestId: staleCardReq.id, messageId: step0MsgId, conversationId: step0ConvId });
    assert.equal(stateBefore?.canDecide, true);
    await cardActions.decideFromCard(linusCtx, { requestId: staleCardReq.id, messageId: step0MsgId, conversationId: step0ConvId, decision: "approved" });
    // Now Step 1 is active (also assigned to Linus!), but Step 0's card MUST be stale (`canDecide: false`) and rejected!
    const stateStale = await cardActions.cardState(linusCtx, { requestId: staleCardReq.id, messageId: step0MsgId, conversationId: step0ConvId });
    assert.equal(stateStale?.canDecide, false, "completed Step 0 card MUST show canDecide: false even when same user is active on Step 1");
    await assert.rejects(
      cardActions.decideFromCard(linusCtx, { requestId: staleCardReq.id, messageId: step0MsgId, conversationId: step0ConvId, decision: "approved" }),
      (err: { code?: string }) => err.code === "conflict",
      "Replaying stale Step 0 card MUST be rejected with conflict",
    );

    // -------------------------------------------------------------------------
    // Finding #10: Runtime SoD catches prior-step held roles via `orgRoles.rolesHeldBy` & `addApprover`!
    // Assign Bob conflicting roles across two disjoint departments (allowed at assignment time, caught at approval runtime!).
    await ok("organization.role.holder.assign", { roleId: procRoleId, userId: bob.id, departmentId: engDeptId }, ada);
    await ok("organization.role.holder.assign", { roleId: finRoleId, userId: bob.id, departmentId: finDeptId }, ada);
    const sodRuntimeTpl = await ok<ApprovalTemplateView>("approvals.template.create", {
      slug: "runtime-sod-check",
      name: "Runtime SoD Check",
      formSchema: { fields: [{ id: "title", label: "Title", type: "short_text", required: true }] },
      chainSpec: {
        nodes: [
          { id: "s1", kind: "step", label: "First Review", mode: "any_one", target: { kind: "users", userIds: [bob.id] } },
          { id: "s2", kind: "step", label: "Second Review", mode: "any_one", target: { kind: "users", userIds: [carol.id] } },
        ],
      },
      specialCases: { separationOfDuties: { enforceRoleConflicts: true, blockSubmitterAsApprover: true } },
      publish: true,
    }, ada);
    const sodReq = await ok<ApprovalRequestDetail>("approvals.request.create", {
      templateId: sodRuntimeTpl.id,
      formValues: { title: "Runtime SoD test" },
    }, grace.headers);
    await ok("approvals.request.decide", { id: sodReq.id, decision: "approved" }, bob.headers);
    // Attempting to dynamically add Bob to Step 2 MUST be refused due to BP57B SoD conflict!
    assert.equal(
      (await capability("approvals.approver.add", { id: sodReq.id, userId: bob.id, position: "current_step" }, carol.headers)).status,
      403,
      "addApprover MUST refuse user holding conflicting SoD roles from an earlier step",
    );

    // -------------------------------------------------------------------------
    // Finding #11: Delegated department admin lists ONLY own department drafts + receives `canManageTemplates: true`!
    const deptRole = await ok<{ id: string }>("admin.role.create", {
      name: "Eng Dept Approval Manager",
      description: "Scoped to Engineering",
      privileges: ["approvals.templates.manage"],
    }, ada);
    await ok("admin.role.assignment.assign", {
      roleId: deptRole.id,
      principalKind: "user",
      principalId: eve.id,
      scopeKind: "department",
      scopes: [{ departmentId: engDeptId, includeDescendants: true }],
    }, ada);
    const engDraft = await ok<ApprovalTemplateView>("approvals.template.create", {
      slug: "eng-draft-only",
      name: "Eng Secret Draft",
      scopeDepartmentId: engDeptId,
      formSchema: { fields: [{ id: "x", label: "X", type: "short_text" }] },
      chainSpec: { nodes: [{ id: "s1", kind: "step", label: "M", mode: "any_one", target: { kind: "users", userIds: [linus.id] } }] },
      publish: false,
    }, ada);
    const finDraft = await ok<ApprovalTemplateView>("approvals.template.create", {
      slug: "fin-draft-only",
      name: "Fin Secret Draft",
      scopeDepartmentId: finDeptId,
      formSchema: { fields: [{ id: "x", label: "X", type: "short_text" }] },
      chainSpec: { nodes: [{ id: "s1", kind: "step", label: "M", mode: "any_one", target: { kind: "users", userIds: [carol.id] } }] },
      publish: false,
    }, ada);
    const orgDraft = await ok<ApprovalTemplateView>("approvals.template.create", {
      slug: "org-draft-only",
      name: "Org Secret Draft",
      scopeDepartmentId: null,
      formSchema: { fields: [{ id: "x", label: "X", type: "short_text" }] },
      chainSpec: { nodes: [{ id: "s1", kind: "step", label: "M", mode: "any_one", target: { kind: "users", userIds: [adaId] } }] },
      publish: false,
    }, ada);
    const eveList = await ok<{ templates: ApprovalTemplateView[]; canManageTemplates?: boolean }>(
      "approvals.template.list",
      { includeAll: true },
      eve.headers,
    );
    assert.equal(eveList.canManageTemplates, true, "delegated dept admin MUST receive canManageTemplates: true");
    assert.equal(eveList.templates.find(tpl => tpl.id === engDraft.id)?.canEdit, true);
    assert.ok(eveList.templates.filter(tpl => !tpl.scopeDepartmentId).every(tpl => !tpl.canEdit));
    const submitter = await ok<{ templates: ApprovalTemplateView[] }>("approvals.template.list", { includeAll: true }, frank.headers);
    assert.ok(submitter.templates.every(tpl => !tpl.canEdit), "reading a template cannot authorize changes");
    assert.ok(eveList.templates.some((tpl) => tpl.id === engDraft.id), "dept admin MUST see own department draft");
    assert.ok(!eveList.templates.some((tpl) => tpl.id === finDraft.id), "dept admin MUST NOT see other department draft");
    assert.ok(!eveList.templates.some((tpl) => tpl.id === orgDraft.id), "dept admin MUST NOT see org-wide draft");
    assert.equal((await capability("approvals.template.get", { id: finDraft.id }, eve.headers)).status, 404);
    assert.equal((await capability("approvals.template.get", { id: orgDraft.id }, eve.headers)).status, 404);

    // -------------------------------------------------------------------------
    // Finding #12: `approvals.delegate.set` response shape `{ delegate: ApprovalDelegateView | null }`!
    const setDelRes = await ok<{ delegate: { delegateUserId: string } | null }>("approvals.delegate.set", {
      delegateUserId: frank.id,
      startsAt: Date.now() - 3_600_000,
      endsAt: Date.now() + 86_400_000,
      reason: "Out of office",
    }, carol.headers);
    assert.equal(setDelRes.delegate?.delegateUserId, frank.id);
    const clearDelRes = await ok<{ delegate: null }>("approvals.delegate.set", { active: false }, carol.headers);
    assert.equal(clearDelRes.delegate, null);

    // -------------------------------------------------------------------------
    // Finding #13: `approvals.timeouts.sweep` reminds, escalates (withdrawing stale AP3 & issuing fresh AP3), and expires!
    const slaEscTpl = await ok<ApprovalTemplateView>("approvals.template.create", {
      slug: "sla-escalate-tpl",
      name: "SLA Escalation Template",
      formSchema: { fields: [{ id: "title", label: "Title", type: "short_text", required: true }] },
      chainSpec: { nodes: [{ id: "s1", kind: "step", label: "Manager", mode: "any_one", target: { kind: "users", userIds: [linus.id] } }] },
      timeoutConfig: { remindAfterHours: 1, escalateAfterHours: 2, action: "escalate_next_level" },
      templateAdminIds: [adaId],
      publish: true,
    }, ada);
    const slaReq = await ok<ApprovalRequestDetail>("approvals.request.create", {
      templateId: slaEscTpl.id,
      formValues: { title: "SLA Escalation Check" },
    }, grace.headers);
    const staleLinusAp3 = (await ok<ApprovalRequestDetail>("approvals.request.get", { id: slaReq.id }, linus.headers)).steps[0].ap3RequestId!;
    assert.ok(staleLinusAp3);

    // At +1.5h: reminder fires (no escalation yet)
    const remindSweep = await ok<{ reminded: number; escalated: number; expired: number }>(
      "approvals.timeouts.sweep",
      { atMs: slaReq.createdAt + Math.round(1.5 * 3_600_000) },
      ada,
    );
    assert.ok(remindSweep.reminded >= 1);
    assert.equal(remindSweep.escalated, 0);

    // At +3h: escalation fires -> reassigns to next-level manager (Carol), withdraws stale AP3, issues fresh AP3!
    const escSweep = await ok<{ reminded: number; escalated: number; expired: number }>(
      "approvals.timeouts.sweep",
      { atMs: slaReq.createdAt + 3 * 3_600_000 },
      ada,
    );
    assert.ok(escSweep.escalated >= 1);
    const escalatedDetail = await ok<ApprovalRequestDetail>("approvals.request.get", { id: slaReq.id }, carol.headers);
    assert.ok(escalatedDetail.steps[0].assignedUsers.some((u) => u.userId === carol.id), "escalated to Linus's manager Carol");
    assert.ok(escalatedDetail.steps[0].ap3RequestId && escalatedDetail.steps[0].ap3RequestId !== staleLinusAp3, "fresh AP3 issued for escalated approver");
    // Stale AP3 request for Linus MUST be withdrawn (deciding fails)!
    assert.notEqual(
      (await capability("workspace.request.decide", { id: staleLinusAp3, decision: "approve" }, linus.headers)).status,
      200,
      "stale AP3 request MUST be withdrawn after timeout escalation",
    );

    // Also verify `action: "expire"` expires the request cleanly!
    const slaExpireTpl = await ok<ApprovalTemplateView>("approvals.template.create", {
      slug: "sla-expire-tpl",
      name: "SLA Expire Template",
      formSchema: { fields: [{ id: "title", label: "Title", type: "short_text", required: true }] },
      chainSpec: { nodes: [{ id: "s1", kind: "step", label: "Manager", mode: "any_one", target: { kind: "users", userIds: [linus.id] } }] },
      timeoutConfig: { remindAfterHours: 1, escalateAfterHours: 2, action: "expire" },
      publish: true,
    }, ada);
    const expReq = await ok<ApprovalRequestDetail>("approvals.request.create", {
      templateId: slaExpireTpl.id,
      formValues: { title: "SLA Expire Check" },
    }, grace.headers);
    const expireSweep = await ok<{ reminded: number; escalated: number; expired: number }>(
      "approvals.timeouts.sweep",
      { atMs: expReq.createdAt + 3 * 3_600_000 },
      ada,
    );
    assert.ok(expireSweep.expired >= 1);
    const expiredDetail = await ok<ApprovalRequestDetail>("approvals.request.get", { id: expReq.id }, grace.headers);
    assert.equal(expiredDetail.status, "expired");

    // -------------------------------------------------------------------------
    // Finding #14: Guests & Service Accounts hidden via `availability` in catalog/MCP AND refused on direct execution!
    const svcIssue = await ok<{ account: { id: string }; credential: { secret?: string } }>(
      "identity.serviceaccount.create",
      { name: "Approvals Test Bot", purpose: "Verify service account isolation", responsible: adaId },
      ada,
    );
    const basicAuth = Buffer.from(`${encodeURIComponent(svcIssue.account.id)}:${encodeURIComponent(svcIssue.credential.secret!)}`).toString("base64");
    const tokenRes = await server.call(
      "POST",
      "/workspace-api/oauth/token",
      "grant_type=client_credentials",
      { authorization: `Basic ${basicAuth}`, "content-type": "application/x-www-form-urlencoded" },
    );
    assert.equal(tokenRes.status, 200, JSON.stringify(tokenRes.body));
    const svcHeaders: Headers = { authorization: `Bearer ${(tokenRes.body as { access_token: string }).access_token}` };

    // Service account MCP tools/list MUST omit all approvals_* capabilities!
    const svcMcpTools = await mcp("tools/list", {}, svcHeaders);
    const svcToolNames = ((svcMcpTools.body as { result?: { tools?: { name: string }[] } }).result?.tools ?? []).map((tool) => tool.name);
    assert.deepEqual(
      svcToolNames.filter((name) => name.startsWith("approvals_")),
      [],
      "Service account MUST NOT be offered any member/personal approvals MCP tools",
    );
    // Guest catalog MUST mark every approvals.* capability as availability.state === "unsupported"!
    const gusCatalog = await server.call("GET", "/workspace-api/capabilities", undefined, gus.headers);
    const gusApprovalsEntries = ((gusCatalog.body as { id: string; availability: { state: string } }[]) ?? [])
      .filter((entry) => entry.id.startsWith("approvals."));
    assert.ok(gusApprovalsEntries.length > 0 && gusApprovalsEntries.every((e) => e.availability.state === "unsupported"));
    // Service account catalog MUST also mark every approvals.* capability as availability.state === "unsupported"!
    const svcCatalog = await server.call("GET", "/workspace-api/capabilities", undefined, svcHeaders);
    const svcApprovalsEntries = ((svcCatalog.body as { id: string; availability: { state: string } }[]) ?? [])
      .filter((entry) => entry.id.startsWith("approvals."));
    assert.ok(svcApprovalsEntries.length > 0 && svcApprovalsEntries.every((e) => e.availability.state === "unsupported"));
    // Direct execution by service account MUST be refused!
    const svcCallRes = await capability("approvals.hub.list", { view: "all" }, svcHeaders);
    assert.ok(svcCallRes.status === 501 || svcCallRes.status === 403, `Expected service account refusal, got ${svcCallRes.status}`);

    // -------------------------------------------------------------------------
    // Owner Decision A4 Upgrade #1: Unified BP56 19-Question-Type + Multi-Section Branched Approval Form!
    const richFormTpl = await ok<ApprovalTemplateView>("approvals.template.create", {
      slug: "rich-19-type-branched-approval",
      name: "Rich 19-Type Branched Approval",
      formSchema: {
        amountFieldId: "items",
        currencyFieldId: "currency",
        defaultCurrency: "USD",
        sections: [
          { id: "sec-main", title: "Request Overview", order: 0 },
          { id: "sec-software", title: "Software Security Review", order: 1, nextAction: { kind: "goto", sectionId: "sec-budget" } },
          { id: "sec-hardware", title: "Hardware Shipping", order: 2, nextAction: { kind: "goto", sectionId: "sec-budget" } },
          { id: "sec-budget", title: "Budget & Sign-Off", order: 3, nextAction: { kind: "submit" } },
        ],
        fields: [
          {
            id: "ticketCode",
            label: "Ticket Code",
            type: "short_answer",
            sectionId: "sec-main",
            required: true,
            validation: { pattern: "^[A-Z]{2}-[0-9]{4}$", patternMessage: "Use format AB-1234." },
          },
          {
            id: "purchaseType",
            label: "Purchase Type",
            type: "multiple_choice",
            sectionId: "sec-main",
            required: true,
            options: [
              { id: "opt-sw", label: "Software", branch: { kind: "goto", sectionId: "sec-software" } },
              { id: "opt-hw", label: "Hardware", branch: { kind: "goto", sectionId: "sec-hardware" } },
            ],
          },
          {
            id: "riskScale",
            label: "Security Risk Level",
            type: "linear_scale",
            sectionId: "sec-software",
            required: true,
            scaleMin: 1,
            scaleMax: 5,
          },
          {
            id: "complianceMatrix",
            label: "Compliance Checklist",
            type: "multiple_choice_grid",
            sectionId: "sec-software",
            required: true,
            gridRows: [{ id: "r1", label: "SOC2" }, { id: "r2", label: "GDPR" }],
            gridColumns: [{ id: "c1", label: "Verified" }, { id: "c2", label: "Pending" }],
            validation: { requireOnePerRow: true },
          },
          {
            id: "shippingAddress",
            label: "Shipping Address",
            type: "paragraph",
            sectionId: "sec-hardware",
            required: true,
          },
          {
            id: "urgencyRating",
            label: "Urgency Rating",
            type: "rating",
            sectionId: "sec-budget",
            required: true,
            ratingMax: 5,
          },
          {
            id: "currency",
            label: "Currency",
            type: "dropdown",
            sectionId: "sec-budget",
            options: ["USD", "EUR"],
            defaultValue: "USD",
          },
          {
            id: "items",
            label: "Line Items",
            type: "line_items",
            sectionId: "sec-budget",
            required: true,
          },
        ],
      },
      chainSpec: {
        nodes: [
          { id: "step-mgr", kind: "step", label: "Manager Check", mode: "any_one", target: { kind: "users", userIds: [linus.id] } },
          {
            id: "branch-tier",
            kind: "branch",
            label: "Amount Routing",
            branches: [
              {
                id: "tier-high",
                label: "High value (> 3000)",
                when: { kind: "leaf", field: "amount", op: "gt", value: 3000 },
                steps: [
                  { id: "step-vp", kind: "step", label: "VP Finance Sign-Off", mode: "any_one", target: { kind: "users", userIds: [carol.id] } },
                ],
              },
            ],
            defaultSteps: [],
          },
        ],
      },
      publish: true,
    }, ada);
    assert.ok(richFormTpl.flowId, "Published approval template MUST be bound to a compiled backing Flow");

    // Shared validator rejects invalid regex on short_answer!
    const badRegexRes = await capability("approvals.request.create", {
      templateId: richFormTpl.id,
      formValues: {
        ticketCode: "bad-code",
        purchaseType: "Software",
        riskScale: 3,
        complianceMatrix: { r1: "c1", r2: "c1" },
        urgencyRating: 4,
        currency: "USD",
        items: [{ description: "License", amount: 4200 }],
      },
    }, grace.headers);
    assert.equal(badRegexRes.status, 412, "Shared BP56 validator MUST reject invalid regex pattern on approval form");

    // Shared validator evaluates section branching: choosing "Software" skips required "shippingAddress" in sec-hardware!
    const richReq = await ok<ApprovalRequestDetail>("approvals.request.create", {
      templateId: richFormTpl.id,
      title: "SaaS Enterprise Renewal",
      formValues: {
        ticketCode: "SW-4200",
        purchaseType: "Software",
        riskScale: 2,
        complianceMatrix: { r1: "c1", r2: "c1" },
        urgencyRating: 4,
        currency: "USD",
        items: [{ description: "Annual SaaS Seat Pack", quantity: 2, unitPrice: 2100 }],
      },
    }, grace.headers);
    assert.equal((richReq.formValues.items as { total: number }).total, 4200, "Line-item total MUST be server-computed cleanly");
    const summary = await ok<{ summary: string }>("approvals.request.summarize", { id: richReq.id }, grace.headers);
    assert.ok(summary.summary.includes("$4,200.00"), "the summary uses the verified total of structured line items");
    assert.equal(richReq.steps.length, 2, "Conditional branch amount > 3000 MUST expand 2 approval steps (Manager + VP Finance)");

    // -------------------------------------------------------------------------
    // Owner Decision A4 Upgrade #2: Approval Chains Execute on the REAL Flows Engine Runner!
    assert.ok(richReq.flowId, "Approval request detail MUST expose real backing flowId");
    assert.ok(richReq.flowRunId, "Approval request detail MUST expose real Flows engine flowRunId");

    const waitForFlowRun = async (runId: string, predicate: (run: { state: string }) => boolean | Promise<boolean>, label: string) => {
      const deadline = Date.now() + 8000;
      let latest = await database.automation.documentRun(orgId, runId);
      while (Date.now() < deadline) {
        if (latest && (await predicate(latest))) return latest;
        await new Promise((r) => setTimeout(r, 40));
        latest = await database.automation.documentRun(orgId, runId);
      }
      assert.fail(`Timed out waiting for Flow run ${runId} (${label}); last state=${latest?.state}, error=${JSON.stringify(latest?.error)}`);
    };

    // 1. Flow run starts and pauses cleanly in `waiting` state at Step 1 (Manager Check)!
    assert.ok(richReq.flowId?.startsWith("approval-flow:"), "Compiled approval template flow MUST be internal repository-backed, never a user-shareable Drive file");
    const runAtStep1 = await waitForFlowRun(richReq.flowRunId!, (r) => r.state === "waiting", "waiting at step 1");
    assert.equal(runAtStep1.flow, richReq.flowId);

    // Round 1 Finding #1: Private approval Flow runs MUST NEVER leak or be cancellable/resumable via generic Flows APIs
    // (for removed/current template admins, Drive readers, waiting Step 2 approvers, or outsiders)!
    for (const caller of [ada, bob.headers, carol.headers, linus.headers, grace.headers]) {
      assert.equal((await capability("automation.run.get", { id: richReq.flowRunId! }, caller)).status, 404, "automation.run.get MUST return 404 on approval Flow runs");
      assert.equal((await capability("automation.run.cancel", { id: richReq.flowRunId! }, caller)).status, 404, "automation.run.cancel MUST return 404 on approval Flow runs");
      assert.equal((await capability("automation.run.resume", { id: richReq.flowRunId! }, caller)).status, 404, "automation.run.resume MUST return 404 on approval Flow runs");
      const listedRuns = await ok<{ id: string }[]>("automation.run.list", {}, caller);
      assert.equal(listedRuns.some((r) => r.id === richReq.flowRunId), false, "automation.run.list MUST omit approval Flow runs");
    }
    const adminFlows = await ok<{ id: string }[]>("automation.admin.flow.list", {}, ada);
    assert.equal(adminFlows.some((f) => f.id === richReq.flowId), false, "automation.admin.flow.list MUST exclude internal approval template flows");
    const stepsAt1 = await database.automation.steps(richReq.flowRunId!);
    assert.ok(
      stepsAt1.some((s) => s.state === "waiting" && s.name.startsWith("wait_step_mgr")),
      "Flows engine MUST be paused at the compiled wait_step_mgr step",
    );
    // Backing approval flow waits MUST NOT duplicate as separate "flow" items in approvals.hub.list!
    const linusHub = await ok<{ items: ApprovalHubItem[] }>("approvals.hub.list", { view: "awaiting_me" }, linus.headers);
    assert.equal(
      linusHub.items.filter((i) => i.kind === "flow" && i.flowRunId === richReq.flowRunId).length,
      0,
      "Backing approval flow step MUST NOT duplicate as a separate kind=flow hub item",
    );

    // 2. Linus approves Step 1 -> Flows engine resumes, evaluates conditional switch (amount > 3000), and pauses at Step 2 (VP Finance)!
    await ok("approvals.request.decide", { id: richReq.id, decision: "approved", comment: "LGTM" }, linus.headers);
    const runAtStep2 = await waitForFlowRun(
      richReq.flowRunId!,
      async (r) => {
        if (r.state !== "waiting") return false;
        const st = await database.automation.steps(richReq.flowRunId!);
        return st.some((s) => s.state === "waiting" && s.name.startsWith("wait_step_vp"));
      },
      "waiting at conditional branch step 2",
    );
    assert.equal(runAtStep2.state, "waiting");

    // 3. Carol approves Step 2 -> Flows engine finishes the workflow run cleanly (`state === "done"`)!
    const finalApproval = await ok<ApprovalRequestDetail>(
      "approvals.request.decide",
      { id: richReq.id, decision: "approved", comment: "VP Approved" },
      carol.headers,
    );
    assert.equal(finalApproval.status, "approved");
    const runDone = await waitForFlowRun(richReq.flowRunId!, (r) => r.state === "done", "completed flow run");
    assert.equal(runDone.state, "done", "Real Flows engine run MUST reach state=done after final approval");
    const finalFlowSteps = await database.automation.steps(richReq.flowRunId!);
    assert.ok(
      finalFlowSteps.some((s) => s.state === "done" && (s.output as { stepId?: string } | undefined)?.stepId === richReq.steps[0].id),
      "Step 1 outcome MUST be persisted in Flow run step history",
    );
    assert.ok(
      finalFlowSteps.some((s) => s.state === "done" && (s.output as { stepId?: string } | undefined)?.stepId === richReq.steps[1].id),
      "Step 2 outcome MUST be persisted in Flow run step history",
    );

    // -------------------------------------------------------------------------
    // Part K Attention Payload on Approval Notifications (P1 vs P0, Approve/Reject actions, secondLevelLinks)
    const linusAttention = await ok<{
      items: {
        kind: string;
        level: string;
        decision: boolean;
        resource?: { id: string };
        actions?: { id: string; capability: string; input?: { id?: string; decision?: string } }[];
        secondLevelLinks?: { kind: string; label: string; href: string }[];
      }[];
    }>("notifications.attention.list", { limit: 100 }, linus.headers);
    const richAttn = linusAttention.items.find((item) => item.resource?.id === richReq.id && item.kind === "approvals.request.assigned");
    assert.ok(richAttn, "Approval assignment MUST emit a structured Part K attention item with kind=approvals.request.assigned");
    assert.equal(richAttn.level, "P1", "Regular 72h approval deadline MUST default to P1");
    assert.equal(richAttn.decision, true);
    assert.ok(
      richAttn.actions?.some((a) => a.capability === "approvals.request.decide" && a.input?.decision === "approved") &&
      richAttn.actions?.some((a) => a.capability === "approvals.request.decide" && a.input?.decision === "declined"),
      "Attention item MUST expose Approve and Reject actions bound to approvals.request.decide",
    );
    assert.ok(
      richAttn.secondLevelLinks?.some((l) => l.label === "Open the approval" && l.href === `/#/approvals/${richReq.id}`),
      "Attention item MUST include Open the approval in secondLevelLinks",
    );

    // Due-today approval step MUST automatically elevate to P0!
    const urgentTpl = await ok<ApprovalTemplateView>("approvals.template.create", {
      slug: "urgent-p0-attention",
      name: "Urgent P0 Approval",
      formSchema: { fields: [{ id: "title", label: "Title", type: "short_text", required: true }] },
      chainSpec: { nodes: [{ id: "u1", kind: "step", label: "Immediate Sign-Off", mode: "any_one", target: { kind: "users", userIds: [linus.id] } }] },
      timeoutConfig: { remindAfterHours: 0.0005, escalateAfterHours: 0.001, action: "escalate_template_admins" },
      publish: true,
    }, ada);
    const urgentReq = await ok<ApprovalRequestDetail>("approvals.request.create", {
      templateId: urgentTpl.id,
      formValues: { title: "Due Today Wire Release" },
    }, grace.headers);
    const linusUrgentAttn = await ok<{
      items: { kind: string; level: string; resource?: { id: string } }[];
    }>("notifications.attention.list", { limit: 100 }, linus.headers);
    const p0Item = linusUrgentAttn.items.find((item) => item.resource?.id === urgentReq.id && item.kind === "approvals.request.assigned");
    assert.ok(p0Item, "Due-today approval MUST emit Part K attention item");
    assert.equal(p0Item.level, "P0", "Approval step due today/overdue MUST automatically elevate to P0");

    // -------------------------------------------------------------------------
    // Round 1 Finding #2: Multi-level DoA (`until_approval_limit` expanding `:doa:1` + `:doa:2`) AND dynamic
    // `approvals.request.add_approver(after_current)` execute end-to-end on the REAL Flows engine runner!
    const doaFlowTpl = await ok<ApprovalTemplateView>("approvals.template.create", {
      slug: "purchase-doa-flows-runner",
      name: "Purchase Request DoA on Flows",
      formSchema: {
        amountFieldId: "totalAmount",
        currencyFieldId: "currency",
        defaultCurrency: "USD",
        fields: [
          { id: "title", label: "Title", type: "short_text", required: true },
          { id: "currency", label: "Currency", type: "dropdown", options: ["USD"], defaultValue: "USD" },
          { id: "items", label: "Items", type: "line_items", totalFieldId: "totalAmount", required: true },
          { id: "totalAmount", label: "Total", type: "currency" },
        ],
      },
      chainSpec: {
        nodes: [{
          id: "doa-step",
          kind: "step",
          label: "DoA Manager Chain",
          mode: "any_one",
          target: { kind: "manager_chain", stopRule: { kind: "until_approval_limit", source: "manager_chain", maxLevels: 5, currency: "USD" } },
        }],
      },
      publish: true,
    }, ada);
    // Grace submits $25,000 -> expands to Level 1 (Linus, limit 10k, `:doa:1`) -> Level 2 (Carol, limit 50k, `:doa:2`)!
    const doaReq = await ok<ApprovalRequestDetail>("approvals.request.create", {
      templateId: doaFlowTpl.id,
      title: "GPU Cluster Purchase",
      formValues: {
        title: "GPU Cluster Purchase",
        currency: "USD",
        items: [{ description: "GPU Nodes", quantity: 5, unitPrice: 5000 }],
        totalAmount: 1, // Tampered client total MUST be overwritten to 25000!
      },
    }, grace.headers);
    assert.equal(doaReq.formValues.totalAmount, 25000);
    assert.equal(doaReq.steps.length, 2, "DoA chain MUST expand 2 levels (Linus -> Carol)");
    assert.ok(doaReq.flowRunId, "DoA request MUST start a real Flows engine run");

    // 1. Flow run pauses in `waiting` at expanded Level 1 (Linus)!
    await waitForFlowRun(doaReq.flowRunId!, (r) => r.state === "waiting", "DoA waiting at level 1");

    // 2. Linus dynamically inserts Frank `after_current` BEFORE approving Level 1!
    const withAdded = await ok<ApprovalRequestDetail>("approvals.approver.add", {
      id: doaReq.id,
      userId: frank.id,
      position: "after_current",
      label: "Security Architecture Review",
      note: "Needs security review before CFO sign-off",
    }, linus.headers);
    assert.equal(withAdded.steps.length, 3);
    const insertedStepId = withAdded.steps[1].id;

    // 3. Linus approves Level 1 -> Flow run MUST stay `waiting` on inserted step (Frank), NOT complete early!
    await ok("approvals.request.decide", { id: doaReq.id, decision: "approved", comment: "Mgr ok" }, linus.headers);
    await waitForFlowRun(
      doaReq.flowRunId!,
      async (r) => {
        if (r.state !== "waiting") return false;
        const st = await database.automation.steps(doaReq.flowRunId!);
        return st.some((s) => s.state === "done" && (s.output as { stepId?: string } | undefined)?.stepId === doaReq.steps[0].id);
      },
      "DoA waiting on dynamically inserted after_current step (Frank)",
    );

    // 4. Frank approves inserted step -> Flow run MUST advance to Level 2 (Carol) and stay `waiting`!
    await ok("approvals.request.decide", { id: doaReq.id, decision: "approved", comment: "Security ok" }, frank.headers);
    await waitForFlowRun(
      doaReq.flowRunId!,
      async (r) => {
        if (r.state !== "waiting") return false;
        const st = await database.automation.steps(doaReq.flowRunId!);
        return st.some((s) => s.state === "done" && (s.output as { stepId?: string } | undefined)?.stepId === insertedStepId);
      },
      "DoA waiting on Level 2 (Carol)",
    );

    // 5. Carol approves Level 2 -> Flow run completes (`state === "done"`) with all 3 steps persisted!
    const doaFinal = await ok<ApprovalRequestDetail>("approvals.request.decide", { id: doaReq.id, decision: "approved", comment: "CFO ok" }, carol.headers);
    assert.equal(doaFinal.status, "approved");
    const doaRunDone = await waitForFlowRun(doaReq.flowRunId!, (r) => r.state === "done", "DoA + after_current completed");
    assert.equal(doaRunDone.state, "done");
    const doaFlowSteps = await database.automation.steps(doaReq.flowRunId!);
    for (const expectedId of [doaReq.steps[0].id, insertedStepId, doaReq.steps[1].id]) {
      assert.ok(
        doaFlowSteps.some((s) => s.state === "done" && (s.output as { stepId?: string } | undefined)?.stepId === expectedId),
        `Expected Flows run step history to record completion of step ${expectedId}`,
      );
    }
  });
}
