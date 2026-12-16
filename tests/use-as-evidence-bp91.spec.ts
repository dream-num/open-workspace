import { randomBytes, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { expect, test, type Page } from "@playwright/test";
import type { EvidenceItem } from "@open-workspace/core/decisions";
import { finishedRecording } from "../apps/api/src/transcription.testing.ts";
import { openWorkspaceDatabase } from "../platform/database/src/open.ts";
import { api, call, closeAccounts, prepareAccounts, remove, visit, workIn } from "./support/accounts";
import { CORE, freshServer, makeAdministrator, skipStarterPack } from "./support/first-run.ts";
import { menu, saved } from "./support/workspace";

/*
 * BP91 — "Use as evidence" in Every App's Menus Without a Model (Part Z.17 E.16; DEC-BP-116, DEC-AT-109).
 *
 * Chrome E2E verification strictly with ZERO AI models configured (`modelsConfigured === false`):
 *   1. Chat message -> "Use as evidence…" -> picks decision, option v2, kind "position" ("agree_with_conditions") ->
 *      asserts `stated` evidence with exact `message` PinnedAnchor & quote, toast with decision link, ZERO inferred items.
 *   2. Mail paragraph -> "Use as evidence…" -> picks paragraph #2 -> asserts `mailPart` PinnedAnchor & exact quote.
 *   3. Office Sheet cell, Sheet comment, and Doc paragraph -> "Use … as evidence…" -> asserts `cell`, `comment`,
 *      and `paragraph` PinnedAnchors & quotes.
 *   4. Meet / Minutes (Transcript segment & Minutes item) -> "Use as evidence…" -> asserts `transcriptSegment` and
 *      `minutes` PinnedAnchors & quotes with ZERO models configured and ZERO inferred items.
 */

const NATIVE_MAIL_SECRET = "bp91-use-as-evidence-mail-secret";
const ALICE = "alice@openworkspace.test";

let nativeMailStandIn: { address: string; child: ChildProcess } | undefined;
test.afterAll(() => {
  nativeMailStandIn?.child.kill();
});

async function startNativeMailStandIn(): Promise<string> {
  if (nativeMailStandIn) return nativeMailStandIn.address;
  const child = spawn(process.execPath, ["tests/support/native-mail-server.mjs"], {
    env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const line = await new Promise<string>((resolve) =>
    createInterface({ input: child.stdout! }).once("line", resolve),
  );
  nativeMailStandIn = { address: /(http:\/\/\S+)/.exec(line)![1], child };
  return nativeMailStandIn.address;
}

async function setOrgSetting(page: Page, key: string, value: unknown) {
  const settings = await call<{ key: string; own?: { version: number } }[]>(
    page,
    "admin.setting.list",
    { scope: "organization" },
  );
  await call(page, "admin.setting.change", {
    key,
    value,
    expectedVersion: settings.find((entry) => entry.key === key)?.own?.version ?? 0,
  });
}

interface EvidenceListResponse {
  items: EvidenceItem[];
  summary: { total: number; statedCount: number; inferredCount: number; activeCount: number };
}

test("DEC-AT-109 (BP91): Chat, Mail, and Office (cell, comment, paragraph, base record) Use as evidence menus work with zero models configured", async ({ browser }) => {
  test.setTimeout(240_000);
  const accounts = await prepareAccounts(browser, "Ada Lovelace");
  const [hedy, ada] = accounts;
  const createdFiles: string[] = [];

  try {
    await ada.setViewportSize({ width: 1440, height: 900 });
    await workIn(hedy, "default");
    await workIn(ada, "default");

    // DEC-AT-109: verify ZERO models are configured on this workspace.
    const adaSession = (await (await ada.request.get(api("session"))).json()) as {
      modelsConfigured?: boolean;
      principal: { user: { id: string; name: string }; workspace: { id: string } };
    };
    expect(adaSession.modelsConfigured).toBe(false);
    const adaId = adaSession.principal.user.id;
    const stamp = Date.now();

    // Create a working decision with an option bumped to v2.
    const question = `BP91 Enterprise Renewal Terms ${stamp}?`;
    const decision = await call<{ id: string }>(ada, "decisions.decision.create", {
      question,
      deciderIds: [adaId],
    });
    const addedOpt = await call<{ option: { id: string } }>(ada, "decisions.option.add", {
      decisionId: decision.id,
      title: "12% annual prepayment",
      summary: "Initial draft",
    });
    await call(ada, "decisions.option.update", {
      decisionId: decision.id,
      optionId: addedOpt.option.id,
      summary: "Revised v2 with annual prepayment lock-in",
    });
    await call(ada, "decisions.decision.update", {
      id: decision.id,
      state: "ready",
    });

    // -------------------------------------------------------------------------
    // 1. Chat message -> "Use as evidence…" (`message` PinnedAnchor)
    // -------------------------------------------------------------------------
    const chatGoal = await call<{ id: string }>(ada, "decisions.goal.create", { title: "Release review", createPrimaryDecision: false });
    const chatQuote = `ChatEvidence-${stamp}: Finance supports 12% only with full annual prepayment.`;
    const room = await call<{ id: string }>(ada, "chat.conversation.create", {
      kind: "space",
      name: `BP91 Deal Desk ${stamp}`,
      people: [adaId],
    });
    const chatMsg = await call<{ id: string }>(ada, "chat.message.send", {
      conversation: room.id,
      text: chatQuote,
    });

    await visit(ada, `#/chat/c/${room.id}`);
    const msgLocator = ada.getByRole("log", { name: "Messages" }).locator(`[id="message-${chatMsg.id}"]`);
    await expect(msgLocator).toBeVisible();
    await msgLocator.locator("[data-message-content]").hover();
    await msgLocator.getByRole("button", { name: "More options" }).click();
    await msgLocator.getByTestId("chat-use-as-evidence").click();

    const dialog = ada.getByTestId("use-as-evidence-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("use-as-evidence-anchor-kind")).toHaveText("Chat message");
    await expect(dialog.getByTestId("use-as-evidence-quote")).toContainText(chatQuote);

    // Regression (Fix #1): clicking inside the 24px white padding of `.ue-surface` must NOT close the dialog.
    await dialog.getByTestId("use-as-evidence-surface").click({ position: { x: 8, y: 8 } });
    await expect(dialog).toBeVisible();

    // Regression (Fix #5): filtering out all matching decisions disables Submit so no hidden decision can be submitted.
    await dialog.getByTestId("use-as-evidence-search").fill("zzz-no-matching-decision-bp91");
    await expect(dialog.getByTestId("use-as-evidence-no-matches")).toBeVisible();
    await expect(dialog.getByTestId("use-as-evidence-submit")).toBeDisabled();

    await dialog.getByTestId("use-as-evidence-search").fill(String(stamp));
    await dialog.getByTestId(`use-as-evidence-decision-${decision.id}`).click();
    await dialog.getByTestId("use-as-evidence-kind").selectOption("position");
    // Regression (Fix #6): stance is required for `position` (no blank option).
    await expect(dialog.getByTestId("use-as-evidence-stance").locator('option[value=""]')).toHaveCount(0);
    await dialog.getByTestId("use-as-evidence-stance").selectOption("agree_with_conditions");
    await dialog.getByTestId("use-as-evidence-scope").selectOption("this_case_only");
    await dialog.getByTestId("use-as-evidence-option").selectOption(`${addedOpt.option.id}::2`);
    await dialog.getByTestId("use-as-evidence-conditions").fill("Full year paid in advance");
    await dialog.getByTestId("use-as-evidence-summary").fill("Finance conditional approval from Chat");
    await dialog.getByTestId("use-as-evidence-submit").click();

    await expect(dialog).toHaveCount(0);
    const toast = ada.getByTestId("use-as-evidence-toast");
    await expect(toast).toBeVisible();
    await expect(toast.getByTestId("use-as-evidence-toast-link")).toHaveAttribute(
      "href",
      new RegExp(`^#/decisions/${decision.id}\\?evidence=`),
    );

    const afterChat = await call<EvidenceListResponse>(ada, "decisions.evidence.list", {
      decisionId: decision.id,
    });
    expect(afterChat.summary.inferredCount).toBe(0);
    expect(afterChat.summary.statedCount).toBe(1);
    const chatEv = afterChat.items.find((it) => it.anchor.anchor.kind === "message");
    expect(chatEv).toBeDefined();
    expect(chatEv!.assertion).toBe("stated");
    expect(chatEv!.kind).toBe("position");
    expect(chatEv!.stance).toBe("agree_with_conditions");
    expect(chatEv!.scope).toBe("this_case_only");
    expect(chatEv!.optionId).toBe(addedOpt.option.id);
    expect(chatEv!.optionVersion).toBe(2);
    expect(chatEv!.conditions).toEqual(["Full year paid in advance"]);
    expect(chatEv!.anchor.resource.id).toBe(chatMsg.id);
    await call(ada, "decisions.goal.archive", { goalId: chatGoal.id, note: "Chat entry verified" });
    expect(chatEv!.quote?.exact).toBe(chatQuote);

    // -------------------------------------------------------------------------
    // 2. Mail paragraph -> "Use as evidence…" (`mailPart` PinnedAnchor)
    // -------------------------------------------------------------------------
    const mailUrl = await startNativeMailStandIn();
    await setOrgSetting(hedy, "mail.native.mode", "test");
    await setOrgSetting(hedy, "mail.native.url", mailUrl);
    await setOrgSetting(hedy, "mail.native.secret", NATIVE_MAIL_SECRET);
    await call(hedy, "mail.admin.binding.set", { user: adaId, address: ALICE, bound: true });

    const mailPara1 = "Hello team, following up on our renewal worksheet.";
    const mailPara2 = `MailEvidence-${stamp}: Legal confirms the 12% cap applies to Q2 enterprise orders only.`;
    const mailPara3 = "Please archive this thread once the decision is logged.";
    const mailSubject = `BP91 Legal Signoff ${stamp}`;
    await call(ada, "mail.message.send", {
      mailbox: ALICE,
      to: [ALICE],
      subject: mailSubject,
      text: `${mailPara1}\n\n${mailPara2}\n\n${mailPara3}`,
    });

    await visit(ada, "#/mail");
    await ada.getByRole("list", { name: "Messages" }).getByRole("link", { name: new RegExp(mailSubject) }).first().click();
    await expect(ada.getByRole("heading", { name: mailSubject, level: 2 })).toBeVisible();

    await ada.getByRole("button", { name: "Use as evidence…", exact: true }).click();
    await ada.getByTestId("mail-use-as-evidence-paragraph-1").click();

    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("use-as-evidence-anchor-kind")).toHaveText("Email paragraph");
    await expect(dialog.getByTestId("use-as-evidence-quote")).toContainText(mailPara2);
    await dialog.getByTestId("use-as-evidence-search").fill(String(stamp));
    await dialog.getByTestId(`use-as-evidence-decision-${decision.id}`).click();
    await dialog.getByTestId("use-as-evidence-kind").selectOption("fact");
    await dialog.getByTestId("use-as-evidence-option").selectOption(`${addedOpt.option.id}::2`);
    await dialog.getByTestId("use-as-evidence-submit").click();
    await expect(dialog).toHaveCount(0);

    const afterMail = await call<EvidenceListResponse>(ada, "decisions.evidence.list", {
      decisionId: decision.id,
    });
    expect(afterMail.summary.inferredCount).toBe(0);
    const mailEv = afterMail.items.find((it) => it.anchor.anchor.kind === "mailPart");
    expect(mailEv).toBeDefined();
    expect(mailEv!.assertion).toBe("stated");
    expect(mailEv!.anchor.resource.type).toBe("mail.message");
    expect(mailEv!.anchor.revision).toBeUndefined();
    if (mailEv!.anchor.anchor.kind !== "mailPart") throw new Error("Expected mailPart anchor");
    expect(mailEv!.anchor.anchor.mailboxId).toBe(ALICE);
    expect(mailEv!.anchor.anchor.mimePart).toBe("text/plain");
    expect(mailEv!.anchor.anchor.startOffset).toBeGreaterThan(0);
    expect(mailEv!.anchor.anchor.quote?.exact).toBe(mailPara2);
    expect(mailEv!.quote?.exact).toBe(mailPara2);

    // Regression (Fix #4): resolving the recorded mailPart anchor succeeds with `exact` (never `version_not_retained`).
    const mailResolved = await call<{ status: string }>(ada, "mail.anchor.resolve", {
      mailbox: mailEv!.anchor.anchor.mailboxId,
      message: mailEv!.anchor.anchor.messageId,
      mimePart: mailEv!.anchor.anchor.mimePart,
      startOffset: mailEv!.anchor.anchor.startOffset,
      ...(mailEv!.anchor.anchor.quote ? { quote: mailEv!.anchor.anchor.quote } : {}),
      resource: mailEv!.anchor.resource,
    });
    expect(mailResolved.status).toBe("exact");

    // -------------------------------------------------------------------------
    // 3. Office Sheet cell + Sheet comment + Doc paragraph
    // -------------------------------------------------------------------------
    const cellText = `SheetEvidence-${stamp}: Gross margin stays at 74% under 12% discount`;
    const sheet = await call<{ id: string }>(ada, "office.document.create", {
      kind: "sheet",
      name: `BP91 Margin Model ${stamp}`,
      rows: [[cellText, 74]],
    });
    createdFiles.push(sheet.id);

    await visit(ada, `#/file/${sheet.id}`);
    await saved(ada, 60_000);

    // 3a. Sheet cell -> Tools › Use cell as evidence…
    await menu(ada, "Tools", "Use cell as evidence…");

    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("use-as-evidence-anchor-kind")).toHaveText("Spreadsheet cell");
    await expect(dialog.getByTestId("use-as-evidence-quote")).toContainText(cellText);
    await dialog.getByTestId("use-as-evidence-search").fill(String(stamp));
    await dialog.getByTestId(`use-as-evidence-decision-${decision.id}`).click();
    await dialog.getByTestId("use-as-evidence-kind").selectOption("fact");
    await dialog.getByTestId("use-as-evidence-submit").click();
    await expect(dialog).toHaveCount(0);

    // 3b. Sheet comment -> add real comment on A1, open in comment panel, click "Use as evidence…"
    const commentText = `CommentEvidence-${stamp}: Double-checked COGS assumption with VP Finance.`;
    const grid = ada.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]');
    await grid.click({ position: { x: 76, y: 35 }, timeout: 15_000 });
    await menu(ada, "Insert", "Comment");
    await ada.keyboard.type(commentText);
    await ada.getByRole("button", { name: "Comment", exact: true }).click({ timeout: 15_000 });
    await saved(ada, 20_000);
    // The entry is in the comment's More menu. Open the thread in the comment panel when it is not open already.
    const thread = ada.locator('[id^="PANEL-"], [id^="CELL-"]').filter({ hasText: commentText, visible: true }).first();
    if (!(await thread.isVisible({ timeout: 3_000 }).catch(() => false))) await menu(ada, "View", "Comments");
    await thread.getByText(commentText, { exact: true }).click({ timeout: 15_000 });
    await thread.getByRole("button", { name: "More options" }).first().click({ timeout: 15_000 });
    const commentBtn = ada.getByTestId("office-comment-use-as-evidence").filter({ visible: true });
    await commentBtn.click({ timeout: 15_000 });

    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("use-as-evidence-anchor-kind")).toHaveText("Office comment");
    await expect(dialog.getByTestId("use-as-evidence-quote")).toContainText(commentText);
    await dialog.getByTestId("use-as-evidence-search").fill(String(stamp));
    await dialog.getByTestId(`use-as-evidence-decision-${decision.id}`).click();
    await dialog.getByTestId("use-as-evidence-kind").selectOption("condition");
    await dialog.getByTestId("use-as-evidence-submit").click();
    await expect(dialog).toHaveCount(0);

    // 3c. Doc paragraph -> Tools › Use paragraph as evidence…
    const docParagraph = `DocEvidence-${stamp}: Multi-year enterprise discounts above 10% require CFO countersignature.`;
    const doc = await call<{ id: string }>(ada, "office.document.create", {
      kind: "doc",
      name: `BP91 Policy Memo ${stamp}`,
      text: docParagraph,
    });
    createdFiles.push(doc.id);

    await visit(ada, `#/file/${doc.id}`);
    await saved(ada, 60_000);
    await menu(ada, "Tools", "Use paragraph as evidence…");

    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("use-as-evidence-anchor-kind")).toHaveText("Document paragraph");
    await expect(dialog.getByTestId("use-as-evidence-quote")).toContainText(docParagraph);
    await dialog.getByTestId("use-as-evidence-search").fill(String(stamp));
    await dialog.getByTestId(`use-as-evidence-decision-${decision.id}`).click();
    await dialog.getByTestId("use-as-evidence-kind").selectOption("condition");
    await dialog.getByTestId("use-as-evidence-submit").click();
    await expect(dialog).toHaveCount(0);

    // 3d. Smart Table (Base) record -> Tools › Use record as evidence…
    const baseRecordText = `BaseEvidence-${stamp}: Acme Enterprise Q2 Renewal`;
    const baseFile = await call<{ id: string }>(ada, "office.document.create", {
      kind: "base",
      name: `BP91 Accounts ${stamp}`,
    });
    createdFiles.push(baseFile.id);
    await call(ada, "office.base.write", {
      id: baseFile.id,
      records: [{ values: { Name: baseRecordText } }],
    });

    await visit(ada, `#/file/${baseFile.id}`);
    await saved(ada, 60_000);
    await menu(ada, "Tools", "Use record as evidence…");

    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("use-as-evidence-anchor-kind")).toHaveText("Smart-table record");
    await expect(dialog.getByTestId("use-as-evidence-quote")).toContainText(baseRecordText);
    await dialog.getByTestId("use-as-evidence-search").fill(String(stamp));
    await dialog.getByTestId(`use-as-evidence-decision-${decision.id}`).click();
    await dialog.getByTestId("use-as-evidence-kind").selectOption("fact");
    await dialog.getByTestId("use-as-evidence-submit").click();
    await expect(dialog).toHaveCount(0);

    // Final audit of all 6 evidence items recorded across Chat, Mail, and all 4 Office item types with ZERO models configured.
    const finalList = await call<EvidenceListResponse>(ada, "decisions.evidence.list", {
      decisionId: decision.id,
    });
    expect(finalList.summary.inferredCount).toBe(0);
    expect(finalList.summary.statedCount).toBe(6);
    expect(finalList.items.every((item) => item.assertion === "stated")).toBe(true);

    const cellEv = finalList.items.find((it) => it.anchor.anchor.kind === "cell");
    expect(cellEv).toBeDefined();
    expect(cellEv!.anchor.resource.id).toBe(sheet.id);
    expect(cellEv!.quote?.exact).toBe(cellText);

    const commentEv = finalList.items.find((it) => it.anchor.anchor.kind === "comment");
    expect(commentEv).toBeDefined();
    expect(commentEv!.anchor.resource.id).toBe(sheet.id);
    // Regression (Fix #7): comment anchors pin a non-empty file revision.
    expect(typeof commentEv!.anchor.revision).toBe("string");
    expect((commentEv!.anchor.revision ?? "").length).toBeGreaterThan(0);
    expect(commentEv!.quote?.exact).toContain(commentText);

    const paraEv = finalList.items.find((it) => it.anchor.anchor.kind === "paragraph");
    expect(paraEv).toBeDefined();
    expect(paraEv!.anchor.resource.id).toBe(doc.id);
    expect(paraEv!.quote?.exact).toBe(docParagraph);

    const baseEv = finalList.items.find((it) => it.anchor.anchor.kind === "baseRecord");
    expect(baseEv).toBeDefined();
    expect(baseEv!.anchor.resource.id).toBe(baseFile.id);
    if (baseEv!.anchor.anchor.kind !== "baseRecord") throw new Error("Expected baseRecord anchor");
    expect(baseEv!.anchor.anchor.tableId.length).toBeGreaterThan(0);
    expect(baseEv!.anchor.anchor.recordId.length).toBeGreaterThan(0);
    expect(baseEv!.quote?.exact).toContain(baseRecordText);
  } finally {
    if (createdFiles.length) await remove(ada, ...createdFiles).catch(() => undefined);
    for (const binding of (
      await call<{ bindings?: { user: string; address: string }[] }>(hedy, "mail.admin.overview.get").catch(
        () => ({ bindings: [] }),
      )
    ).bindings ?? []) {
      await call(hedy, "mail.admin.binding.set", { ...binding, bound: false }).catch(() => undefined);
    }
    await setOrgSetting(hedy, "mail.native.mode", "off").catch(() => undefined);
    await closeAccounts(accounts);
  }
});

test("DEC-AT-109 (BP91): Meet transcript segment and minutes item Use as evidence menus work with zero models configured", async ({ page }) => {
  test.setTimeout(180_000);
  const server = await freshServer(
    `${CORE},files,drive,office,exchange,rtc,meet,recording,transcription,minutes,models,decisions`,
    "off",
    {
      WORKSPACE_RECORDING_URL: "http://127.0.0.1:1/",
      WORKSPACE_RECORDING_SECRET: randomBytes(32).toString("hex"),
    },
  );
  const db = await openWorkspaceDatabase(server.databaseUrl ? "postgres" : "sqlite", {
    directory: server.data,
    url: server.databaseUrl,
  });

  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(server.link);
    await makeAdministrator(page);
    if (await page.getByRole("heading", { name: "Workspace starter pack" }).isVisible({ timeout: 5_000 }).catch(() => false)) {
      await skipStarterPack(page);
    }
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toHaveCount(0);
    await expect.poll(async () =>
      Boolean((await (await page.request.get(`${server.origin}/workspace-api/session`)).json()).principal?.workspace?.id),
    ).toBe(true);

    const session = (await (await page.request.get(`${server.origin}/workspace-api/session`)).json()) as {
      modelsConfigured?: boolean;
      principal: { user: { id: string; name: string }; workspace: { id: string } };
    };
    // DEC-AT-109: ZERO AI models configured!
    expect(session.modelsConfigured).toBe(false);

    const workspaceId = session.principal.workspace.id;
    const userId = session.principal.user.id;

    const invoke = async <T>(id: string, data: object = {}): Promise<T> => {
      const res = await page.request.post(`${server.origin}/workspace-api/capabilities/${id}`, {
        data,
        headers: { origin: server.origin },
      });
      expect(res.ok(), `${id}: ${await res.text()}`).toBe(true);
      return (await res.json()) as T;
    };

    const stamp = Date.now();
    const decision = await invoke<{ id: string }>("decisions.decision.create", {
      question: `BP91 Quarterly Pricing Review ${stamp}?`,
      deciderIds: [userId],
    });
    const option = await invoke<{ option: { id: string } }>("decisions.option.add", {
      decisionId: decision.id,
      title: "Cap discount at 12%",
      summary: "Agreed at weekly staff review",
    });

    // Seed a finished recording, a ready transcript, and ready minutes directly into the database (ZERO models needed).
    const audio = await readFile(new URL("./support/silent-microphone.ogg", import.meta.url));
    const callId = `bp91-call-${stamp}`;
    const { id: recordingId } = await finishedRecording(db, server.blobs, userId, workspaceId, {
      audio,
      durationMs: 120,
      occurrence: { meeting: `bp91-meeting-${stamp}`, call: callId },
    });

    const transcriptId = randomUUID();
    const segmentQuote = `TranscriptEvidence-${stamp}: We can hold 12% only if the customer pays annually up front.`;
    const uncitedQuote = `UncitedEvidence-${stamp}: Finance will send the updated invoice template Monday.`;
    await db.transcripts.add({
      id: transcriptId,
      workspace: workspaceId,
      owner: userId,
      call: callId,
      task: transcriptId,
      recordingRef: { workspace: workspaceId, type: "recording.recording", id: recordingId },
      sourceRevision: 3,
      state: "ready",
      language: "en",
      revision: 1,
      originalRevision: 1,
      latestRevision: 1,
      completedTracks: ["mic-1"],
      segments: [
        {
          segmentId: "mic-1:0",
          sourceTrack: "mic-1",
          startMs: 1010,
          endMs: 1060,
          speaker: { endpointId: "room-mic", confirmedUserId: userId },
          text: segmentQuote,
          language: "en",
        },
        {
          segmentId: "mic-1:1",
          sourceTrack: "mic-1",
          startMs: 1060,
          endMs: 1110,
          speaker: { endpointId: "room-mic" },
          text: uncitedQuote,
          language: "en",
        },
      ],
    });

    const summaryId = randomUUID();
    const minutesQuote = `MinutesEvidence-${stamp}: Cap enterprise renewal discount at 12% with annual prepayment.`;
    await db.minutes.add({
      id: summaryId,
      workspace: workspaceId,
      owner: userId,
      call: callId,
      task: summaryId,
      transcriptRef: { workspace: workspaceId, type: "transcription.transcript", id: transcriptId },
      sourceRevision: 1,
      state: "ready",
      revision: 1,
      structuredResult: [
        {
          kind: "decision",
          text: minutesQuote,
          evidence: [
            {
              transcriptRevision: 1,
              segmentId: "mic-1:0",
              startMs: 1010,
              endMs: 1060,
            },
          ],
        },
      ],
    });

    await page.goto("about:blank");
    await page.goto(`${server.origin}/#/file/${recordingId}`);

    const dialog = page.getByTestId("use-as-evidence-dialog");

    // 1. Transcript segment -> "Use as evidence…" (`transcriptSegment` PinnedAnchor)
    const segBtn = page.getByTestId("transcript-segment-use-as-evidence-mic-1:0");
    await page.locator('[data-segment-id="mic-1:0"]').getByRole("button", { name: "More actions" }).click();
    await expect(segBtn).toBeVisible({ timeout: 30_000 });
    await segBtn.click();

    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("use-as-evidence-anchor-kind")).toHaveText("Transcript segment");
    await expect(dialog.getByTestId("use-as-evidence-quote")).toContainText(segmentQuote);
    await dialog.getByTestId(`use-as-evidence-decision-${decision.id}`).click();
    await dialog.getByTestId("use-as-evidence-kind").selectOption("fact");
    await dialog.getByTestId("use-as-evidence-option").selectOption(`${option.option.id}::1`);
    await dialog.getByTestId("use-as-evidence-submit").click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId("use-as-evidence-toast")).toBeVisible();

    // 2. Minutes item -> "Use as evidence…" (`minutes` PinnedAnchor)
    const minBtn = page.getByTestId("minutes-item-use-as-evidence-0");
    await page.locator(".mr-minutes-list > li").first().getByRole("button", { name: "More actions" }).click();
    await expect(minBtn).toBeVisible({ timeout: 30_000 });
    await minBtn.click();

    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("use-as-evidence-anchor-kind")).toHaveText("Meeting minutes");
    await expect(dialog.getByTestId("use-as-evidence-quote")).toContainText(minutesQuote);
    await dialog.getByTestId(`use-as-evidence-decision-${decision.id}`).click();
    await dialog.getByTestId("use-as-evidence-kind").selectOption("proposal");
    await dialog.getByTestId("use-as-evidence-option").selectOption(`${option.option.id}::1`);
    await dialog.getByTestId("use-as-evidence-submit").click();
    await expect(dialog).toHaveCount(0);

    // Verify both items are recorded as `stated` evidence with exact anchors and ZERO inferred items.
    const evidence = await invoke<EvidenceListResponse>("decisions.evidence.list", {
      decisionId: decision.id,
    });
    expect(evidence.summary.inferredCount).toBe(0);
    expect(evidence.summary.statedCount).toBe(2);
    expect(evidence.items.every((item) => item.assertion === "stated")).toBe(true);

    const tsEv = evidence.items.find((it) => it.anchor.anchor.kind === "transcriptSegment");
    expect(tsEv).toBeDefined();
    expect(tsEv!.anchor.resource.type).toBe("transcription.transcript");
    expect(tsEv!.anchor.resource.id).toBe(transcriptId);
    if (tsEv!.anchor.anchor.kind !== "transcriptSegment") throw new Error("Expected transcriptSegment anchor");
    expect(tsEv!.anchor.anchor.callId).toBe(callId);
    expect(tsEv!.anchor.anchor.transcriptRevision).toBe("1");
    expect(tsEv!.anchor.anchor.segmentId).toBe("mic-1:0");
    expect(tsEv!.anchor.anchor.startMs).toBe(1010);
    expect(tsEv!.anchor.anchor.endMs).toBe(1060);
    expect(tsEv!.quote?.exact).toBe(segmentQuote);

    const minEv = evidence.items.find((it) => it.anchor.anchor.kind === "minutes");
    expect(minEv).toBeDefined();
    expect(minEv!.anchor.resource.type).toBe("minutes.summary");
    expect(minEv!.anchor.resource.id).toBe(summaryId);
    if (minEv!.anchor.anchor.kind !== "minutes") throw new Error("Expected minutes anchor");
    expect(minEv!.anchor.anchor.item).toBe(0);
    expect(minEv!.anchor.anchor.revision).toBe(1);
    expect(minEv!.anchor.anchor.segmentId).toBe("mic-1:0");
    expect(minEv!.anchor.anchor.startMs).toBe(1010);
    expect(minEv!.anchor.anchor.endMs).toBe(1060);
    expect(minEv!.anchor.anchor.href).toMatch(/^#\/meet\/minutes\//);
    expect(minEv!.quote?.exact).toBe(minutesQuote);
  } finally {
    await db.close();
    await server.stop();
  }
});
