import { readFile } from "node:fs/promises";
import { test, expect } from "@playwright/test";
import { configureMinutes } from "../apps/api/src/minutes.testing.ts";
import { finishedRecording } from "../apps/api/src/transcription.testing.ts";
import { openWorkspaceDatabase } from "../platform/database/src/open.ts";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";
import { startModelStub } from "./support/model-stub.mjs";

test("a meeting organizer requests minutes, plays their original evidence and reopens the saved draft", async ({ page }, info) => {
  test.setTimeout(Math.max(info.timeout, 90_000));
  const server = await freshServer(CORE + ",files,drive,office,exchange,rtc,meet,recording,transcription,minutes,models", "embedded");
  const stub = await startModelStub();
  const db = await openWorkspaceDatabase(server.databaseUrl ? "postgres" : "sqlite", { directory: server.data, url: server.databaseUrl });
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toHaveCount(0);
    await expect.poll(async () => Boolean((await (await page.request.get(server.origin + "/workspace-api/session")).json()).principal?.workspace?.id)).toBe(true);
    const { principal } = await (await page.request.get(server.origin + "/workspace-api/session")).json();
    const { id } = await finishedRecording(db, server.blobs, principal.user.id, principal.workspace.id);
    const capture = await db.recordings.get(principal.workspace.id, id);
    expect(capture).toBeTruthy();
    await db.recordings.atomically(store => store.put({ ...capture!, revision: capture!.revision + 1,
      startedAt: Date.parse("2026-03-08T07:30:00Z"), originTimeZone: "America/Los_Angeles" }, capture!.revision));
    await configureMinutes(async (name, data) => {
      const result = await page.request.post(server.origin + "/workspace-api/capabilities/" + name, { data, headers: { origin: server.origin } });
      return { body: await result.json(), status: result.status() };
    }, stub);
    const fixture = `http://127.0.0.1:${stub.port}/stub/`;
    const speech = "Bring the report tomorrow.", commitment = "I will send the revised budget.";
    expect((await page.request.post(fixture + "script", { data: { model: "whisper-1", responses: [{ transcript: {
      text: speech + " " + commitment, language: "en", duration: 0.12,
      segments: [
        { type: "transcript.text.segment", id: "a", start: 0.01, end: 0.08, speaker: "A", text: speech },
        { type: "transcript.text.segment", id: "b", start: 0.08, end: 0.10, speaker: "B", text: commitment },
        { type: "transcript.text.segment", id: "c", start: 0.10, end: 0.12, speaker: "unknown", text: "", marks: ["inaudible"] },
      ],
    } }] } })).ok()).toBeTruthy();
    const notes = { items: [{ kind: "action", text: "Bring the report", segments: ["mic-1:0"], due: { phrase: "tomorrow", segmentId: "mic-1:0" } }] };
    expect((await page.request.post(fixture + "script", { data: { model: "gpt-4.1", responses: [{ text: JSON.stringify(notes) }] } })).ok()).toBeTruthy();
    const generations = async () => (await (await page.request.get(fixture + "requests")).json() as { path: string }[]).filter(entry => entry.path === "/v1/chat/completions").length;
    await page.goto("about:blank");
    await page.goto(server.origin + "/#/file/" + id);
    await page.getByRole("button", { name: "Generate transcript" }).click();
    const panel = page.getByRole("region", { name: "Meeting minutes" });
    const generate = panel.getByRole("button", { name: "Generate meeting minutes" });
    await expect(generate).toBeVisible();
    expect(await generations()).toBe(0);
    await generate.click();
    await expect(panel.getByText("Meeting minutes ready")).toBeVisible();
    await expect(panel.getByText("Bring the report", { exact: true })).toBeVisible();
    await panel.getByRole("button", { name: "0:01", exact: true }).click();
    await expect.poll(() => page.getByLabel("Play the recording").evaluate((element: HTMLMediaElement) => element.currentTime)).toBeGreaterThanOrEqual(0.009);
    const uncited = panel.locator("details").filter({ has: page.getByText("Uncited transcript passages (1)", { exact: true }) });
    await expect(uncited).toBeVisible();
    await expect(panel.getByText(commitment, { exact: true })).toBeHidden();
    await uncited.locator("summary").focus();
    await page.keyboard.press("Enter");
    await expect(uncited.getByRole("listitem")).toHaveCount(1);
    await expect(uncited.getByText(commitment, { exact: true })).toHaveAttribute("lang", "en");
    await expect(uncited.getByText("Confirmed speaker")).toHaveCount(0);
    const seek = page.evaluate(() => new Promise<number>(resolve => document.addEventListener("seeking",
      event => resolve((event.target as HTMLMediaElement).currentTime), { once: true, capture: true })));
    await uncited.getByRole("button", { name: "0:01", exact: true }).click();
    expect(await seek).toBeCloseTo(0.08, 2);
    await expect(page.getByLabel("Play the recording")).toHaveAttribute("src", new RegExp(id + "/objects/microphone\\.ogg$"));
    await test.info().attach("uncited-meeting-passage", { body: await panel.screenshot(), contentType: "image/png" });
    await page.reload();
    await expect(panel.getByText("Bring the report", { exact: true })).toBeVisible();
    await expect(panel.getByText(commitment, { exact: true })).toBeHidden();
    expect(await generations()).toBe(1);
    await expect(panel.getByText("Owner to be confirmed.")).toBeVisible();
    await expect(panel.getByText("Due date to be confirmed.")).toBeVisible();
    await expect(panel.getByText("2026-03-08")).toBeVisible();
    await panel.getByRole("button", { name: "Choose an owner" }).click();
    await panel.getByRole("button", { name: "Use suggested date" }).click();
    await expect(panel.getByLabel("Due date", { exact: true })).toHaveValue("2026-03-08");
    await panel.getByRole("combobox", { name: "Choose an owner" }).fill(principal.user.name);
    await panel.getByRole("option").filter({ hasText: principal.user.name }).click();
    const revision = "Reviewed at the meeting: [link](https://example.invalid) <img>.";
    await panel.getByLabel("Point text").fill(revision);
    await panel.getByRole("button", { name: "Save changes" }).click();
    await expect(panel.getByText(revision, { exact: true })).toBeVisible();
    await expect(panel.getByText("Edited", { exact: true })).toBeVisible();
    const delivered = page.waitForEvent("download");
    await panel.getByRole("button", { name: "Download Markdown" }).click();
    const download = await delivered;
    expect(download.suggestedFilename()).toBe("meeting-minutes.md");
    const path = await download.path();
    expect(path).toBeTruthy();
    const markdown = await readFile(path!, "utf8");
    expect(markdown).toContain("Reviewed at the meeting");
    expect(markdown).toContain("## Next steps");
    expect(markdown).toContain("Confirmed owner:");
    expect(markdown).toContain("Confirmed due date:");
    expect(markdown).not.toContain("[link](https:");
    expect(markdown).not.toContain("<img>");
    expect(markdown).toContain("0:01.010–0:01.080");
    await page.reload();
    await expect(panel.getByText(revision, { exact: true })).toBeVisible();
    expect(await generations()).toBe(1);
    expect((await panel.boundingBox())?.width).toBe(960);
    const image = test.info().outputPath("meeting-minutes-desktop.png");
    await panel.screenshot({ path: image });
    await test.info().attach("meeting-minutes-desktop", { path: image, contentType: "image/png" });
    await panel.getByRole("button", { name: "Create private Doc" }).click();
    const openDoc = panel.getByRole("link", { name: "Open minutes document" });
    const link = await openDoc.getAttribute("href", { timeout: 30_000 });
    expect(link).toMatch(/^#\/file\/[a-f0-9-]+$/);
    const file = link!.split("/").at(-1)!;
    expect((await db.files.catalog(principal.workspace.id, [file])).find(entry => entry.id === file)?.kind).toBe("smartdoc");
    const opened = await page.request.post(server.origin + "/workspace-api/capabilities/office.doc.read", { data: { id: file }, headers: { origin: server.origin } });
    expect(opened.ok()).toBeTruthy();
    const text = await opened.json();
    expect(text).toContain("## Next steps");
    expect(text).toContain(revision);
    await openDoc.click();
    await expect(page).toHaveTitle(/Meeting minutes/);
    await expect(page.locator("canvas:visible").first()).toBeVisible({ timeout: 60_000 });
    const smartDoc = test.info().outputPath("private-minutes-smart-doc.png");
    await page.screenshot({ path: smartDoc });
    await test.info().attach("private-minutes-smart-doc", { path: smartDoc, contentType: "image/png" });
    await page.goBack();
    await expect(openDoc).toHaveAttribute("href", link!);
    expect(await generations()).toBe(1);
    const transcript = page.getByRole("region", { name: "Transcript" });
    await transcript.getByRole("listitem").filter({ hasText: speech }).getByRole("button", { name: "Correct passage" }).click();
    await transcript.getByLabel("Passage text").fill("Bring the attendance report.");
    await transcript.getByRole("combobox", { name: "Choose speaker" }).fill(principal.user.name);
    await transcript.getByRole("option").filter({ hasText: principal.user.name }).click();
    await transcript.getByRole("button", { name: "Save changes" }).click();
    await expect(transcript.getByText("Bring the attendance report.", { exact: true })).toBeVisible();
    await expect(transcript.getByText("Confirmed speaker")).toContainText(principal.user.name);
    await expect(transcript.getByRole("listitem").filter({ hasText: "Bring the attendance report." }).getByText("Microphone room-mic")).toBeVisible();
    await expect(generate).toBeVisible();
    expect(await generations()).toBe(1);
    await transcript.getByRole("button", { name: "Previous revision" }).click();
    await expect(transcript.getByText(speech, { exact: true })).toBeVisible();
    await expect(transcript.getByText("Original transcript")).toBeVisible();
    await expect(transcript.getByRole("button", { name: "Correct passage" })).toHaveCount(0);
    await expect(panel.getByText(revision, { exact: true })).toBeVisible();
    await expect(openDoc).toHaveAttribute("href", link!);
    await transcript.getByRole("button", { name: "Next revision" }).click();
    await expect(transcript.getByText("Bring the attendance report.")).toBeVisible();
    await expect(generate).toBeVisible();
    expect((await page.request.post(fixture + "script", { data: { model: "gpt-4.1", responses: [{ text: JSON.stringify({
      items: [{ kind: "topic", text: "Attendance report", segments: ["mic-1:0"], due: null },
        { kind: "action", text: "Send the revised budget", segments: ["mic-1:1"], due: null }],
    }) }] } })).ok()).toBeTruthy();
    await generate.click();
    await expect(panel.getByText("Attendance report", { exact: true })).toBeVisible();
    await expect(panel.getByText("Send the revised budget", { exact: true })).toBeVisible();
    await expect(panel.getByText(/^Uncited transcript passages/)).toHaveCount(0);
    await expect(openDoc).toHaveCount(0);
    expect(await generations()).toBe(2);
    await transcript.getByRole("button", { name: "Previous revision" }).click();
    await expect(panel.getByText(revision, { exact: true })).toBeVisible();
    await expect(openDoc).toHaveAttribute("href", link!);
    await expect(uncited).toBeVisible();
    await expect(panel.getByText("Send the revised budget", { exact: true })).toHaveCount(0);
    await panel.getByRole("button", { name: "0:01", exact: true }).click();
    await expect.poll(() => page.getByLabel("Play the recording").evaluate((e: HTMLMediaElement) => e.currentTime)).toBeGreaterThanOrEqual(0.009);
    await test.info().attach("proofread-original-and-cited-minutes", { body: await page.screenshot(), contentType: "image/png" });
    await transcript.getByRole("button", { name: "Next revision" }).click();
    await transcript.getByRole("listitem").filter({ hasText: commitment }).getByRole("button", { name: "Correct passage" }).click();
    await transcript.getByRole("combobox", { name: "Choose speaker" }).fill(principal.user.name);
    await transcript.getByRole("option").filter({ hasText: principal.user.name }).click();
    await transcript.getByRole("button", { name: "Save changes" }).click();
    const attributed = transcript.getByRole("listitem").filter({ hasText: commitment });
    await expect(attributed.getByText("Confirmed speaker")).toContainText(principal.user.name);
    expect((await page.request.post(fixture + "script", { data: { model: "gpt-4.1", responses: [{ text: JSON.stringify({
      items: [{ kind: "topic", text: "Attendance report", segments: ["mic-1:0"], due: null }],
    }) }] } })).ok()).toBeTruthy();
    await generate.click();
    await uncited.locator("summary").click();
    await expect(uncited.getByText(commitment, { exact: true })).toBeVisible();
    await expect(uncited.getByText("Confirmed speaker")).toContainText(principal.user.name);
    await expect(uncited.getByText("Microphone room-mic")).toBeVisible();
    expect(await generations()).toBe(3);
    await test.info().attach("confirmed-uncited-speaker", { body: await panel.screenshot(), contentType: "image/png" });
  } finally { await db.close(); await stub.close(); await server.stop(); }
});
