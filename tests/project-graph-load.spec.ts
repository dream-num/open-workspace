import { expect, test } from "@playwright/test";
import { freshServer } from "./support/first-run";
import { startEmpty, tool } from "./support/workspace";

// The network payload below represents the already-authorized projection. This isolates
// layout, rendering and interaction time from server ACL lookup and index throughput.
test("the project graph scales, filters and keeps a bounded, accessible fallback", async ({ page, request }, info) => {
  test.setTimeout(150_000);
  await startEmpty({ request });
  const project = await tool(request, "projects_project_create", { title: "Enterprise release" });
  let size = 100;
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/capabilities/projects.project.get", async route => {
    const response = await route.fetch();
    const source = await response.json();
    const count = size / 2;
    const people = Array.from({ length: count }, (_, i) => ({
      userId: "p" + i, role: "contributor", name: "Reviewer " + i, addedAt: source.createdAt,
    }));
    const messages = Array.from({ length: count }, (_, i) => {
      const resource = { workspace: project.workspaceId, type: "chat.message", id: "m" + i };
      const title = "Release note " + i;
      return { id: "b" + i, resource, projectId: project.id, bindingRole: "supporting", addedAt: source.createdAt, title,
        communication: { resource, anchor: { kind: "message", conversation: "release", quote: { exact: title } } } };
    });
    await route.fulfill({ response, json: { ...source, participants: people, bindings: messages } });
  });
  await page.goto("/#/projects");
  const webgl = await page.evaluate(() => Boolean(document.createElement("canvas").getContext("webgl2")));
  const timings = [];
  for (size of [100, 1_000, 5_000, 10_000]) {
    const start = Date.now();
    await page.goto("/#/projects/p/" + project.id + "?section=graph");
    const graph = page.locator(".pg");
    await expect(graph.locator(".pg-filters > span")).toContainText(size.toLocaleString("en-US"), { timeout: 25000 });
    const search = graph.locator("input[type=search]");
    const ready = graph.locator(".pg-camera");
    if (webgl) {
      await expect(ready).toBeVisible({ timeout: 20000 });
      await expect(graph.locator("canvas").first()).toBeVisible();
    } else {
      await expect(graph.locator(".pg-list .pg-node")).toHaveCount(40);
    }
    const loadMs = Date.now() - start;
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    await page.screenshot({ path: info.outputPath("graph-" + size + ".png"), animations: "disabled" });
    let frameMs: number[] = [];
    if (webgl) {
      await ready.getByTitle("Zoom in", { exact: true }).click();
      frameMs = await page.evaluate(() => new Promise<number[]>(done => {
        const samples: number[] = [];
        let previous: number | undefined;
        function frame(at: number) {
          if (previous !== undefined) samples.push(at - previous);
          previous = at;
          if (samples.length < 16) requestAnimationFrame(frame);
          else done(samples.sort((a, b) => a - b));
        }
        requestAnimationFrame(frame);
      }));
      await ready.getByTitle("Fit graph").click();
      await graph.getByRole("button", { name: "List", exact: true }).click();
    }
    await expect(graph.locator(".pg-list .pg-node")).toHaveCount(40);
    const match = "Reviewer " + (size / 2 - 1);
    const filterStart = Date.now();
    await search.fill(match);
    await expect(graph.locator(".pg-list .pg-node")).toHaveCount(1);
    await expect(graph.locator(".pg-evidence h3")).toHaveText(match);
    const filterMs = Date.now() - filterStart;
    timings.push({ nodes: size + 1, edges: size, loadMs, filterMs, medianFrameMs: frameMs[8], maxFrameMs: frameMs.at(-1) });
    await page.goto("/#/projects");
    await expect(graph).toHaveCount(0);
  }
  console.log("Graph measurements", JSON.stringify({ webgl, timings, errors }));
  expect(errors).toEqual([]);
  // A worker blocked by policy leaves the list usable even on a WebGL-capable browser.
  await page.route("**/*graph-layout-worker*", route => route.abort());
  await page.goto("/#/projects/p/" + project.id + "?section=graph");
  await expect(page.locator(".pg-list .pg-node")).toHaveCount(40, { timeout: 20000 });
  await page.locator(".pg-pages button").last().click();
  await page.locator(".pg-list .pg-node").first().click();
  await expect(page.locator(".pg-evidence h3")).toHaveText("Release note 40");
});

test("mixed categories unfold by type and the legend isolates a branch", async ({ page, request }, info) => {
  await startEmpty({ request });
  const project = await tool(request, "projects_project_create", { title: "Enterprise rollout" });
  const sample = Array.from({ length: 24 }, (_, i) => i);
  await page.route("**/capabilities/projects.project.get", async route => {
    const response = await route.fetch();
    const source = await response.json();
    const participants = sample.map(i => ({ userId: "p" + i, role: "contributor", name: "Reviewer " + i, addedAt: source.createdAt }));
    const bindings = sample.flatMap(i => ["drive.file", "chat.message", "todos.item", "calendar.event"].map(type => {
      const resource = { workspace: project.workspaceId, type, id: type + i };
      const title = ({ "chat.message": "Release note", "drive.file": "Migration plan", "todos.item": "Checklist", "calendar.event": "Review" })[type] + " " + i;
      return { id: resource.id, resource, projectId: project.id, bindingRole: "supporting", addedAt: source.createdAt, title,
        ...(type === "chat.message" && { communication: { resource, anchor: { kind: "message", conversation: "release", quote: { exact: title } } } }) };
    }));
    await route.fulfill({ response, json: { ...source, participants, bindings } });
  });
  await page.route("**/capabilities/calendar.event.get", route => {
    const id = route.request().postDataJSON().event;
    return route.fulfill({ json: { id, calendar: "launch", title: "Launch review " + id,
      time: { kind: "instant", start: "2026-12-22T09:00:00.000Z", end: "2026-12-22T10:00:00.000Z" },
      resources: [{ id: "r" + id, name: "Room " + id, status: "accepted" }] } });
  });
  await page.goto("/#/projects/p/" + project.id + "?section=graph");
  await expect(page.locator(".pg-filters > span")).toContainText("144");
  if (!await page.evaluate(() => Boolean(document.createElement("canvas").getContext("webgl2")))) {
    await expect(page.locator(".pg-list .pg-node")).toHaveCount(40);
    return;
  }
  await expect(page.locator(".pg-camera")).toBeVisible();
  const legend = page.locator(".pg-legend");
  await expect(legend.locator("button")).toHaveCount(6);
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  await page.screenshot({ path: info.outputPath("categories.png"), animations: "disabled" });
  await legend.getByRole("button", { name: /Task/ }).click();
  await expect(page.locator(".pg-filters > span")).toContainText("24");
  await expect(page.locator(".pg-proof a")).toHaveAttribute("href", /^#\/tasks\/item\//);
  await legend.locator("button").click();
  await expect(page.locator(".pg-filters > span")).toContainText("144");
});

// The shared Drive reset leaves task events and indexing jobs in place.
// Keep the real import and its embedded worker in a disposable workspace.
test.describe("Project graph imports", () => {
  let server: Awaited<ReturnType<typeof freshServer>>;
  test.beforeAll(async () => {
    test.setTimeout(150_000);
    server = await freshServer(process.env.WORKSPACE_MODULES ?? "", "embedded", {
      WORKSPACE_AUTH: "local", WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "200",
    });
  });
  test.afterAll(async () => { await server?.stop(); });

  for (const count of [100, 1_000]) test(`${count} real linked tasks reuse authorized titles without a per-node browser request`, async ({ page, request }, info) => {
    test.setTimeout(150_000);
    const bindings = [];
    for (let i = 0; i < count; i++) {
      const task = await tool(request, "todos_item_create", { title: "Migration check " + i }, server.origin);
      bindings.push({ resource: { workspace: "default", type: "todos.item", id: task.id }, bindingRole: "supporting" });
    }
    // Use HTTP for the bulk command since MCP limits the size of retained command results.
    const dependencies = bindings.slice(1).map(({ resource }, i) => ({ before: bindings[i].resource.id, after: resource.id }));
    const response = await request.post(server.origin + "/workspace-api/capabilities/projects.project.create", {
      data: { title: "Migration review", bindings, plan: { dependencies, milestones: [] } },
    });
    expect(response.ok()).toBe(true);
    const project = await response.json();
    expect(project.bindings).toHaveLength(count);
    await page.goto(server.origin + "/#/projects");
    await expect(page.getByRole("heading", { name: "My projects", exact: true })).toBeVisible();
    let taskRequests = 0;
    page.on("request", req => { if (req.url().endsWith("/todos.item.get")) taskRequests++; });
    const start = Date.now();
    await page.goto(server.origin + "/#/projects/p/" + project.id + "?section=graph");
    const graph = page.locator(".pg");
    await expect(graph.locator(".pg-filters > span")).toContainText((count + 1).toLocaleString("en-US"), { timeout: 30000 });
    await expect(graph.locator(".pg-camera, .pg-list").first()).toBeVisible({ timeout: 15000 });
    const loadMs = Date.now() - start;
    const webgl = await graph.locator(".pg-camera").isVisible();
    if (webgl) {
      await expect(graph.locator(".pg-large")).toHaveAttribute("data-connections", String(2 * count - 1));
      const totals = graph.locator(".pg-bundles button");
      await expect(totals).toHaveCount(2);
      await expect(totals.first()).toContainText(count.toLocaleString("en-US"));
      await expect(totals.last()).toContainText((count - 1).toLocaleString("en-US"));
      await page.screenshot({ path: info.outputPath("overview-" + count + ".png"), animations: "disabled" });
      await graph.getByRole("button", { name: "Focus", exact: true }).click();
      // Bulk bindings may have identical timestamps and arrive in any order.
      const selected = await graph.locator(".pg-evidence h3").innerText();
      const index = Number(selected.slice("Migration check ".length));
      const neighbor = index === count - 1 ? index - 1 : index + 1;
      await expect(graph.locator(".pg-connections [data-kind=precedes]")
        .getByText("Migration check " + neighbor, { exact: true })).toBeVisible();
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      await page.screenshot({ path: info.outputPath("focus-" + count + ".png"), animations: "disabled" });
      await graph.getByRole("button", { name: "All connections" }).click();
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    }
    await page.screenshot({ path: info.outputPath("real-" + count + ".png"), animations: "disabled" });
    const match = "Migration check " + (count - 1);
    await graph.locator("input[type=search]").fill(match);
    await expect(graph.locator(".pg-evidence h3")).toHaveText(match);
    await expect(graph.locator(".pg-proof a")).toHaveAttribute("href", "#/tasks/item/" + bindings[count - 1].resource.id);
    console.log("Live project measurements", JSON.stringify({ count, loadMs, taskRequests, webgl, dependencies: dependencies.length }));
    expect(taskRequests).toBe(0);
  });
});
