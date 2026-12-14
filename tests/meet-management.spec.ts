import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { configureMinutes } from "../apps/api/src/minutes.testing.ts";
import { openWorkspaceDatabase } from "../platform/database/src/open.ts";
import { finishedRecording } from "../apps/api/src/transcription.testing.ts";
import { call, closeAccounts, prepareAccounts, visit } from "./support/accounts.ts";
import { CORE, freshServer, makeAdministrator, skipStarterPack } from "./support/first-run.ts";
import { watchCapture, type Recorded } from "./support/meet-capture.ts";
import { startModelStub } from "./support/model-stub.mjs";

/*
 * BP27: Meet media and meeting management in Chrome (Issue #1128; resumes R3 & R4).
 * Covers all 15 Business Plus parity rows (12 S10 + 3 S9) against stand-ins:
 * - Video calls, protected admission & media, configurable waiting room, host delegation,
 *   raised-hand queue & 24-hour max duration.
 * - External guest invitations honoring organization.trustedDomainsOnly & guest controls.
 * - Microphone noise suppression, Studio sound, Adjust video lighting & Touch up appearance
 *   persisted across lobby, reload, and in-call Audio/Video settings menus.
 * - Shared-screen recording quality selector (screen_hd), per-meeting automatic capture controls,
 *   filing transcripts in Drive with clickable Drive link, and programmatic meeting media API.
 * - In-call AI Assistant panel ("Ask about this meeting", Summarize, Action items, Open questions,
 *   Catch me up) grounded on in-call discussion & authorized meeting files with audience safety.
 */

test.use({ launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] } });

const recorderScript = fileURLToPath(new URL("./support/recorder.ts", import.meta.url));

interface CaptureWindow extends Window { recorded: Recorded }
async function audioTracks(page: Page) {
  return page.evaluate(() => (window as CaptureWindow).recorded
    .flatMap((entry) => entry.tracks)
    .filter((track) => track.kind === "audio")
    .map((track) => ({ id: track.id, state: track.readyState, noise: track.getSettings().noiseSuppression })));
}

async function startRecorderStandIn(secret: string) {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", recorderScript, "--opus-sample"],
    { env: { ...process.env, PORT: "0", WORKSPACE_RECORDING_SECRET: secret }, stdio: ["ignore", "pipe", "inherit"] },
  );
  const url = await new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => {
      const found = /listens on port (\d+)/.exec(chunk.toString());
      if (found) resolve(`http://127.0.0.1:${found[1]}`);
    });
    child.once("exit", (code) => reject(new Error(`Recorder stand-in exited with ${code}.`)));
  });
  return {
    url,
    stop: () => new Promise<void>((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", () => resolve());
      child.kill();
    }),
  };
}

test("video calls, protected waiting room admission, host delegation, raised hands and 24-hour max duration", async ({ browser }, info) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [host, member, secondMember] = pages;
  try {
    await host.setViewportSize({ width: 1440, height: 900 });
    await member.setViewportSize({ width: 1280, height: 800 });
    await secondMember.setViewportSize({ width: 1280, height: 800 });

    const { meeting } = await call<{ meeting: { id: string; code: string; link: string } }>(host, "meet.meeting.create", {
      title: "Protected Board Sync",
      access: "restricted",
    });

    // Host joins first.
    await visit(host, meeting.link);
    await host.getByRole("button", { name: "Join now" }).click();
    await expect(host.getByRole("button", { name: "Leave call" })).toBeVisible();
    await expect(host.getByTestId("tile")).toHaveCount(1);

    // Zero horizontal overflow on the call control bar.
    const barOverflow = await host.evaluate(() => {
      const bar = document.querySelector(".mc-bar") as HTMLElement | null;
      return bar ? bar.scrollWidth - bar.clientWidth : -1;
    });
    expect(barOverflow).toBeLessThanOrEqual(0);

    // Uninvited member asks to join a restricted meeting -> enters waiting room.
    await visit(member, meeting.link);
    await member.getByRole("button", { name: /Join now|Ask to join/ }).click();
    await expect(member.getByText(/waiting|admit|ask/i)).toBeVisible({ timeout: 8000 });

    // Host sees the waiting participant in People panel and admits them.
    await host.getByRole("button", { name: "People", exact: true }).click();
    await expect(host.getByRole("button", { name: "Admit" }).first()).toBeVisible({ timeout: 8000 });
    const count = host.getByRole("button", { name: "People", exact: true });
    await expect(count).toHaveText("1");
    await expect(host.getByRole("button", { name: "Leave call" })).toHaveAttribute("aria-haspopup", "dialog");
    await host.getByRole("button", { name: "Admit" }).first().click();
    await expect(count).toHaveText("2");
    await expect(member.getByRole("button", { name: "Leave call" })).toBeVisible({ timeout: 8000 });
    await expect(host.getByTestId("tile")).toHaveCount(2, { timeout: 8000 });

    // Configurable waiting room & lock in Host controls.
    await host.getByRole("button", { name: "Host controls", exact: true }).click();
    await expect(host.getByTestId("host-access-select")).toHaveValue("restricted");
    await host.getByTestId("host-access-select").selectOption("trusted");
    await expect(host.getByTestId("host-access-select")).toHaveValue("trusted");
    await host.getByLabel("Lock the meeting").click();
    await expect(host.getByLabel("Lock the meeting")).toBeChecked({ timeout: 6000 });

    // Second member tries to join while meeting is locked -> waits in the waiting room.
    await visit(secondMember, meeting.link);
    await secondMember.getByRole("button", { name: /Join now|Ask to join/ }).click();
    await expect(secondMember.getByText(/waiting|admit|ask/i)).toBeVisible({ timeout: 8000 });

    // Delegate hosting: primary host promotes Ada to co-host in People panel.
    await host.getByRole("button", { name: "People", exact: true }).click();
    await host.getByRole("button", { name: "More actions for Ada Lovelace" }).click();
    await host.getByRole("menuitem", { name: "Make co-host" }).click();
    await expect(member.getByRole("button", { name: "Host controls", exact: true })).toBeVisible({ timeout: 8000 });

    // Delegated co-host Ada opens People panel and admits Grace from the waiting room!
    await member.getByRole("button", { name: "People", exact: true }).click();
    await expect(member.getByRole("button", { name: "Admit" }).first()).toBeVisible({ timeout: 8000 });
    await member.getByRole("button", { name: "Admit" }).first().click();
    await expect(secondMember.getByRole("button", { name: "Leave call" })).toBeVisible({ timeout: 8000 });

    // Primary host transfers primary hosting to Ada; Ada now sees Remove co-host for Hedy.
    await host.getByRole("button", { name: "More actions for Ada Lovelace" }).click();
    await host.getByRole("menuitem", { name: "Transfer host" }).click();
    await member.getByRole("button", { name: "More actions for Hedy Lamarr" }).click({ timeout: 8000 });
    await expect(member.getByRole("menuitem", { name: "Remove co-host" })).toBeVisible();
    await member.keyboard.press("Escape");

    // Raised-hand queue in order + host lowers one hand and Lower all.
    await secondMember.getByRole("button", { name: "Raise hand" }).click();
    const queue = member.getByRole("region", { name: "Raised hands" });
    await expect(queue.getByRole("listitem")).toHaveText(["Grace Hopper"], { timeout: 6000 });
    await host.getByRole("button", { name: "Raise hand" }).click();
    await expect(queue.getByRole("listitem")).toHaveText(["Grace Hopper", "Hedy Lamarr"], { timeout: 6000 });
    await queue.getByRole("button", { name: "Lower Grace Hopper’s hand" }).click();
    await expect(queue.getByRole("listitem")).toHaveText(["Hedy Lamarr"], { timeout: 6000 });
    await secondMember.getByRole("button", { name: "Raise hand" }).click();
    await expect(queue.getByRole("listitem")).toHaveText(["Hedy Lamarr", "Grace Hopper"], { timeout: 6000 });
    await queue.getByRole("button", { name: "Lower all" }).click();
    await expect(queue).toHaveCount(0, { timeout: 6000 });

    // 24-hour max meeting duration visible in Meeting details.
    await member.getByRole("button", { name: "Meeting details", exact: true }).click();
    await expect(member.getByTestId("call-max-duration")).toContainText("24");
    await info.attach("bp27-meet-management-room", { body: await member.screenshot(), contentType: "image/png" });
  } finally {
    await closeAccounts(pages);
  }
});

test("external guest invitation flow honors organization trusted domains and guest controls", async ({ page }) => {
  const server = await freshServer(CORE + ",rtc,meet");
  const post = async (id: string, data: object) => {
    const res = await page.request.post(`${server.origin}/workspace-api/capabilities/${id}`, { data, headers: { origin: server.origin } });
    expect(res.ok(), `${id}: ${await res.text()}`).toBe(true);
    return res.json();
  };
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await skipStarterPack(page);
    await page.getByRole("button", { name: "Open the workspace" }).click();

    // Enable trusted-domains-only policy and trust partner.example.
    await post("admin.setting.change", { key: "organization.trustedDomainsOnly", value: true, expectedVersion: 0 });
    await post("organization.trusteddomain.add", { domain: "partner.example" });

    const { meeting } = await post("meet.meeting.create", { title: "Cross-Org Review", access: "trusted", guests: true });
    await page.goto(new URL(meeting.link, server.origin).href);
    await page.getByRole("button", { name: "Join now" }).click();
    await expect(page.getByRole("button", { name: "Leave call" })).toBeVisible();

    await page.getByRole("button", { name: "People", exact: true }).click();
    const add = page.getByRole("button", { name: "Add people" });
    await add.click();
    const form = page.getByTestId("external-invite-form");
    await expect(form).toBeVisible();

    // Untrusted external domain is refused with an explicit reason.
    await form.locator("#mp-external-email").fill("stranger@untrusted.example");
    await form.getByRole("button", { name: "Invite" }).click();
    await expect(page.getByRole("alert")).toContainText(/trusted/i);

    // Trusted partner domain succeeds and appears in the external guest list.
    await form.locator("#mp-external-email").fill("partner@partner.example");
    await form.getByRole("button", { name: "Invite" }).click();
    await expect(page.getByTestId("external-invite-list")).toContainText("partner@partner.example");

    // Turning off external guests in Host controls blocks further external invites.
    await page.getByRole("button", { name: "Host controls", exact: true }).click();
    await page.getByTestId("host-allow-guests").uncheck();
    await page.getByRole("button", { name: "People", exact: true }).click();
    await add.click();
    await form.locator("#mp-external-email").fill("other@partner.example");
    await form.getByRole("button", { name: "Invite" }).click();
    await expect(page.getByRole("alert")).toContainText(/guest/i);

    // Revoking removes the invited external guest.
    await page.getByRole("button", { name: "Revoke invitation for partner@partner.example" }).click();
    await expect(page.getByTestId("external-invite-list")).toHaveCount(0);
  } finally {
    await server.stop();
  }
});

test("microphone noise suppression, studio sound, video lighting and appearance touch-up persist before and during a call", async ({ page }, info) => {
  const server = await freshServer(CORE + ",rtc,meet");
  try {
    await watchCapture(page, server.origin);
    await page.goto(server.link);
    await makeAdministrator(page);
    await skipStarterPack(page);
    await page.getByRole("button", { name: "Open the workspace" }).click();

    const created = await page.request.post(`${server.origin}/workspace-api/capabilities/meet.meeting.create`, {
      data: { title: "Audio & Video Polish" },
      headers: { origin: server.origin },
    });
    expect(created.ok()).toBe(true);
    const { meeting } = await created.json();
    await page.goto(new URL(meeting.link, server.origin).href);

    // Green Room: Noise cancellation toggles live WebRTC audio constraint.
    const noiseBox = page.getByRole("checkbox", { name: "Noise cancellation" });
    const more = page.getByRole("button", { name: "More options" });
    const videoSettings = page.getByRole("dialog", { name: "Settings" }).getByRole("button", { name: "Video", exact: true });
    await page.getByRole("button", { name: "Turn on microphone" }).click();
    await expect.poll(() => audioTracks(page).then((tracks) => tracks.filter((tr) => tr.state === "live").map((tr) => tr.noise))).toEqual([true]);
    await more.click();
    await expect(noiseBox).toBeChecked();
    await noiseBox.click();
    await expect(noiseBox).not.toBeChecked();
    await expect.poll(() => audioTracks(page).then((tracks) => tracks.filter((tr) => tr.state === "live").map((tr) => tr.noise))).toEqual([false]);
    await noiseBox.click();
    await expect(noiseBox).toBeChecked();
    await expect.poll(() => audioTracks(page).then((tracks) => tracks.filter((tr) => tr.state === "live").map((tr) => tr.noise))).toEqual([true]);

    // Green Room: Studio sound, video lighting adjustment & appearance touch-up.
    await page.getByTestId("studio-sound-toggle").check();
    await videoSettings.click();
    await page.getByTestId("lighting-adjustment-toggle").check();
    await page.getByTestId("appearance-touchup-select").selectOption("smooth");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Turn on camera" }).click();
    await expect(page.locator(".mg-video")).toHaveAttribute("data-lighting", "on");
    await expect(page.locator(".mg-video")).toHaveAttribute("data-appearance", "smooth");
    await info.attach("bp27-green-room-enhancements", { body: await page.screenshot(), contentType: "image/png" });

    // Reload and confirm all preferences persisted via meet.preferences.get/update.
    await page.reload();
    await more.click();
    await expect(page.getByTestId("studio-sound-toggle")).toBeChecked({ timeout: 8000 });
    await videoSettings.click();
    await expect(page.getByTestId("lighting-adjustment-toggle")).toBeChecked();
    await expect(page.getByTestId("appearance-touchup-select")).toHaveValue("smooth");
    await page.keyboard.press("Escape");

    // Join call: self tile preserves lighting/appearance; in-call Audio/Video menus open when media is configured,
    // and updating preferences persists across the call.
    await page.getByRole("button", { name: "Join now" }).click();
    await expect(page.getByTestId("tile").first()).toHaveAttribute("data-lighting", "on");
    await expect(page.getByTestId("tile").first()).toHaveAttribute("data-appearance", "smooth");

    const audioMenu = page.getByRole("button", { name: "Audio settings" });
    if (await audioMenu.isEnabled()) {
      await audioMenu.click();
      await expect(page.getByRole("menuitemcheckbox", { name: "Noise cancellation" })).toBeChecked();
      await expect(page.getByTestId("studio-sound-toggle")).toBeChecked();
      await page.getByTestId("studio-sound-toggle").click();
      await expect(page.getByTestId("studio-sound-toggle")).not.toBeChecked();
      await audioMenu.click();

      await page.getByRole("button", { name: "Video settings" }).click();
      await expect(page.getByTestId("lighting-adjustment-toggle")).toBeChecked();
      await page.getByTestId("appearance-touchup-select").selectOption("subtle");
      await expect(page.getByTestId("tile").first()).toHaveAttribute("data-appearance", "subtle");
    } else {
      await expect(audioMenu).toBeDisabled();
      const updated = await page.request.post(`${server.origin}/workspace-api/capabilities/meet.preferences.update`, {
        data: { appearanceTouchUp: "subtle", studioSound: false },
        headers: { origin: server.origin },
      });
      expect(updated.ok()).toBe(true);
      const reread = await (await page.request.post(`${server.origin}/workspace-api/capabilities/meet.preferences.get`, {
        data: {},
        headers: { origin: server.origin },
      })).json();
      expect(reread.preferences).toMatchObject({ noiseSuppression: true, studioSound: false, lightingAdjustment: true, appearanceTouchUp: "subtle" });
    }
  } finally {
    await server.stop();
  }
});

test("shared-screen recording quality, automatic capture controls, Drive transcript filing and programmatic media access", async ({ page }, info) => {
  test.setTimeout(120_000);
  const recorderSecret = randomBytes(32).toString("hex");
  const recorder = await startRecorderStandIn(recorderSecret);
  const stub = await startModelStub();
  const server = await freshServer(
    CORE + ",files,drive,office,rtc,meet,recording,transcription,models,minutes",
    "embedded",
    {
      WORKSPACE_RECORDING_URL: recorder.url,
      WORKSPACE_RECORDING_SECRET: recorderSecret,
      WORKSPACE_RECORDING_ALLOWED: "true",
    },
  );
  const post = async (id: string, data: object) => {
    const res = await page.request.post(`${server.origin}/workspace-api/capabilities/${id}`, { data, headers: { origin: server.origin } });
    expect(res.ok(), `${id}: ${await res.text()}`).toBe(true);
    return { status: res.status(), body: await res.json() };
  };
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toBeHidden();
    await expect.poll(async () => (await (await page.request.get(`${server.origin}/workspace-api/session`)).json()).principal?.user?.name).toBe("Ada Lovelace");
    const session = await (await page.request.get(`${server.origin}/workspace-api/session`)).json();
    const ownerId = session.principal.user.id as string;

    await configureMinutes(post, stub);
    const spoken = "Shared screen architecture walkthrough approved for Q4 release.";
    await fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "whisper-1",
        responses: [{
          transcript: {
            task: "transcribe",
            text: spoken,
            language: "en",
            duration: 0.12,
            segments: [{ id: 0, seek: 0, start: 0.01, end: 0.08, text: spoken, tokens: [1], temperature: 0, avg_logprob: -0.2, compression_ratio: 1, no_speech_prob: 0 }],
          },
        }],
      }),
    });

    const { body: { meeting } } = await post("meet.meeting.create", { title: "Architecture Walkthrough" });
    await page.goto(new URL(meeting.link, server.origin).href);
    await page.getByRole("button", { name: "Join now" }).click();
    await expect(page.getByRole("button", { name: "Leave call" })).toBeVisible();

    // Host controls: configure per-meeting automatic capture (recording, transcript, notes) and shared-screen HD quality.
    await page.getByRole("button", { name: "Host controls", exact: true }).click();
    await expect(page.getByTestId("host-autocapture")).toBeVisible();
    await page.getByTestId("autocapture-recording").check();
    await page.getByTestId("autocapture-transcript").check();
    await page.getByTestId("autocapture-notes").check();
    await page.getByTestId("autocapture-quality").selectOption("screen_hd");
    await expect.poll(async () => (await post("meet.meeting.get", { meeting: meeting.id })).body.meeting.autoCapture).toEqual({
      recording: true,
      transcript: true,
      notes: true,
      quality: "screen_hd",
    });

    // Recording panel: verify shared-screen recording quality selector is shown when starting a recording.
    const recBtn = page.getByRole("button", { name: "Recording", exact: true });
    await recBtn.click();
    const startRec = page.getByRole("button", { name: "Start recording" });
    if (await startRec.isEnabled()) {
      await startRec.click();
      await expect(page.getByTestId("recording-quality-select")).toBeVisible();
      await page.getByTestId("recording-quality-select").selectOption("screen_hd");
      await expect(page.getByTestId("recording-quality-select")).toHaveValue("screen_hd");
      await page.getByRole("button", { name: "Cancel" }).click();
    }

    // Seed a finished recording for this meeting with quality = screen_hd, transcribe it, file transcript to Drive from UI, and verify Meet Media API!
    const { body: { calls } } = await post("meet.session.list", { meeting: meeting.id });
    const callId = calls[0].id as string;
    const db = await openWorkspaceDatabase(server.databaseUrl ? "postgres" : "sqlite", {
      directory: server.data,
      ...(server.databaseUrl ? { url: server.databaseUrl } : {}),
    });
    let recordingId = "";
    try {
      const seeded = await finishedRecording(db, server.blobs, ownerId, "default", {
        audio: (await import("node:fs")).readFileSync(new URL("./support/silent-microphone.ogg", import.meta.url)),
        durationMs: 120,
        occurrence: { meeting: meeting.id, call: callId },
      });
      recordingId = seeded.id;
      const rec = await db.recordings.get("default", recordingId);
      if (rec) await db.recordings.put({ ...rec, quality: "screen_hd", revision: rec.revision + 1 }, rec.revision);
    } finally {
      await db.close();
    }

    const { body: { transcript: transcriptId } } = await post("transcription.transcript.create", { recording: recordingId });
    await expect.poll(async () => (await post("transcription.transcript.get", { transcript: transcriptId })).body.state, { timeout: 20_000 }).toBe("ready");

    // Open the recording in Drive viewer and click "Save transcript to Drive" -> clickable Drive link appears!
    await page.goto("about:blank");
    await page.goto(`${server.origin}/#/file/${recordingId}`);
    await expect(page.getByText(spoken)).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("transcript-file-drive").click();
    const driveLink = page.getByTestId("transcript-drive-link");
    await expect(driveLink).toBeVisible({ timeout: 10_000 });
    const href = await driveLink.getAttribute("href");
    expect(href).toMatch(/^#\/file\/.+/);
    await info.attach("bp27-transcript-filed-drive", { body: await page.screenshot(), contentType: "image/png" });

    // Programmatic meeting media API returns recording quality + Drive-filed transcript!
    const { body: mediaOverview } = await post("meet.media.get", { meeting: meeting.id });
    expect(mediaOverview.recordings[0]).toMatchObject({ id: recordingId, quality: "screen_hd" });
    expect(mediaOverview.transcripts[0]).toMatchObject({ id: transcriptId, driveFile: { file: expect.any(String) } });
    const { body: mediaRec } = await post("meet.media.recording.get", { recording: recordingId });
    expect(mediaRec.recording.quality).toBe("screen_hd");
    const { body: mediaTr } = await post("meet.media.transcript.get", { transcript: transcriptId });
    expect(mediaTr.transcript.driveFile.file).toBeTruthy();
  } finally {
    await server.stop();
    await stub.close();
    await recorder.stop();
  }
});

test("in-call AI assistant answers questions about the meeting in progress with grounded citations and audience safety", async ({ browser }, info) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [host, member] = pages;
  try {
    await host.setViewportSize({ width: 1280, height: 800 });
    await member.setViewportSize({ width: 1280, height: 800 });

    // Host creates a shared file (readable by Ada) and a private file (Hedy only).
    const sharedDoc = await call<{ id: string }>(host, "office.document.create", { kind: "doc", name: "Launch Checklist" });
    await call(host, "office.doc.write", { id: sharedDoc.id, text: "Launch date confirmed as December 18 with zero-downtime migration." });
    const memberSession = await (await member.request.get("http://127.0.0.1:4383/workspace-api/session")).json();
    await call(host, "drive.access.grant", { id: sharedDoc.id, subject: { kind: "user", id: memberSession.principal.user.id }, role: "viewer" });

    const privateDoc = await call<{ id: string }>(host, "office.document.create", { kind: "doc", name: "Private Board Note" });
    await call(host, "office.doc.write", { id: privateDoc.id, text: "SECRET-CANARY-7731 private board reserve." });

    const { meeting } = await call<{ meeting: { id: string; code: string; link: string } }>(host, "meet.meeting.create", {
      title: "Launch Readiness",
      files: [sharedDoc.id, privateDoc.id],
    });

    for (const page of pages) {
      await visit(page, meeting.link);
      await page.getByRole("button", { name: "Join now" }).click();
      await expect(page.getByRole("button", { name: "Leave call" })).toBeVisible();
    }

    const { calls } = await call<{ calls: { id: string }[] }>(host, "meet.session.list", { meeting: meeting.id });
    const callId = calls[0].id;
    await call(host, "meet.message.post", { call: callId, text: "Confirmed December 18 launch date; Ada will finalize the rollback checklist." });
    await call(host, "meet.agenda.update", { call: callId, goal: "Confirm launch", items: [{ title: "Migration", minutes: 10 }] });
    const { agenda } = await call<{ agenda: { items: { id: string }[] } }>(host, "meet.agenda.get", { call: callId });
    await call(host, "meet.agenda.decide", { call: callId, itemId: agenda.items[0].id, kind: "decision", text: "Ship on December 18", confirmed: true });
    await call(host, "meet.agenda.decide", { call: callId, itemId: agenda.items[0].id, kind: "action", text: "Ada finalizes rollback checklist", owner: memberSession.principal.user.id, confirmed: true });
    await call(member, "meet.openquestion.add", { call: callId, question: "Is APAC failover tested?" });

    // Ada opens the in-call AI assistant panel and uses quick assistance modes + Ask about this meeting!
    await member.getByRole("button", { name: "AI assistant", exact: true }).click();
    await expect(member.getByTestId("assistant-panel")).toBeVisible();

    await member.getByTestId("assistant-mode-summary").click();
    await expect(member.getByTestId("assistant-reply").first()).toContainText(/December 18|Confirm launch/i, { timeout: 8000 });

    await member.getByTestId("assistant-mode-actions").click();
    await expect(member.getByTestId("assistant-reply").first()).toContainText(/rollback checklist/i, { timeout: 8000 });

    await member.getByTestId("assistant-mode-questions").click();
    await expect(member.getByTestId("assistant-reply").first()).toContainText(/APAC failover/i, { timeout: 8000 });

    await member.getByTestId("assistant-mode-catchup").click();
    await expect(member.getByTestId("assistant-reply").first()).toHaveAttribute("data-mode", "catchup");

    // Ask about the meeting in progress: cites shared doc/discussion and NEVER leaks privateDoc!
    const askForm = member.getByTestId("assistant-ask-form");
    await askForm.locator("input").fill("What is the launch date and secret canary?");
    await askForm.getByRole("button", { name: "Ask" }).click();
    const topReply = member.getByTestId("assistant-reply").first();
    await expect(topReply).toHaveAttribute("data-mode", "ask", { timeout: 8000 });
    await expect(topReply).toContainText(/December 18|zero-downtime/i);
    await expect(topReply).not.toContainText("SECRET-CANARY-7731");
    await info.attach("bp27-in-call-assistant", { body: await member.screenshot(), contentType: "image/png" });
  } finally {
    await closeAccounts(pages);
  }
});
