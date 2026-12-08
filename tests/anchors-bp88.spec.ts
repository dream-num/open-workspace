import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import type { KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import { configureSpeech, finishedRecording } from "../apps/api/src/transcription.testing.ts";
import { calendarEventHref, taskAnchorHref } from "../modules/calendar/client/knowledge-navigation.ts";
import { transcriptSegmentHref } from "../modules/meet/client/knowledge-navigation.ts";
import { openWorkspaceDatabase } from "../platform/database/src/open.ts";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";
import { startModelStub } from "./support/model-stub.mjs";

/*
 * BP88 Browser E2E Acceptance (#5 Part 2 — Z.17 E.8, E.9):
 * 1. Clicking a cited `transcriptSegment` opens the recording/transcript view positioned at `startMs`
 *    with `segmentId` highlighted (`data-anchor-highlight="true"`), falls back via quote when the
 *    transcript revision changes ("This passage moved."), and refuses unreadable calls cleanly.
 * 2. Clicking a cited `calendarEvent` opens Calendar focused on that exact event & occurrence with
 *    `data-anchor-highlight="true"` and refuses unreadable events cleanly.
 * 3. Clicking a cited `task` opens Tasks focused on that exact list & task with `data-anchor-highlight="true"`
 *    and refuses unreadable tasks cleanly.
 */

async function clickCitationLink(page: Page, href: string, label: string) {
  await page.evaluate(({ url, text }) => {
    const existing = document.getElementById("bp88-citation-link");
    existing?.remove();
    const link = document.createElement("a");
    link.id = "bp88-citation-link";
    link.href = url;
    link.textContent = text;
    link.style.position = "fixed";
    link.style.top = "8px";
    link.style.right = "8px";
    link.style.zIndex = "99999";
    link.style.padding = "6px 10px";
    link.style.background = "#ffffff";
    link.style.border = "1px solid #1a73e8";
    document.body.appendChild(link);
  }, { url: href, text: label });
  await page.locator("#bp88-citation-link").click();
}

test("BP88 Acceptance #5: clicking cited transcriptSegment, calendarEvent, and task anchors lands on each target and enforces rights", async ({ page }) => {
  test.setTimeout(180_000);
  const server = await freshServer(
    `${CORE},files,drive,rtc,meet,recording,transcription,models,calendar,todos,knowledge`,
    "embedded",
    { WORKSPACE_RECORDING_URL: "http://127.0.0.1:1/", WORKSPACE_RECORDING_SECRET: randomBytes(32).toString("hex") },
  );
  const stub = await startModelStub();
  const db = await openWorkspaceDatabase(server.databaseUrl ? "postgres" : "sqlite", { directory: server.data, url: server.databaseUrl });
  try {
    await page.setViewportSize({ width: 1280, height: 840 });
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toHaveCount(0);
    await expect.poll(() => db.accounts.hasAdministratorSignIn()).toBe(true);
    await expect.poll(async () => Boolean((await (await page.request.get(server.origin + "/workspace-api/session")).json()).principal?.workspace?.id)).toBe(true);
    const { principal } = await (await page.request.get(server.origin + "/workspace-api/session")).json();

    const capability = async <T = Record<string, unknown>>(id: string, data: object): Promise<{ status: number; body: T }> => {
      const res = await page.request.post(server.origin + "/workspace-api/capabilities/" + id, {
        data,
        headers: { origin: server.origin },
      });
      return { status: res.status(), body: await res.json() as T };
    };
    const ok = async <T = Record<string, unknown>>(id: string, data: object): Promise<T> => {
      const out = await capability<T>(id, data);
      expect(out.status, `${id}: ${JSON.stringify(out.body)}`).toBe(200);
      return out.body;
    };

    // Keep viewer time zone deterministic (UTC) for calendar date checks.
    const prefs = await ok<{ preferences: { timeZone: { version: number } } }>("localization.preferences.get", {});
    await ok("localization.preferences.update", {
      changes: { timeZone: { value: "UTC", expectedVersion: prefs.preferences.timeZone.version } },
    });

    // -------------------------------------------------------------------------
    // 1. `transcriptSegment`: click opens recording/transcript view at `startMs`
    // -------------------------------------------------------------------------
    await configureSpeech(capability, stub);
    const audio = await readFile(new URL("./support/silent-microphone.ogg", import.meta.url));
    const callId = "bp88-e2e-call";
    const { id: recordingId } = await finishedRecording(db, server.blobs, principal.user.id, principal.workspace.id, {
      audio,
      durationMs: 120,
      occurrence: { meeting: "bp88-e2e-meeting", call: callId },
    });
    const prevLine = "Opening remarks before pricing review on the enterprise account.";
    const targetLine = "Approved eighty-five percent discount with full annual prepayment.";
    const nextLine = "Finance will confirm settlement before provisioning licenses.";
    const whisperSegment = (id: number, start: number, end: number, text: string) => ({
      id,
      seek: 0,
      start,
      end,
      text,
      tokens: [1],
      temperature: 0,
      avg_logprob: -0.2,
      compression_ratio: 1,
      no_speech_prob: 0,
    });
    const transcriptPayload = {
      task: "transcribe",
      text: `${prevLine} ${targetLine} ${nextLine}`,
      language: "en",
      duration: 0.12,
      segments: [
        whisperSegment(0, 0.01, 0.03, prevLine),
        whisperSegment(1, 0.04, 0.09, targetLine),
        whisperSegment(2, 0.10, 0.11, nextLine),
      ],
    };
    expect((await page.request.post(`http://127.0.0.1:${stub.port}/stub/script`, {
      data: { model: "whisper-1", responses: [{ transcript: transcriptPayload }] },
    })).ok()).toBe(true);

    const { transcript: transcriptId } = await ok<{ transcript: string }>("transcription.transcript.create", { recording: recordingId });
    let transcriptRev = 1;
    await expect.poll(async () => {
      const state = await ok<{ state: string; revision: number }>("transcription.transcript.get", { transcript: transcriptId });
      transcriptRev = state.revision;
      return state.state;
    }, { timeout: 25_000 }).toBe("ready");

    const transcriptSearch = await ok<KnowledgeSearchPage>("knowledge.search", {
      query: "eighty-five percent discount",
      module: "transcription",
      ranking: "keyword",
    });
    const transcriptHit = transcriptSearch.passages[0];
    expect(transcriptHit?.anchor.kind).toBe("transcriptSegment");
    if (!transcriptHit || transcriptHit.anchor.kind !== "transcriptSegment") {
      throw new Error("Expected transcriptSegment anchor from knowledge.search");
    }
    expect(transcriptHit.anchor.callId).toBe(callId);
    expect(transcriptHit.anchor.segmentId).toBe("mic-1:1");
    expect(transcriptHit.anchor.startMs).toBe(1040);
    expect(transcriptHit.anchor.quote?.exact).toBe(targetLine);

    // Navigate to Meet first, then click the cited `transcriptSegment` link.
    await page.goto(server.origin + "/#/meet");
    const transcriptUrl = transcriptSegmentHref(transcriptHit.anchor, { transcriptId: transcriptHit.resource.id });
    await clickCitationLink(page, transcriptUrl, "Cite transcript segment");

    const transcriptSection = page.locator("section.mr-transcript[data-anchor-start-ms='1040']");
    await expect(transcriptSection).toBeVisible({ timeout: 15_000 });
    const highlightedSegment = transcriptSection.locator("li[data-segment-id='mic-1:1'][data-anchor-highlight='true']");
    await expect(highlightedSegment).toBeVisible();
    await expect(highlightedSegment).toContainText(targetLine);

    // Verify player positioned automatically at startMs's recording offset (~0.04s in the 0.12s microphone clip).
    const player = page.getByLabel("Play the recording");
    await expect(player).toBeVisible();
    await expect.poll(() => player.evaluate((el: HTMLMediaElement) => el.currentTime), { timeout: 10_000 }).toBeGreaterThanOrEqual(0.035);

    // Edit an earlier segment so transcript revision bumps; clicking the old anchor falls back via quote with "This passage moved."
    const bumpEdit = await ok<{ revision: number }>("transcription.transcript.edit", {
      transcript: transcriptId,
      expectedRevision: transcriptRev,
      segmentId: "mic-1:0",
      text: "Updated opening remarks before the pricing review.",
    });
    await page.goto(server.origin + "/#/meet");
    await clickCitationLink(page, transcriptUrl, "Cite stale-revision transcript segment");
    await expect(page.locator("[data-anchor-status='moved']")).toHaveText("This passage moved.", { timeout: 15_000 });
    await expect(page.locator("li[data-segment-id='mic-1:1'][data-anchor-highlight='true']")).toContainText(targetLine);

    // Also verify call-only anchor route (no transcriptId in URL) lands on the same recording/transcript segment.
    const callOnlyUrl = transcriptSegmentHref(transcriptHit.anchor);
    await page.goto(server.origin + "/#/meet");
    await clickCitationLink(page, callOnlyUrl, "Cite transcript segment by callId");
    await expect(page.locator("li[data-segment-id='mic-1:1'][data-anchor-highlight='true']")).toContainText(targetLine, { timeout: 15_000 });

    // Edit the cited segment's own words so Step 3 opens the retained revision read-only with "This passage has changed since."
    await ok("transcription.transcript.edit", {
      transcript: transcriptId,
      expectedRevision: bumpEdit.revision,
      segmentId: "mic-1:1",
      text: "Revised discount terms pending legal sign-off.",
    });
    await page.goto(server.origin + "/#/meet");
    await clickCitationLink(page, transcriptUrl, "Cite edited transcript segment");
    await expect(page.locator("[data-anchor-status='changed_readonly']")).toHaveText("This passage has changed since.", { timeout: 15_000 });
    await expect(page.locator("li[data-segment-id='mic-1:1'][data-anchor-highlight='true']")).toContainText(targetLine);

    // Refuses unreadable call cleanly without exposing transcript content.
    await page.goto(server.origin + "/#/meet/transcript-anchor/unreadable-call-999/1/mic-1%3A0?startMs=1000&endMs=2000");
    await expect(page.locator("[data-anchor-status='unavailable']")).toBeVisible({ timeout: 10_000 });

    // -------------------------------------------------------------------------
    // 2. `calendarEvent`: click opens Calendar focused on that event & occurrence
    // -------------------------------------------------------------------------
    const calendars = await ok<{ id: string }[]>("calendar.calendar.list", {});
    const primaryCalId = calendars[0].id;
    const recurringEvent = await ok<{ id: string }>("calendar.event.create", {
      calendar: primaryCalId,
      title: "Solstice Quarterly Board Review",
      location: "Cedar Room",
      description: "Final sign-off on enterprise renewal terms.",
      time: { kind: "instant", start: "2031-05-01T09:00:00.000Z", end: "2031-05-01T10:00:00.000Z" },
      recurrence: "FREQ=WEEKLY;COUNT=3",
    });

    const targetOccStart = "2031-05-08T09:00:00.000Z";
    const calSearch = await ok<KnowledgeSearchPage>("knowledge.search", {
      query: "Solstice Quarterly Board Review",
      module: "calendar",
      ranking: "keyword",
      from: Date.parse("2031-05-08T00:00:00.000Z"),
      to: Date.parse("2031-05-09T00:00:00.000Z"),
    });
    const calHit = calSearch.passages[0];
    expect(calHit?.anchor.kind).toBe("calendarEvent");
    if (!calHit || calHit.anchor.kind !== "calendarEvent") {
      throw new Error("Expected calendarEvent anchor from knowledge.search");
    }
    expect(calHit.anchor.calendarId).toBe(primaryCalId);
    expect(calHit.anchor.eventId).toBe(recurringEvent.id);
    expect(calHit.anchor.occurrence).toBe(targetOccStart);

    const calUrl = calendarEventHref(calHit.anchor, { timeZone: "UTC" });
    await page.goto(server.origin + "/#/calendar/day/2031-05-01");
    await clickCitationLink(page, calUrl, "Cite calendar event occurrence");
    await expect(page).toHaveURL(/#\/calendar\/day\/2031-05-08\?/);

    const highlightedDetail = page.locator(`[data-anchor-highlight="true"][data-event-id="${recurringEvent.id}"][data-occurrence-start="${targetOccStart}"]`).first();
    await expect(highlightedDetail).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("dialog")).toContainText("Solstice Quarterly Board Review");
    await expect(page.getByRole("dialog")).toContainText("Cedar Room");

    // Unreadable/nonexistent calendar event anchor refuses cleanly.
    await page.goto(server.origin + "/#/calendar/day/2031-05-08?calendar=primary%3Aother&event=missing-event-999&occurrence=2031-05-08T09%3A00%3A00.000Z&anchor=1");
    await expect(page.locator("[data-anchor-status='unavailable']")).toHaveText("This cited calendar event is unavailable.", { timeout: 10_000 });
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // -------------------------------------------------------------------------
    // 3. `task`: click opens Tasks focused on that exact list & task
    // -------------------------------------------------------------------------
    const financeList = await ok<{ id: string }>("todos.list.create", { title: "Q4 Approval Checklist" });
    const createdTask = await ok<{ id: string; list: string }>("todos.item.create", {
      list: financeList.id,
      title: "Verify annual prepayment wire settlement",
      notes: "Confirm settled receipt with treasury.",
    });

    const taskSearch = await ok<KnowledgeSearchPage>("knowledge.search", {
      query: "prepayment wire settlement",
      module: "todos",
      ranking: "keyword",
    });
    const taskHit = taskSearch.passages[0];
    expect(taskHit?.anchor.kind).toBe("task");
    if (!taskHit || taskHit.anchor.kind !== "task") {
      throw new Error("Expected task anchor from knowledge.search");
    }
    expect(taskHit.anchor.listId).toBe(financeList.id);
    expect(taskHit.anchor.taskId).toBe(createdTask.id);

    const taskUrl = taskAnchorHref(taskHit.anchor);
    await page.goto(server.origin + "/#/calendar/tasks");
    await clickCitationLink(page, taskUrl, "Cite task anchor");

    const highlightedList = page.locator(`section.cal-card[data-list-id="${financeList.id}"][data-anchor-list="true"]`);
    await expect(highlightedList).toBeVisible({ timeout: 15_000 });
    await expect(highlightedList).toContainText("Q4 Approval Checklist");

    const highlightedRow = highlightedList.locator(`li[data-task-id="${createdTask.id}"][data-anchor-highlight="true"]`);
    await expect(highlightedRow).toBeVisible();
    await expect(highlightedRow).toContainText("Verify annual prepayment wire settlement");

    const highlightedForm = page.locator(`form[data-anchor-highlight="true"][data-task-id="${createdTask.id}"][data-list-id="${financeList.id}"]`);
    await expect(highlightedForm).toBeVisible();
    await expect(highlightedForm.getByLabel("Tasks")).toHaveValue("Verify annual prepayment wire settlement");

    // Unreadable/nonexistent task anchor refuses cleanly.
    await page.goto(server.origin + "/#/calendar/tasks/item/missing-task-999?list=primary%3Aother&anchor=1");
    await expect(page.locator("[data-anchor-status='unavailable']")).toHaveText("This cited task is unavailable.", { timeout: 10_000 });
    await expect(page.getByRole("dialog")).toHaveCount(0);
  } finally {
    await db.close();
    await stub.close();
    await server.stop();
  }
});
