import { expect, test } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

/*
 * Presenting a workspace file in a call and following via Univer operations (MA4; AGH-130 to AGH-135; HAT-38, HAT-40,
 * HAT-41; issue #1017): two-context presenter + follower sync, presenter-only deck controls & speaker notes, follower
 * detach + "Follow the presenter" re-sync, late joiner landing on the current slide, and immediate AGH-131 revocation.
 */

test("presenting a slide deck in a call syncs followers via Univer operations, detaches on manual navigation, syncs late joiners, and revokes temporary access on stop", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [hedy, ada, grace] = pages;
  try {
    // Hedy creates a private 3-slide deck with presenter speaker notes (not shared with Ada or Grace).
    const created = await hedy.request.post(api("files"), {
      data: { kind: "slide", name: "Q3 Roadmap", parentId: null },
    });
    expect(created.ok(), await created.text()).toBe(true);
    const { id: deckId } = (await created.json()) as { id: string };

    await call(hedy, "office.slide.add", {
      id: deckId,
      slides: [
        { title: "Welcome to Q3", body: "Overview\nMilestones", notes: "Intro notes only Hedy sees" },
        { title: "Budget Breakdown", body: "Engineering\nDesign", notes: "Budget notes only Hedy sees" },
        { title: "Next Quarter", body: "Launch dates\nOwners", notes: "Closing notes only Hedy sees" },
      ],
    });

    // Confirm Ada and Grace have no Drive access to Hedy's deck before the call.
    expect((await ada.request.get(api(`files/${deckId}`))).status()).toBe(404);
    expect((await grace.request.get(api(`files/${deckId}`))).status()).toBe(404);

    // Hedy creates a trusted meeting; Hedy and Ada join in separate browser contexts.
    const { meeting } = await call<{ meeting: { code: string } }>(hedy, "meet.meeting.create", { access: "trusted" });
    await visit(hedy, `#/meet/${meeting.code}`);
    await hedy.getByRole("button", { name: "Join now" }).click();
    await expect(hedy.getByTestId("tile")).toHaveCount(1);

    await visit(ada, `#/meet/${meeting.code}`);
    await ada.getByRole("button", { name: "Join now" }).click();
    await expect(ada.getByTestId("tile")).toHaveCount(2);

    // Hedy opens the workspace file picker and presents "Q3 Roadmap".
    await hedy.getByTestId("present-file-button").click();
    await expect(hedy.getByTestId("present-file-dialog")).toBeVisible();
    await hedy.locator(`[data-file-id="${deckId}"]`).click();

    // Presenter sees the embedded Univer slide editor with in-call controls and private speaker notes (AGH-134).
    const hedyStage = hedy.getByTestId("presentation-stage");
    await expect(hedyStage).toBeVisible({ timeout: 30_000 });
    await expect(hedyStage).toHaveAttribute("data-role", "presenter");
    await expect(hedy.getByTestId("presentation-slide-counter")).toHaveText("1 / 3", { timeout: 30_000 });
    await hedy.getByTestId("presentation-toggle-notes").click();
    await expect(hedy.getByTestId("presentation-notes")).toContainText("Intro notes only Hedy sees");
    await hedy.getByTestId("presentation-toggle-slides").click();
    await expect(hedy.getByTestId("presentation-slide-list")).toBeVisible();

    // Follower automatically opens the presented deck via temporary view access (AGH-131), without presenter notes.
    const adaStage = ada.getByTestId("presentation-stage");
    await expect(adaStage).toBeVisible({ timeout: 30_000 });
    await expect(adaStage).toHaveAttribute("data-role", "follower");
    await expect(adaStage).toHaveAttribute("data-following", "true");
    await expect(ada.getByTestId("presentation-following")).toHaveText("Following presenter");
    await expect(adaStage).toHaveAttribute("data-active-slide-index", "0", { timeout: 30_000 });
    await expect(ada.getByTestId("presentation-deck-controls")).toHaveCount(0);
    await expect(ada.getByTestId("presentation-notes")).toHaveCount(0);
    // AGH-131: Ada STILL has no persistent Drive access to the file.
    expect((await ada.request.get(api(`files/${deckId}`))).status()).toBe(404);

    // Hedy advances to slide 2 -> Ada automatically follows via Univer liveshare.operation!
    await hedy.getByTestId("presentation-next").click();
    await expect(hedy.getByTestId("presentation-slide-counter")).toHaveText("2 / 3");
    await expect(hedy.getByTestId("presentation-notes")).toContainText("Budget notes only Hedy sees");
    await expect(adaStage).toHaveAttribute("data-active-slide-index", "1", { timeout: 15_000 });

    // Ada navigates manually to slide 1 inside her own Univer slide filmstrip -> detaches from following.
    const adaThumbs = ada.locator('[data-testid="presentation-editor"] [data-u-comp="slide-thumbnail-item"]');
    await expect(adaThumbs).toHaveCount(3, { timeout: 15_000 });
    await adaThumbs.first().click();
    await expect(adaStage).toHaveAttribute("data-active-slide-index", "0", { timeout: 10_000 });
    await expect(adaStage).toHaveAttribute("data-following", "false", { timeout: 10_000 });
    await expect(ada.getByTestId("presentation-follow")).toBeVisible();

    // Hedy moves to slide 3; detached Ada stays on her own view until clicking "Follow the presenter".
    await hedy.getByTestId("presentation-next").click();
    await expect(hedy.getByTestId("presentation-slide-counter")).toHaveText("3 / 3");
    await expect(adaStage).toHaveAttribute("data-following", "false");

    await ada.getByTestId("presentation-follow").click();
    await expect(adaStage).toHaveAttribute("data-following", "true", { timeout: 10_000 });
    await expect(adaStage).toHaveAttribute("data-active-slide-index", "2", { timeout: 15_000 });

    // Late joiner (Grace) joins while Hedy is on slide 3 -> lands directly on slide 3!
    await visit(grace, `#/meet/${meeting.code}`);
    await grace.getByRole("button", { name: "Join now" }).click();
    const graceStage = grace.getByTestId("presentation-stage");
    await expect(graceStage).toBeVisible({ timeout: 30_000 });
    await expect(graceStage).toHaveAttribute("data-role", "follower");
    await expect(graceStage).toHaveAttribute("data-active-slide-index", "2", { timeout: 30_000 });
    expect((await grace.request.get(api(`files/${deckId}`))).status()).toBe(404);

    // Hedy stops presenting -> stage closes immediately for everyone and temporary access is revoked (AGH-131).
    await hedy.getByTestId("presentation-stop").click();
    await expect(hedyStage).toHaveCount(0, { timeout: 15_000 });
    await expect(adaStage).toHaveCount(0, { timeout: 15_000 });
    await expect(graceStage).toHaveCount(0, { timeout: 15_000 });

    expect((await ada.request.get(api(`files/${deckId}`))).status()).toBe(404);
    expect((await ada.request.post(api(`files/${deckId}/unit`), { data: {} })).status()).toBe(404);
    expect((await grace.request.post(api(`files/${deckId}/unit`), { data: {} })).status()).toBe(404);
  } finally {
    await closeAccounts(pages);
  }
});
