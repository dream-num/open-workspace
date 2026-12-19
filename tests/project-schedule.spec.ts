import { expect, test } from "@playwright/test";
import { addDays, calendarDays } from "../platform/intl/src/time";
import { SERVER, startEmpty, tool } from "./support/workspace";

test.beforeEach(startEmpty);

test("a busy project keeps the month, Gantt, undated tasks and source actions reachable", async ({ page, request }, info) => {
  test.setTimeout(120_000);
  const today = calendarDays("UTC").today;
  const first = today.slice(0, 8) + "01";
  const titles = ["Confirm release scope", "Review migration plan", "Validate access rules", "Migrate pilot data", "Update migration guide",
    "Run regression tests", "Rehearse rollback", "Collect pilot feedback", "Complete security review", "Validate release build",
    "Publish release notes", "Stage production deployment", "Confirm regional readiness", "Prepare support handover", "Monitor adoption"];
  const bindings = [];
  for (let i = 0; i < 86; i++) {
    const day = i < titles.length ? i + 1 : (i % 2 ? 13 : 15 + i % 10);
    const start = addDays(first, day);
    const end = addDays(start, i % 5 + 2);
    const title = titles[i] ?? "Pilot migration " + i;
    const milestone = i === 12 || i === 18;
    const planned = { start: start + "T09:00", end: end + "T17:00", timeZone: "UTC" };
    const task = await tool(request, "todos_item_create", {
      title, ...(milestone && { due: addDays(first, 24 + Number(i === 18)) }), ...(i < 85 && !milestone && { planned }),
    });
    if (i < 6) await tool(request, "todos_item_complete", { item: task.id });
    bindings.push({ resource: { workspace: "default", type: "todos.item", id: task.id }, bindingRole: "supporting" });
  }
  const result = await request.post(SERVER + "/workspace-api/capabilities/projects.project.create", {
    data: { title: "Enterprise rollout", bindings, deadlineAt: addDays(first, 25) + "T18:00:00.000Z" },
  });
  expect(result.ok()).toBe(true);
  const project = await result.json();
  let requests = 0;
  page.on("request", r => { if (r.url().endsWith("/todos.item.get")) requests++; });
  await page.goto("/#/projects/p/" + project.id + "?section=progress");
  const schedule = page.locator(".pt-schedule");
  await expect(schedule.locator(".pt-entry")).toHaveCount(50, { timeout: 20_000 });
  const idle = schedule.locator(".pt-entry").filter({ hasText: "Pilot migration 85" });
  await idle.getByRole("button", { name: "Unscheduled" }).click();
  await expect(page.locator(".pt-composer form > strong")).toHaveText("Pilot migration 85");
  const tomorrow = addDays(calendarDays("UTC").today, 1);
  await page.getByLabel("Start time").fill(tomorrow + "T09:00");
  await expect(page.getByLabel("End time")).toHaveValue(tomorrow + "T10:00");
  await page.keyboard.press("Escape");
  await schedule.getByRole("button", { name: "Calendar", exact: true }).click();
  await schedule.locator(".cal-view-btn").click();
  await schedule.getByRole("menuitem", { name: /Month/ }).click();
  const month = schedule.locator(".cal-month");
  await expect(month.locator(".cal-task-chip").first()).toBeVisible({ timeout: 20_000 });
  await schedule.evaluate(el => el.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: info.outputPath("calendar.png") });
  await month.locator(".cal-task-chip").first().click();
  await expect(page.locator(".pt-task-name")).toBeVisible();
  await page.keyboard.press("Escape");
  await schedule.getByRole("button", { name: "Gantt", exact: true }).click();
  const view = page.locator(".pt-table");
  await expect(view).toBeInViewport();
  await expect(view.locator(".pt-header .pt-name")).toContainText("85");
  expect(await view.locator(".pt-row").count()).toBeLessThan(32);
  expect(await view.locator(".pt-track b").evaluateAll(days => days.every(day => day.clientHeight === day.clientWidth))).toBe(true);
  await schedule.evaluate(el => el.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: info.outputPath("gantt.png") });
  await view.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await expect(view.locator(".pt-row").last()).toBeInViewport();
  await expect(view.locator(".pt-header")).toBeInViewport();
  await expect(view.locator(".pt-point").first()).toBeVisible();
  await page.screenshot({ path: info.outputPath("gantt-end.png") });
  const scroll = await view.evaluate(node => node.scrollTop);
  const refreshed = page.waitForResponse(response => response.url().endsWith("/projects.project.get"));
  await page.locator(".psect").getByRole("button", { name: "Refresh", exact: true }).first().click();
  await refreshed;
  await expect(view.locator(".pt-header .pt-name")).toContainText("85");
  await expect.poll(() => view.evaluate(node => node.scrollTop)).toBe(scroll);
  await schedule.getByTitle("Widen day columns").click();
  await view.evaluate(node => { node.scrollLeft = node.scrollWidth; });
  await expect(view.locator(".pt-header .pt-name")).toBeInViewport();
  await schedule.getByRole("searchbox").fill("Rehearse rollback");
  await expect(view.locator(".pt-row")).toHaveCount(1);
  await view.locator(".pt-row .pt-name").click();
  await expect(page.locator(".pt-task-actions a")).toHaveAttribute("href", "#/tasks/item/" + bindings[6].resource.id);
  await page.keyboard.press("Escape");
  await schedule.getByRole("searchbox").fill("");
  await schedule.getByRole("button", { name: "Next month" }).click();
  await expect(view).toBeVisible();
  await schedule.getByRole("button", { name: "Today" }).click();
  await expect(view.locator(".pt-header .pt-name")).toContainText("85");
  await page.setViewportSize({ width: 390, height: 844 });
  await schedule.evaluate(el => el.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: info.outputPath("gantt-mobile.png") });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await schedule.getByRole("button", { name: "Calendar", exact: true }).click();
  await schedule.locator(".cal-view-btn").click();
  await schedule.getByRole("menuitem", { name: /Month/ }).click();
  await schedule.locator(".cal-task-chip").first().click();
  await expect(page.locator(".pt-task-name")).toBeVisible();
  await page.keyboard.press("Escape");
  expect(requests).toBe(0);
});
