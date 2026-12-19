import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, visit, workIn } from "./support/accounts";

/*
 * BP90 — Stances in One Action (Part Z.17 E.15; DEC-AT-111, DEC-AT-112, DEC-AT-113, DEC-AT-115).
 *
 * Chrome E2E verification in model-free mode:
 *   1. Ordinary Chat messages NEVER show stance controls.
 *   2. An existing proposal links a Chat message to version 2 of an option.
 *   3. The formal record shows the 4 stance buttons (Agree, Disagree, Agree with conditions,
 *      Question) and the explicit non-voting notice: "Stances inform the decision; Ada Lovelace decides".
 *   4. Consulted Finance Lead (Grace) clicks "Agree with conditions" ("only with prepayment"), then
 *      changes to "Agree" — active stance updates while bitemporal Stance history keeps the first stance.
 *   5. Adding a thumbs-up emoji reaction adds ZERO stances, and even multiple "Agree" stances NEVER
 *      mark the decision as "decided" (it stays "ready" until the Sales Director decides).
 *   6. Consulted Grace receives strictly ONE Part K attention item; non-consulted Ada receives ZERO.
 */

let accounts: Page[];
test.beforeAll(async ({ browser }) => {
  accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
});
test.afterAll(async () => {
  if (accounts?.[0]) {
    await call(accounts[0], "admin.featureSuites.set", { suiteId: "projects.governance", enabled: false }).catch(() => {});
  }
  await closeAccounts(accounts ?? []);
});

test("BP90: existing stances and history stay on the formal record, Chat reactions remain ordinary reactions", async () => {
  const [hedy, ada, grace] = accounts;
  const stamp = Date.now();
  await hedy.setViewportSize({ width: 1440, height: 900 });
  await grace.setViewportSize({ width: 1440, height: 900 });
  await workIn(hedy, "default");
  await workIn(ada, "default");
  await workIn(grace, "default");
  // BP93: Enable `projects.governance` (default OFF) before testing BP90 stance controls.
  await call(hedy, "admin.featureSuites.set", { suiteId: "projects.governance", enabled: true });
  await hedy.reload({ waitUntil: "networkidle" });
  await grace.reload({ waitUntil: "networkidle" });

  const adaSession = (await (await ada.request.get(api("session"))).json()) as {
    modelsConfigured?: boolean;
    principal: { user: { id: string; name: string } };
  };
  const graceSession = (await (await grace.request.get(api("session"))).json()) as {
    principal: { user: { id: string; name: string } };
  };
  const adaId = adaSession.principal.user.id;
  const graceId = graceSession.principal.user.id;
  expect(adaSession.modelsConfigured).toBe(false);

  // 1. Create decision in "ready" state with Ada (Sales Director) as decider, Grace (Finance) as consulted, option at v2
  const question = `Extend 12% Acme discount ${stamp}?`;
  const decision = await call<{ id: string }>(hedy, "projects.decision.create", {
    question,
    deciderIds: [adaId],
    consultedIds: [graceId],
  });
  const added = await call<{ option: { id: string } }>(hedy, "projects.option.add", {
    decisionId: decision.id,
    title: "12% with annual commitment",
    summary: "Standard terms",
  });
  await call(hedy, "projects.option.update", {
    decisionId: decision.id,
    optionId: added.option.id,
    summary: "Annual commitment with Q1 lock-in",
  });
  await call(hedy, "projects.decision.update", {
    id: decision.id,
    state: "ready",
  });

  // 2. Create Chat space with two messages: one ordinary, one to be linked as a proposal
  const room = await call<{ id: string }>(hedy, "chat.conversation.create", {
    kind: "space",
    name: `Deal Desk BP90 ${stamp}`,
    people: [adaId, graceId],
  });
  const ordinaryMsg = await call<{ id: string }>(hedy, "chat.message.send", {
    conversation: room.id,
    text: `Ordinary chat update ${stamp}: coffee is ready.`,
  });
  const proposalMsg = await call<{ id: string; text: string; sentAt: number }>(hedy, "chat.message.send", {
    conversation: room.id,
    text: `Proposal ${stamp}: offer Acme 12% discount with annual commitment (v2).`,
  });

  // 3. Hedy opens Chat: neither message has stance controls yet
  await visit(hedy, `#/chat/c/${room.id}`);
  const hedyLog = hedy.getByRole("log", { name: "Messages" });
  const hedyOrdinary = hedyLog.locator(`[id="message-${ordinaryMsg.id}"]`);
  const hedyProposal = hedyLog.locator(`[id="message-${proposalMsg.id}"]`);
  await expect(hedyOrdinary).toBeVisible();
  await expect(hedyProposal).toBeVisible();
  await expect(hedyOrdinary.getByTestId("decision-stance-bar")).toHaveCount(0);
  await expect(hedyProposal.getByTestId("decision-stance-bar")).toHaveCount(0);

  // The menu no longer creates proposals. Existing links still support stances.
  await hedyProposal.locator("[data-message-content]").hover();
  await hedyProposal.getByRole("button", { name: "More options" }).click();
  await expect(hedyProposal.getByTestId("chat-propose-for-decision")).toHaveCount(0);
  await hedy.keyboard.press("Escape");
  await call(hedy, "projects.stance.propose", {
    decisionId: decision.id,
    optionId: added.option.id,
    optionVersion: 2,
    sourceKind: "chat_message",
    sourceId: `${room.id}:${proposalMsg.id}`,
    anchor: {
      resource: { workspace: "default", type: "chat.message", id: proposalMsg.id },
      anchor: { kind: "message", conversation: room.id, quote: { exact: proposalMsg.text } },
      revision: String(proposalMsg.sentAt),
    },
  });
  await hedy.reload();

  await expect(hedyProposal).toBeVisible();
  await expect(hedyProposal.getByTestId("decision-stance-bar")).toHaveCount(0);
  await visit(hedy, "#/projects/" + decision.id);
  const hedyStanceBar = hedy.getByTestId("decision-stance-bar");
  await expect(hedyStanceBar).toBeVisible();
  await expect(hedyStanceBar.getByTestId("stance-decider-notice")).toHaveText(
    "Stances inform the decision; Ada Lovelace decides",
  );
  await expect(hedyStanceBar.getByTestId("stance-btn-agree")).toBeVisible();
  await expect(hedyStanceBar.getByTestId("stance-btn-disagree")).toBeVisible();
  await expect(hedyStanceBar.getByTestId("stance-btn-agree_with_conditions")).toBeVisible();
  await expect(hedyStanceBar.getByTestId("stance-btn-question")).toBeVisible();

  // Hedy also clicks "Agree"
  await hedyStanceBar.getByTestId("stance-btn-agree").click();
  await expect(hedyStanceBar.getByTestId("stance-list")).toContainText("Agree");

  // 4. Grace (consulted Finance Lead) opens Chat, sets "Agree with conditions", then changes to "Agree"
  await visit(grace, `#/chat/c/${room.id}`);
  const graceLog = grace.getByRole("log", { name: "Messages" });
  const graceOrdinary = graceLog.locator(`[id="message-${ordinaryMsg.id}"]`);
  const graceProposal = graceLog.locator(`[id="message-${proposalMsg.id}"]`);
  await expect(graceOrdinary).toBeVisible();
  await expect(graceOrdinary.getByTestId("decision-stance-bar")).toHaveCount(0);

  await expect(graceProposal.getByTestId("decision-stance-bar")).toHaveCount(0);
  await visit(grace, "#/projects/" + decision.id);
  const graceBar = grace.getByTestId("decision-stance-bar");
  await expect(graceBar).toBeVisible();
  await expect(graceBar.getByTestId("stance-decider-notice")).toHaveText(
    "Stances inform the decision; Ada Lovelace decides",
  );

  // Click "Agree with conditions" -> inline one-line condition input -> Save
  await graceBar.getByTestId("stance-btn-agree_with_conditions").click();
  await graceBar.getByTestId("stance-condition-input").fill("only with prepayment");
  await graceBar.getByTestId("stance-inline-submit").click();

  const graceRow = graceBar.getByTestId(`stance-row-${graceId}`);
  await expect(graceRow).toBeVisible();
  await expect(graceRow).toContainText("Agree with conditions");
  await expect(graceRow).toContainText("only with prepayment");

  // Change stance to "Agree" -> active stance updates & bitemporal history retains "only with prepayment"
  await graceBar.getByTestId("stance-btn-agree").click();
  await expect(graceRow).toContainText("Agree");
  await expect(graceRow).not.toContainText("only with prepayment");

  await graceBar.getByTestId("stance-history-toggle").click();
  const historyList = graceBar.getByTestId("stance-history-list");
  await expect(historyList).toBeVisible();
  await expect(historyList).toContainText("only with prepayment");
  await expect(historyList).toContainText("superseded");

  // 5. Emoji thumbs-up reaction on proposalMsg NEVER adds a stance; decision stays "ready" (NEVER "decided")
  await call(ada, "chat.reaction.add", {
    conversation: room.id,
    message: proposalMsg.id,
    emoji: "\u{1F44D}",
  });
  const afterState = await call<{ state: string; choice?: unknown }>(ada, "projects.decision.get", {
    id: decision.id,
  });
  expect(afterState.state).toBe("ready");
  expect(afterState.choice).toBeUndefined();

  const stancesAfterReaction = await call<{ stances: Array<{ userId: string }> }>(ada, "projects.stance.list", {
    decisionId: decision.id,
    optionId: added.option.id,
    optionVersion: 2,
  });
  expect(stancesAfterReaction.stances.length).toBe(2);
  expect(stancesAfterReaction.stances.some((s) => s.userId === adaId)).toBe(false);

  // 6. Consulted Grace got strictly 1 Part K attention item; decider Ada (not consulted) got 0
  const graceAtt = await call<{ items: Array<{ kind: string; resource?: { id?: string } }> }>(
    grace,
    "notifications.attention.list",
    { status: "all", limit: 100 },
  );
  const graceReminders = graceAtt.items.filter(
    (it) => it.kind === "projects.stance.requested" && it.resource?.id === decision.id,
  );
  expect(graceReminders.length).toBe(1);

  const adaAtt = await call<{ items: Array<{ kind: string; resource?: { id?: string } }> }>(
    ada,
    "notifications.attention.list",
    { status: "all", limit: 100 },
  );
  const adaReminders = adaAtt.items.filter(
    (it) => it.kind === "projects.stance.requested" && it.resource?.id === decision.id,
  );
  expect(adaReminders.length).toBe(0);
});
