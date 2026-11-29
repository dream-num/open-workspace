import { expect, test } from "@playwright/test";
import { call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

test("people see the raised-hand queue and the host lowers one hand or the observed queue", async ({ browser }, info) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [host, member] = pages;
  try {
    const { meeting } = await call<{ meeting: { link: string } }>(host, "meet.meeting.create", {});
    for (const page of pages) {
      await visit(page, meeting.link);
      await page.getByRole("button", { name: "Join now" }).click();
      await page.getByRole("button", { name: "People", exact: true }).click();
    }
    const queues = pages.map(page => page.getByRole("region", { name: "Raised hands" }));
    await member.getByRole("button", { name: "Raise hand" }).click();
    await expect(queues[0].getByRole("listitem")).toHaveText(["Ada Lovelace"]);
    await host.getByRole("button", { name: "Raise hand" }).click();
    for (const queue of queues) await expect(queue.getByRole("listitem")).toHaveText(["Ada Lovelace", "Hedy Lamarr"]);
    await expect(queues[1].getByRole("button")).toHaveCount(0);
    const panel = await host.getByRole("complementary", { name: "People" }).boundingBox();
    const row = await queues[0].getByRole("listitem").first().boundingBox();
    const control = await queues[0].getByRole("button", { name: "Lower Ada Lovelace’s hand" }).boundingBox();
    expect(panel && row && control).toBeTruthy();
    await info.attach("meet-raised-hand-measures", { body: JSON.stringify({ panel, row, control }), contentType: "application/json" });
    const screenshot = info.outputPath("meet-raised-hand-queue.png");
    await host.screenshot({ path: screenshot });
    await info.attach("meet-raised-hand-queue", { path: screenshot, contentType: "image/png" });
    await queues[0].getByRole("button", { name: "Lower Ada Lovelace’s hand" }).click();
    await expect(member.getByRole("button", { name: "Raise hand" })).toBeVisible();
    await expect(queues[0].getByRole("listitem")).toHaveText(["Hedy Lamarr"]);
    await member.getByRole("button", { name: "Raise hand" }).click();
    await expect(queues[0].getByRole("listitem")).toHaveText(["Hedy Lamarr", "Ada Lovelace"]);
    await queues[0].getByRole("button", { name: "Lower all" }).click();
    for (const [i, page] of pages.entries()) {
      await expect(queues[i]).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Raise hand" })).toHaveAttribute("aria-pressed", "false");
    }
  } finally { await closeAccounts(pages); }
});
