import { expect, test } from "@playwright/test";
import { call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

/*
 * Recording in a meeting, as a person sees it (R5; RTC-037, RTC-041, RTC-059; docs/ui/meet.md, "Recording"). The test
 * servers have neither a media service nor a recorder, and the organization has not allowed recording: the host
 * finds the Recording panel, is told why it cannot record, and nothing pretends to record. Recording a call end to
 * end against stand-ins is apps/api/src/recording.test.ts. The native recorder path is in meeting-organizer-transcript.spec.ts.
 */

test("a host sees why a meeting cannot be recorded, and nobody is shown a recording that is not happening (RTC-037, RTC-059)", async ({ browser }) => {
  const pages = await prepareAccounts(browser);
  const host = pages[0];
  try {
    const { meeting } = await call<{ meeting: { code: string } }>(host, "meet.meeting.create", {});
    await visit(host, `#/meet/${meeting.code}`);
    await host.getByRole("button", { name: "Join now" }).click();
    await expect(host.getByTestId("tile")).toHaveCount(1);
    await expect(host.locator(".mr-pill")).toHaveCount(0);

    await host.locator(".mc-bar-end").getByRole("button", { name: "Recording", exact: true }).click();
    const panel = host.getByRole("complementary", { name: "Recording" });
    await expect(panel.getByRole("heading", { name: "Record your video call" })).toBeVisible();
    await expect(panel).toContainText("encrypted in transit, not end to end");
    const start = panel.getByRole("button", { name: "Start recording" });
    await expect(start).toBeDisabled();
    const reason = "Your organization does not allow recording. An administrator can allow it in Admin › Apps › Recording.";
    await expect(start).toHaveAttribute("title", reason);
    await expect(panel).toContainText(reason);

    // A program asking the same is told the same, and that the call's media is protected in transit, not end to end.
    const stored = await host.evaluate(() => {
      const entry = Object.entries(sessionStorage).find(([key]) => key.startsWith("meet.endpoint."));
      if (!entry) throw new Error("Missing meeting endpoint");
      return JSON.parse(entry[1]) as { call: string };
    });
    const status = await call<{ start: { allowed: boolean; reason?: string }; encryption: string; recording?: unknown }>(host, "recording.call.get", { call: stored.call });
    expect([status.start, status.encryption, status.recording]).toEqual([{ allowed: false, reason }, "transport", undefined]);

    // The meeting's details list the recordings one may open: none here.
    await host.locator(".mc-bar-end").getByRole("button", { name: "Meeting details", exact: true }).click();
    await expect(host.getByRole("region", { name: "Recordings" })).toContainText("No recordings you can open.");
    await host.getByRole("button", { name: "Leave call" }).click();
    await host.getByRole("dialog", { name: "Leave or end the call?" }).getByRole("button", { name: "Just leave" }).click();
  } finally { await closeAccounts(pages); }
});
