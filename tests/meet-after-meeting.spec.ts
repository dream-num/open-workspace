import { randomBytes, randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { expect, test, type Page } from "@playwright/test";
import { callVoiceStandIn } from "../apps/api/src/call-voice.testing.ts";
import { homeserver, MATRIX_KEY } from "../apps/api/src/chat-matrix.testing.ts";
import { mediaStandIn } from "../apps/api/src/rtc-media.testing.ts";
import { openWorkspaceDatabase } from "../platform/database/src/open.ts";
import { turnOnWithDefaults } from "./support/features";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { startModelStub, STUB_KEY } from "./support/model-stub.mjs";

/*
 * After the meeting in real Chrome (MA9; docs/requirements-agent-host.md: AGH-180 to AGH-183, HAT-61 to HAT-63,
 * Owner Decisions #9 & #10):
 * 1. Host links a Chat space, enables "Show me minutes before posting" and "Can edit" in Meet UI.
 * 2. Minutes hold for host review -> host clicks "Approve and post minutes" -> Drive file card + summary appear in Chat.
 * 3. Absent invitee Dana (in space) sees her private recap in her agent conversation; Erin (no access) sees nothing.
 * 4. Bob's accepted-in-meeting action item arrives in Calendar › Tasks pending list with "Accepted in the meeting" badge
 *    and waits for Bob's confirmation.
 */

const MODULES = `${WITH_AI},chat,calendar,todos,notifications,rtc,meet,recording,transcription,minutes`;

async function call<T = any>(page: Page, origin: string, id: string, input: object): Promise<T> {
  const response = await page.request.post(`${origin}/workspace-api/capabilities/${id}`, {
    data: input,
    headers: { origin },
  });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return (await response.json()) as T;
}

async function createMember(host: Page, member: Page, origin: string, email: string, name: string): Promise<string> {
  const invite = await call<{ link: string }>(host, origin, "organization.invitation.create", {
    email,
    role: "member",
    link: true,
  });
  const token = /#\/join\/([\w-]+)/.exec(invite.link)![1];
  const made = await member.request.post(`${origin}/workspace-api/account/create`, {
    data: { token, name, password: "correct horse battery staple" },
    headers: { origin },
  });
  expect(made.ok(), await made.text()).toBe(true);
  const sess = (await (await member.request.get(`${origin}/workspace-api/session`)).json()) as {
    principal: { user: { id: string } };
  };
  return sess.principal.user.id;
}

test("MA9: minutes post-back review & Drive card, absent recap access control, and accepted-in-meeting pending to-do (HAT-61 to HAT-63)", async ({ browser }, info) => {
  test.setTimeout(240_000);
  const closing: (() => unknown)[] = [];
  const fakeContext = { after: (close: () => unknown) => { closing.push(close); } } as unknown as TestContext;
  const matrix = await homeserver(fakeContext);
  const mediaSecret = randomBytes(32).toString("hex");
  const voiceSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(fakeContext, mediaSecret);
  const voice = await callVoiceStandIn(fakeContext, voiceSecret, { sendsTo: (target) => media.sendsTo(target) });
  const stub = await startModelStub();
  const server = await freshServer(MODULES, "embedded", {
    WORKSPACE_TESTING: "1",
    WORKSPACE_RTC_MEDIA_URL: media.url,
    WORKSPACE_RTC_MEDIA_SECRET: mediaSecret,
    WORKSPACE_RTC_CALL_VOICE_URL: voice.url,
    WORKSPACE_RTC_CALL_VOICE_SECRET: voiceSecret,
    WORKSPACE_CHAT_MATRIX_URL: matrix,
    WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
  });
  const db = await openWorkspaceDatabase(server.databaseUrl ? "postgres" : "sqlite", {
    directory: server.data,
    url: server.databaseUrl,
  });

  const scriptChat = (responses: Record<string, unknown>[]) =>
    fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4.1", responses }),
    });

  const adaCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const bobCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const danaCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const erinCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const ada = await adaCtx.newPage();
  const bob = await bobCtx.newPage();
  const dana = await danaCtx.newPage();
  const erin = await erinCtx.newPage();

  try {
    // 1. Sign in Ada (owner) and configure model stub + AI features.
    await ada.goto(server.link);
    await makeAdministrator(ada);
    await expect(ada.getByRole("button", { name: "Open the workspace" }).or(ada.getByLabel("Provider")).first()).toBeVisible({ timeout: 60_000 });
    const adaId = ((await (await ada.request.get(`${server.origin}/workspace-api/session`)).json()) as {
      principal: { user: { id: string } };
    }).principal.user.id;

    const currentAgent = await call<{ version: number }>(ada, server.origin, "copilot.agent.get", {});
    await call(ada, server.origin, "copilot.agent.update", { name: "Mochi", expectedVersion: currentAgent.version });

    const conn = await call<{ id: string }>(ada, server.origin, "models.connection.create", {
      preset: "openai", name: "Stand-in Chat", address: stub.url, key: STUB_KEY, limits: { concurrency: 16, timeoutMs: 30_000 },
    });
    expect((await call<{ ok: boolean }>(ada, server.origin, "models.connection.test", { id: conn.id })).ok).toBe(true);
    await call(ada, server.origin, "models.default.set", { kind: "chat", model: { connection: conn.id, model: "gpt-4.1" } });
    await call(ada, server.origin, "models.default.set", { kind: "fast", model: { connection: conn.id, model: "gpt-4.1-mini" } });
    await turnOnWithDefaults(
      (id, input) => call(ada, server.origin, id, input),
      ["copilot.callHosting", "minutes.meetings"],
    );

    // 2. Create Bob (attending), Dana (absent, in space), and Erin (absent, NOT in space).
    const bobId = await createMember(ada, bob, server.origin, "bob@example.com", "Bob Builder");
    const danaId = await createMember(ada, dana, server.origin, "dana@example.com", "Dana Absent");
    const erinId = await createMember(ada, erin, server.origin, "erin@example.com", "Erin Excluded");

    // Initialize Dana's and Erin's personal Workspace Agents.
    await call(dana, server.origin, "copilot.agent.get", {});
    await call(erin, server.origin, "copilot.agent.get", {});

    // 3. Create "Launch Space" with Ada, Bob, Dana (NOT Erin!).
    const space = await call<{ id: string }>(ada, server.origin, "chat.conversation.create", {
      kind: "space",
      name: "Launch Space",
      people: [bobId, danaId],
    });

    // Create the meeting inviting Bob, Dana, Erin.
    const { meeting } = await call<{ meeting: { id: string; code: string; link: string } }>(ada, server.origin, "meet.meeting.create", {
      title: "Launch Sync",
      invitees: [bobId, danaId, erinId],
    });

    // 4. Ada opens the meeting lobby in real Chrome and configures After-the-Meeting controls!
    await ada.goto(new URL(meeting.link, server.origin).href);
    const controls = ada.getByTestId("after-meeting-controls");
    await ada.getByRole("button", { name: "More options" }).click();
    await ada.getByRole("button", { name: "After the meeting" }).click();
    await expect(controls).toBeVisible({ timeout: 30_000 });
    await expect(ada.getByTestId("after-meeting-conversation").locator("option", { hasText: "Launch Space" })).toBeAttached({ timeout: 15_000 });
    await ada.getByTestId("after-meeting-conversation").selectOption(space.id);
    await expect(ada.getByTestId("after-meeting-conversation")).toBeEnabled({ timeout: 15_000 });
    await ada.getByTestId("after-meeting-review-toggle").click();
    await expect(ada.getByTestId("after-meeting-review-toggle")).toBeChecked({ timeout: 15_000 });
    await expect(ada.getByTestId("after-meeting-share-select")).toBeEnabled({ timeout: 15_000 });
    const share = ada.getByTestId("after-meeting-share-select");
    await share.selectOption("commenter");
    await expect.poll(async () => {
      const state = await call<{ meeting: { postMinutes?: { share?: string } } }>(ada, server.origin, "meet.meeting.get", { meeting: meeting.id });
      return state.meeting.postMinutes?.share;
    }).toBe("commenter");
    await share.selectOption("editor");

    // Verify meeting settings persisted on server.
    await expect.poll(async () => {
      const latest = await call<{ meeting: { conversation?: { id: string }; postMinutes?: { reviewBeforePost?: boolean; share?: string } } }>(ada, server.origin, "meet.meeting.get", { meeting: meeting.id });
      return `${latest.meeting.conversation?.id}:${latest.meeting.postMinutes?.reviewBeforePost}:${latest.meeting.postMinutes?.share}`;
    }, { timeout: 15_000 }).toBe(`${space.id}:true:editor`);

    // Invitees can prepare an update without submitting the join form.
    await bob.goto(new URL(meeting.link, server.origin).href);
    const prepare = bob.getByRole("button", { name: "Prepared update (optional)" });
    const update = bob.getByTestId("lobby-agent-update");
    await expect(prepare).toHaveAttribute("aria-expanded", "false");
    await bob.getByRole("button", { name: "More options" }).click();
    await expect(bob.getByRole("dialog", { name: "Settings" })).toBeVisible();
    await expect(bob.getByRole("button", { name: "After the meeting" })).toHaveCount(0);
    await bob.keyboard.press("Escape");
    await prepare.click();
    await update.fill("Ready for launch.");
    await prepare.click();
    await expect(update).toBeHidden();
    await prepare.click();
    await expect(update).toHaveValue("Ready for launch.");
    await expect(bob.locator(".mg-side form")).toHaveCount(0);
    await bob.goto("about:blank");

    // 5. Ada & Bob join the meeting (Dana & Erin stay absent), appoint Mochi, record agenda outcomes, and end the call.
    const adaJoined = await call<{ join: { call: { id: string } } }>(ada, server.origin, "meet.session.join", { code: meeting.code, clientKind: "page" });
    const callId = adaJoined.join.call.id;
    await call(bob, server.origin, "meet.session.join", { code: meeting.code, clientKind: "page" });
    const appointed = await call<{ delegation: { id: string } }>(ada, server.origin, "meet.agent.appoint", { call: callId, hear: false, notes: true });

    await call(ada, server.origin, "meet.agenda.update", { call: callId, goal: "Ship Q4 launch", items: [{ title: "Checklist", minutes: 15 }] });
    await call(ada, server.origin, "meet.agenda.advance", { call: callId, action: "open" });
    await call(ada, server.origin, "meet.agenda.decide", { call: callId, kind: "decision", text: "Ship Q4 release on Friday", confirmed: true });
    await call(ada, server.origin, "meet.agenda.decide", {
      call: callId, kind: "action", text: "Publish rollout checklist", owner: bobId, dueDate: "2026-12-20", confirmed: true, acceptedInMeeting: true,
    });
    await call(ada, server.origin, "meet.agenda.decide", {
      call: callId, kind: "action", text: "Review launch blog", owner: danaId, dueDate: "2026-12-21", confirmed: true,
    });
    await call(ada, server.origin, "rtc.call.end", { call: callId });

    // 6. Seed live transcript & generate minutes -> holds in pending_review ("show me first")!
    const transcriptId = randomUUID();
    await db.transcripts.add({
      id: transcriptId, workspace: "default", call: callId, owner: adaId, task: transcriptId, source: "live",
      liveSource: { call: callId, origin: { type: "meet.meeting", id: meeting.id }, owner: adaId, delegation: appointed.delegation.id, startedAt: Date.now() - 60_000, endedAt: Date.now() },
      state: "ready", language: "en", revision: 1, originalRevision: 1, sourceRevision: 1, completedTracks: ["mic-ada"],
      segments: [
        { segmentId: "e1", sourceTrack: "mic-ada", startMs: 1000, endMs: 4000, speaker: { label: "Ada" }, text: "Ship Q4 release on Friday.", language: "en" },
        { segmentId: "e2", sourceTrack: "mic-ada", startMs: 4500, endMs: 8000, speaker: { label: "Bob" }, text: "I accept publishing rollout checklist by Dec 20.", language: "en" },
        { segmentId: "e3", sourceTrack: "mic-ada", startMs: 8500, endMs: 11000, speaker: { label: "Ada" }, text: "Dana will review launch blog by Dec 21.", language: "en" },
      ],
    });
    await scriptChat([{
      text: JSON.stringify({
        items: [
          { kind: "decision", text: "Ship Q4 release on Friday", segments: ["e1"], due: null, owner: null },
          { kind: "action", text: "Publish rollout checklist", segments: ["e2"], due: null, owner: null },
          { kind: "action", text: "Review launch blog", segments: ["e3"], due: null, owner: null },
        ],
      }),
    }]);
    await call(ada, server.origin, "minutes.summary.generate", { transcript: transcriptId });

    // 7. Ada sees the "Show me first" pending review card in Meet UI and clicks "Approve and post minutes"!
    await ada.reload();
    await expect(ada.getByTestId("minutes-pending-review")).toBeVisible({ timeout: 30_000 });
    await expect(controls).toBeHidden();
    await info.attach("lobby-review-pending", { body: await ada.screenshot({ fullPage: true }), contentType: "image/png" });
    const approve = ada.getByTestId("approve-post-minutes");
    await approve.scrollIntoViewIfNeeded();
    await expect.poll(() => approve.evaluate(button => {
      const box = button.getBoundingClientRect();
      return [0.1, 0.5, 0.9].every(x => [0.1, 0.5, 0.9].every(y =>
        button.contains(document.elementFromPoint(box.left + x * box.width, box.top + y * box.height))));
    })).toBe(true);
    await approve.click();
    await expect(ada.getByTestId("minutes-posted")).toBeVisible({ timeout: 30_000 });

    await info.attach("lobby-review-posted", { body: await ada.screenshot({ fullPage: true }), contentType: "image/png" });

    // 8. Ada opens the linked Chat conversation and verifies the minutes summary + Drive file card!
    await ada.getByTestId("minutes-posted").getByRole("link", { name: "Open conversation" }).click();
    await expect(ada.getByText("Ship Q4 release on Friday")).toBeVisible({ timeout: 30_000 });
    await expect(ada.getByText("Publish rollout checklist")).toBeVisible();
    await expect(ada.locator(".chat-card, .ch-file-card, [data-testid='file-card'], a[href*='#/file/']").first()).toBeVisible({ timeout: 15_000 });

    // 9. HAT-62: Absent invitee Dana (in space) opens her private agent conversation and sees her recap!
    await dana.goto(`${server.origin}/#/chat/agent`);
    const recap = dana.getByTestId("meeting-recap");
    await expect(recap).toBeVisible({ timeout: 30_000 });
    await expect(recap).toContainText("Ship Q4 release on Friday");
    await expect(recap).toContainText("Review launch blog");
    await expect(recap.getByRole("link", { name: "Open meeting minutes" })).toBeVisible();

    // Absent invitee Erin (NOT in space, no read access) opens her private agent conversation and sees NO recap!
    await erin.goto(`${server.origin}/#/chat/agent`);
    await erin.waitForTimeout(1000);
    await expect(erin.getByTestId("meeting-recap")).toHaveCount(0);

    // 10. HAT-63 (Owner Decision #9): Bob opens Calendar › Tasks and sees his pending to-do marked "Accepted in the meeting",
    //     still waiting for Bob's confirmation, and confirms it!
    await bob.goto(`${server.origin}/#/calendar/tasks`);
    const pendingRegion = bob.locator(".cal-pending");
    await expect(pendingRegion).toBeVisible({ timeout: 30_000 });
    await expect(pendingRegion.getByRole("button", { name: "Publish rollout checklist" })).toBeVisible();
    await expect(pendingRegion.getByTestId("accepted-in-meeting")).toHaveText("Accepted in the meeting");

    await pendingRegion.getByRole("button", { name: "Confirm" }).click();
    await expect(bob.getByRole("status").filter({ hasText: "Task confirmed" })).toBeVisible({ timeout: 15_000 });
    await expect(bob.locator(".cal-board").getByRole("button", { name: "Publish rollout checklist", exact: true })).toBeVisible();
  } finally {
    await adaCtx.close();
    await bobCtx.close();
    await danaCtx.close();
    await erinCtx.close();
    await db.close();
    await stub.close();
    await server.stop();
    for (const close of closing.reverse()) await close();
  }
});

test("a named meeting previews joined people and lets the host request notes without starting capture", async ({ page, browser }, info) => {
  const server = await freshServer(MODULES);
  const guest = await browser.newPage();
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("button", { name: "Open the workspace" }).or(page.getByLabel("Provider")).first()).toBeVisible();
    const person = await createMember(page, guest, server.origin, "lena@example.com", "Lena");
    const { meeting } = await call(page, server.origin, "meet.meeting.create", {
      title: "Design weekly sync", invitees: [person], autoCapture: { recording: false, transcript: false },
    });
    const url = new URL(meeting.link, server.origin).href;
    await guest.goto(url);
    await expect(guest.getByRole("heading", { name: meeting.title })).toBeVisible();
    await expect(guest.locator(".mg-notes")).toHaveCount(0);
    await call(guest, server.origin, "meet.session.join", { code: meeting.code, clientKind: "page" });
    await page.goto(url);
    await expect(page.getByText("Lena is in this call")).toBeVisible();
    const notes = page.getByRole("button", { name: "Request notes for this meeting" });
    await expect(notes).toHaveAttribute("aria-pressed", "false");
    await info.attach("lobby-people", { body: await page.screenshot(), contentType: "image/png" });
    await notes.click();
    await expect(notes).toHaveAttribute("aria-pressed", "true");
    await page.reload();
    await expect(notes).toHaveAttribute("aria-pressed", "true");
    const saved = await call(page, server.origin, "meet.meeting.get", { meeting: meeting.id });
    expect(saved.meeting.autoCapture).toEqual({ notes: true, recording: false, transcript: false });
    await notes.click();
    await expect(notes).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByText("Lena is in this call")).toBeVisible();
    await page.setViewportSize({ width: 320, height: 640 });
    await expect(page.getByRole("button", { name: "Join now" })).toBeInViewport({ ratio: 1 });
    await info.attach("lobby-people-phone", { body: await page.screenshot(), contentType: "image/png" });
  } finally {
    await guest.close();
    await server.stop();
  }
});
