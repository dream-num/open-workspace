import { expect, test } from "@playwright/test";
import { call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

/*
 * Meet interaction in Chrome (MA7; AGH-160 to AGH-165; HAT-51, HAT-53, HAT-54, HAT-55):
 * Polls (anonymous), Q&A queue, emoji reactions + host toggle, breakout rooms (create/open/help/broadcast/close)
 * and quick quizzes with score reveal — verified on desktop (1440×900) and phone (390×844) with zero bar overflow.
 */

test("desktop & phone: polls, Q&A queue, emoji reactions, breakout rooms and quick quizzes work with no model", async ({ browser }, info) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [host, member] = pages;
  try {
    await host.setViewportSize({ width: 1440, height: 900 });
    await member.setViewportSize({ width: 390, height: 844 });

    const { meeting } = await call<{ meeting: { link: string } }>(host, "meet.meeting.create", { title: "MA7 Interaction Review" });
    for (const page of pages) {
      await visit(page, meeting.link);
      await page.getByRole("button", { name: "Join now" }).click();
      await expect(page.getByTestId("reactions-button")).toBeVisible();
    }

    // Verify ZERO horizontal overflow on .mc-bar at BOTH desktop (1440×900) and phone (390×844)!
    for (const [label, page] of [["desktop", host], ["phone", member]] as const) {
      const overflow = await page.evaluate(() => {
        const bar = document.querySelector(".mc-bar") as HTMLElement | null;
        return {
          docOverflow: document.documentElement.scrollWidth - window.innerWidth,
          barOverflow: bar ? bar.scrollWidth - bar.clientWidth : -1,
          barRect: bar ? bar.getBoundingClientRect().toJSON() : null,
        };
      });
      expect(overflow.docOverflow, `${label} document horizontal overflow`).toBeLessThanOrEqual(0);
      expect(overflow.barOverflow, `${label} .mc-bar horizontal overflow`).toBeLessThanOrEqual(0);
    }

    const desktopBar = await host.locator(".mc-bar").boundingBox();
    const phoneBar = await member.locator(".mc-bar").boundingBox();
    const desktopReactBtn = await host.getByTestId("reactions-button").boundingBox();
    await host.getByTestId("reactions-button").click();
    const desktopStripBox = await host.getByTestId("reactions-strip").boundingBox();
    await host.getByTestId("reactions-button").click();

    // 1. Emoji reactions: participant sends 🎉, both see the rising reaction bubble; host disables reactions!
    await member.getByTestId("reactions-button").click();
    await expect(member.getByTestId("reactions-strip")).toBeVisible();
    const stripBox = await member.getByTestId("reactions-strip").boundingBox();
    expect(stripBox).toBeTruthy();
    expect(stripBox!.x + stripBox!.width).toBeLessThanOrEqual(390);
    await member.getByTestId("reaction-pick-🎉").click();
    await expect(member.getByTestId("reactions-overlay")).toContainText("🎉");
    await expect(host.getByTestId("reactions-overlay")).toContainText("🎉", { timeout: 6000 });

    // Host turns reactions off in Host controls; participant's reactions button becomes disabled with reason!
    await host.getByRole("button", { name: "Host controls", exact: true }).click();
    await host.getByTestId("host-reactions-toggle").click();
    await expect(member.getByTestId("reactions-button")).toBeDisabled({ timeout: 6000 });

    // 2. Polls (anonymous): host launches poll, member votes, host closes; ZERO voter identity shown!
    await host.getByRole("button", { name: "Activities", exact: true }).click();
    await member.getByRole("button", { name: "Activities", exact: true }).click();
    const activitiesBox = await host.getByRole("complementary", { name: "Activities" }).boundingBox();
    expect(activitiesBox).toBeTruthy();
    const fmt = (b: { width: number; height: number } | null) => (b ? `${Math.round(b.width)}×${Math.round(b.height)}` : "none");
    console.log(`Meet interaction CSS px — desktop(1440×900): bar ${fmt(desktopBar)}, reactBtn ${fmt(desktopReactBtn)}, strip ${fmt(desktopStripBox)}, activities ${fmt(activitiesBox)}; phone(390×844): bar ${fmt(phoneBar)}, strip ${fmt(stripBox)}`);
    await info.attach("meet-interaction-measures", {
      body: JSON.stringify({ desktopBar, desktopReactBtn, desktopStripBox, activitiesPanel: activitiesBox, phoneBar, phoneReactionStrip: stripBox }),
      contentType: "application/json",
    });

    await host.getByTestId("new-poll-btn").click();
    await host.getByPlaceholder("Ask a question").fill("Preferred launch day?");
    await host.getByPlaceholder("Option 1").fill("Tuesday");
    await host.getByPlaceholder("Option 2").fill("Thursday");
    await host.getByLabel("Responses appear without names").check();
    await host.getByRole("button", { name: "Launch poll" }).click();
    await expect(host.getByTestId("poll-card")).toContainText("Preferred launch day?");

    await expect(member.getByTestId("poll-card")).toContainText("Preferred launch day?", { timeout: 6000 });
    await member.getByTestId("poll-card").getByLabel("Thursday").check();
    await member.getByTestId("poll-card").getByRole("button", { name: "Vote" }).click();
    await expect(member.getByTestId("poll-card")).toContainText("Voted");

    await host.getByTestId("poll-card").getByRole("button", { name: "End poll" }).click();
    await expect(host.getByTestId("poll-card")).toContainText("Ended");
    await expect(host.getByTestId("poll-card")).toContainText("1 (100%)");
    await expect(host.getByTestId("poll-card")).not.toContainText("Ada Lovelace");

    // 3. Q&A queue: member asks a question, host upvotes & marks answered!
    await host.getByTestId("tab-qa").click();
    await member.getByTestId("tab-qa").click();
    await member.getByPlaceholder("Ask a question…").fill("Will recordings stay in Drive?");
    await member.getByRole("button", { name: "Post" }).click();
    await expect(host.getByTestId("qa-card")).toContainText("Will recordings stay in Drive?", { timeout: 6000 });
    await host.getByTestId("qa-upvote").first().click();
    await expect(host.getByTestId("qa-upvote").first()).toContainText("1");
    await host.getByRole("button", { name: "Mark answered" }).click();
    await host.getByPlaceholder("Optional answer note").fill("Yes, saved to the organizer's Drive.");
    await host.getByRole("button", { name: "Save" }).click();
    await expect(member.getByTestId("qa-card")).toContainText("Answered", { timeout: 6000 });
    await expect(member.getByTestId("qa-card")).toContainText("Yes, saved to the organizer's Drive.");

    // 4. Breakout rooms: host creates & opens 2 rooms, broadcasts, member asks for help, host closes!
    await host.getByTestId("tab-breakout").click();
    await member.getByTestId("tab-breakout").click();
    await host.getByTestId("breakout-create-btn").click();
    await expect(host.getByTestId("breakout-open-btn")).toBeVisible();
    await host.getByTestId("breakout-open-btn").click();
    await expect(host.getByTestId("breakout-banner")).toBeVisible();
    await expect(member.getByTestId("breakout-help-btn")).toBeVisible({ timeout: 6000 });
    await member.getByTestId("breakout-help-btn").click();
    await expect(host.getByTestId("breakout-help-alert")).toContainText("Ada Lovelace", { timeout: 6000 });
    await host.getByPlaceholder("Broadcast message to all breakout rooms…").fill("1 minute left!");
    await host.getByTestId("breakout-broadcast-btn").click();
    await expect(member.getByTestId("breakout-broadcast-banner")).toContainText("1 minute left!", { timeout: 6000 });
    await host.getByTestId("breakout-close-btn").click();
    await expect(host.getByTestId("breakout-banner")).toHaveCount(0);
    await expect(member.getByTestId("breakout-banner")).toHaveCount(0, { timeout: 6000 });

    // 5. Quick quiz: host launches quiz, member answers, host reveals score summary!
    await host.getByTestId("tab-quizzes").click();
    await member.getByTestId("tab-quizzes").click();
    await host.getByTestId("new-quiz-btn").click();
    await host.getByPlaceholder("Write a quiz question").fill("Max breakout rooms in Meet?");
    await host.getByPlaceholder("Option 1").fill("25");
    await host.getByPlaceholder("Option 2").fill("100");
    await host.getByLabel("Mark option 2 as correct").check();
    await host.getByRole("button", { name: "Launch quiz" }).click();
    await expect(member.getByTestId("quiz-card")).toContainText("Max breakout rooms in Meet?", { timeout: 6000 });
    await member.getByTestId("quiz-card").getByLabel("100").check();
    await member.getByTestId("quiz-card").getByRole("button", { name: "Submit answer" }).click();
    await host.getByTestId("quiz-card").getByRole("button", { name: "Reveal & close quiz" }).click();
    await expect(member.getByTestId("quiz-summary")).toContainText("1 of 1 correct (100%)", { timeout: 6000 });
  } finally {
    await closeAccounts(pages);
  }
});
