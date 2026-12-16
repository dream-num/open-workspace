import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { ChatMessage, ConversationView } from "../modules/chat/contracts/index.ts";

/*
 * A space's agent as its members see it (CA1; requirements-agent-host, HAT-71 to HAT-74), on a computer and at a
 * phone's width. The server is tests/support/chat-space-agent-server.ts: Chat on the Matrix stand-in, with stand-ins of
 * the keeper of appointments and of the agent's run, whose agent answers a mention in its thread. What a program sees
 * of the same scenarios is apps/api/src/chat-space-agent.test.ts.
 */

let origin: string, directory: string, child: ChildProcess, exited: Promise<unknown>;
let sessions: Record<string, string>;
const api = (name: string) => origin + "/workspace-api/capabilities/" + name;

test.setTimeout(240_000);

test.beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "workspace-space-agent-"));
  child = fork(resolve("tests/support/chat-space-agent-server.ts"), [directory], { execArgv: ["--experimental-strip-types", "--no-warnings"] });
  exited = once(child, "exit");
  const [ready] = await Promise.race([once(child, "message"), exited.then(() => { throw new Error("The space agent's server exited before listening"); })]);
  ({ origin, sessions } = ready as { origin: string; sessions: Record<string, string> });
});
test.afterEach(async () => {
  if (child?.connected) child.send("stop");
  await exited;
  if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function command(input: object) {
  const answer = once(child, "message");
  child.send(input);
  const [body] = await answer as [{ error?: string }];
  expect(body.error).toBeUndefined();
}
async function call<T>(page: Page, name: string, data: object): Promise<T> {
  const response = await page.request.post(api(name), { data, headers: { origin } });
  if (!response.ok()) throw new Error(name + " " + response.status() + " " + (await response.json()).message);
  return response.json();
}
const menu = (page: Page) => page.locator(".ch-conversation-head").getByRole("button", { name: "More options", exact: true });

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`HAT-71 to HAT-74: a space's agent is appointed, shown, answers when mentioned and stops when its appointer leaves at ${viewport.width}x${viewport.height}`, async ({ browser, page }) => {
    const grace = await browser.newPage({ viewport });
    try {
      await page.setViewportSize(viewport);
      for (const [reader, id] of [[page, "ada"], [grace, "grace"]] as const) {
        await reader.context().addCookies([{ name: "ow_session", value: sessions[id], url: origin, httpOnly: true }]);
      }
      const space = await call<ConversationView>(page, "chat.conversation.create", { kind: "space", name: "Sales", people: ["grace", "bob", "gus"], allowsGuests: true });
      const href = origin + "/#/chat/c/" + space.id;

      // CA9. The dedicated identity is available without sharing the manager's personal agent.
      const local = await call<ConversationView>(page, "chat.conversation.create", { kind: "space", name: "Operations", people: ["grace"] });
      await page.goto(origin + "/#/chat/c/" + local.id);
      await expect(page.locator(".ch-conversation-head h1")).toHaveText("Operations");
      await menu(page).click();
      await page.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
      await page.getByRole("button", { name: "Agent for this space" }).click();
      const dialog = page.getByRole("dialog", { name: "Agent for this space" });
      await expect(dialog.getByRole("radio", { name: "Dedicated to this space" })).toBeChecked();
      await info(page, viewport, "dedicated-choice");
      await dialog.getByRole("button", { name: "Appoint" }).click();
      await expect(page.getByRole("button", { name: /^Group Assistant, this space’s agent\. Dedicated to this space\. When mentioned$/ })).toBeVisible();
      await info(page, viewport, "dedicated-header");
      await page.getByRole("button", { name: /^Group Assistant, this space’s agent/ }).click();
      const aboutGuide = page.getByRole("dialog", { name: "About this agent" });
      const profile = aboutGuide.locator(".ch-agent-identity");
      await profile.locator("summary").first().click();
      await expect(profile.getByRole("textbox")).toHaveValue("Group Assistant");
      await profile.getByRole("textbox").fill("Studio Guide");
      await profile.getByRole("radio", { name: "Teal" }).click();
      await profile.locator(".cp-face-more > summary").click();
      await profile.locator("select").selectOption("cat");
      expect(await profile.evaluate(node => node.scrollWidth <= node.clientWidth)).toBeTruthy();
      await aboutGuide.getByRole("button", { name: "Save", exact: true }).click();
      const guide = page.getByRole("button", { name: /^Studio Guide, this space’s agent/ });
      await expect(guide).toBeVisible();
      await page.reload();
      await guide.click();
      await profile.locator("summary").first().click();
      await expect(profile.getByRole("radio", { name: "Teal" })).toHaveAttribute("aria-checked", "true");
      await expect(profile.locator("select")).toHaveValue("cat");
      await page.keyboard.press("Escape");
      await call(page, "chat.agent.stop", { conversation: local.id });

      // HAT-71. Ada, a manager of Sales, appoints her own agent from "Agent for this space".
      await page.goto(href);
      await expect(page.locator(".ch-conversation-head h1")).toHaveText("Sales");
      await menu(page).click();
      await page.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
      await page.getByRole("button", { name: "Agent for this space" }).click();
      const appoint = page.getByRole("dialog", { name: "Agent for this space" });
      await expect(appoint.getByText("The agent starts in mention-only mode.")).toBeVisible();
      await expect(appoint.getByRole("radio", { name: "Dedicated to this space" })).toBeChecked();
      await appoint.getByRole("radio", { name: "Mochi, your agent" }).check();
      await expect(appoint.locator(".ch-agent-identity")).toHaveCount(0);
      // All eight space agent duties are now built and selectable when appointing.
      await expect(appoint.getByRole("checkbox", { name: /Answering questions/ })).toBeEnabled();
      await expect(appoint.getByRole("checkbox", { name: /Polls/ })).toBeEnabled();
      await expect(appoint.getByRole("checkbox", { name: /Stand-ups/ })).toBeEnabled();
      await appoint.getByRole("button", { name: "Appoint" }).click();
      await expect(appoint).toBeHidden();
      // The header shows the agent, the "AI" mark, whose it is and its mode; a notice says who appointed it.
      const entry = page.getByRole("button", { name: /^Mochi, this space’s agent\. Ada Lovelace’s agent\. When mentioned$/ });
      await expect(entry).toBeVisible();
      await expect(entry.locator(".ch-agent-mark")).toHaveText("AI");
      if (viewport.width > 600) await expect(entry.locator(".ch-space-agent-mode")).toHaveText("When mentioned");
      const notices = page.locator('[data-notice="agent"]');
      await expect(notices.last()).toHaveText("Ada Lovelace appointed Mochi · Ada Lovelace’s agent to this space. It acts when a member mentions it.");
      // The member list shows it first, apart from the people.
      await menu(page).click();
      await page.locator(".ch-conversation-menu").getByText("People", { exact: true }).click();
      await page.getByRole("button", { name: "View members" }).click();
      const members = page.getByRole("dialog", { name: /^Members/ });
      const listed = members.getByRole("list", { name: "This space’s agent" });
      await expect(listed).toContainText("Mochi");
      await expect(listed).toContainText("AI");
      await expect(listed).toContainText("Ada Lovelace’s agent · When mentioned");
      await members.getByRole("button", { name: "Done" }).click();
      await info(page, viewport, "header");

      // HAT-73. Grace, a member, sees the agent too and is told why she cannot change it.
      await grace.goto(href);
      const seen = grace.getByRole("button", { name: /^Mochi, this space’s agent/ });
      await expect(seen).toBeVisible();
      await seen.click();
      const about = grace.getByRole("dialog", { name: "About this agent" });
      await expect(about).toContainText("Ada Lovelace’s agent");
      await expect(about).toContainText("When mentioned");
      await expect(about.getByRole("switch", { name: /Managed mode/ })).toHaveCount(0);
      await expect(about).toContainText("Only the space's managers can do this.");
      await about.getByRole("button", { name: "Close" }).click();

      // HAT-72. A question without a mention gets no reply; one that mentions the agent is answered in its thread.
      const plain = await call<ChatMessage>(grace, "chat.message.send", { conversation: space.id, text: "What is the refund window?" });
      const mention = { ref: { kind: "agent", id: "agent-ada", resource: { workspace: "default", type: "chat.conversation", id: space.id } }, start: 0, length: 6 };
      const asked = await call<ChatMessage>(grace, "chat.message.send", { conversation: space.id, text: "@Mochi what is the refund window?", mentions: [mention] });
      await page.goto(`${href}/t/${asked.id}`);
      const thread = page.locator(".ch-thread");
      await expect(thread.getByText("The refund window is 30 days (asked by grace).")).toBeVisible({ timeout: 30_000 });
      const author = thread.locator(".ch-message").filter({ hasText: "The refund window is 30 days" }).locator(".ch-name");
      await expect(author).toContainText("Mochi");
      await expect(author.locator(".ch-agent-mark")).toHaveText("AI");
      await expect(author).toContainText("Ada Lovelace’s agent");
      expect((await call<{ messages: ChatMessage[] }>(page, "chat.message.list", { conversation: space.id, thread: plain.id })).messages).toEqual([]);
      await info(page, viewport, "reply");

      // Ada turns managed mode on: the space is told and the header says so.
      await page.goto(href);
      await page.getByRole("button", { name: /^Mochi, this space’s agent/ }).click();
      const manage = page.getByRole("dialog", { name: "About this agent" });
      await manage.getByRole("switch", { name: /Managed mode/ }).check();
      await expect(manage.getByRole("switch", { name: /Managed mode/ })).toBeChecked();
      await manage.getByRole("button", { name: "Close" }).click();
      await expect(page.getByRole("button", { name: /^Mochi, this space’s agent\. Ada Lovelace’s agent\. Managed mode$/ })).toBeVisible();
      await expect(notices.last()).toHaveText("Ada Lovelace turned managed mode on: Mochi · Ada Lovelace’s agent now also answers and does its duties without being mentioned.");

      // HAT-73. An encrypted space says why it has no agent; a group conversation offers none.
      const secret = await call<ConversationView>(page, "chat.conversation.create", { kind: "space", name: "Secret", people: ["grace"] });
      await command({ encrypt: secret.id });
      await page.goto(origin + "/#/chat/c/" + secret.id);
      await expect(page.locator(".ch-conversation-head h1")).toHaveText("Secret");
      await menu(page).click();
      await page.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
      const sealed = page.getByRole("button", { name: "Agent for this space" });
      await expect(sealed).toBeDisabled();
      await expect(sealed).toHaveAttribute("title", "An encrypted space has no agent: the workspace cannot read what is written here for one.");
      await page.keyboard.press("Escape");
      const group = await call<ConversationView>(page, "chat.conversation.create", { kind: "group", people: ["grace", "bob"] });
      await page.goto(origin + "/#/chat/c/" + group.id);
      await menu(page).click();
      const people = page.locator(".ch-conversation-menu").getByText("People", { exact: true });
      await people.click();
      await expect(page.getByRole("button", { name: "View members" })).toBeVisible();
      await people.click();
      await page.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
      await expect(page.getByRole("button", { name: "Agent for this space" })).toHaveCount(0);
      await page.keyboard.press("Escape");

      // HAT-74. Ada leaves the organization: the agent stops and the space is told; Grace, a manager now, may appoint hers.
      await call(page, "chat.member.update", { conversation: space.id, user: "grace", role: "manager" });
      await command({ leave: "ada" });
      await grace.goto(href);
      await expect(grace.locator('[data-notice="agent"]').last()).toHaveText(/^Mochi.* no longer acts in this space: whoever appointed it left or is no longer a manager\.$/, { timeout: 30_000 });
      await expect(grace.getByRole("button", { name: /^Mochi, this space’s agent/ })).toHaveCount(0);
      await menu(grace).click();
      await grace.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
      await grace.getByRole("button", { name: "Agent for this space" }).click();
      const next = grace.getByRole("dialog", { name: "Agent for this space" });
      await next.getByRole("radio", { name: "Pico, your agent" }).check();
      await next.getByRole("button", { name: "Appoint" }).click();
      await expect(grace.getByRole("button", { name: /^Pico, this space’s agent\. Grace Hopper’s agent\. When mentioned$/ })).toBeVisible();
      await info(grace, viewport, "next");
    } finally {
      await grace.close();
    }
  });
}

test("CA10: space agent settings follow the interface pack and keep the actions in reach", async ({ page }) => {
  await page.context().addCookies([{ name: "ow_session", value: sessions.ada, url: origin, httpOnly: true }]);
  const space = await call<ConversationView>(page, "chat.conversation.create", { kind: "space", name: "Design", people: ["grace"] });
  for (const pack of ["google", "slack"]) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(origin + "/?pack=" + pack + "#/chat/c/" + space.id);
    if (pack === "slack") await expect(page.getByTestId("slack-topbar")).toBeVisible();
    await menu(page).click();
    await page.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
    await page.getByRole("button", { name: "Agent for this space" }).click();
    const dialog = page.getByRole("dialog", { name: "Agent for this space" });
    const submit = dialog.getByRole("button", { name: "Appoint" });
    const local = dialog.getByRole("radio", { name: "Dedicated to this space" });
    await expect(local).toBeChecked();
    await expect(local).toHaveAccessibleDescription(/Uses only shared content/);
    await expect(dialog.getByRole("heading", { name: "Agent for this space" })).toBeInViewport();
    await expect(submit).toBeInViewport({ ratio: 1 });
    await info(page, page.viewportSize()!, pack);
    await page.setViewportSize({ width: 390, height: 844 });
    await info(page, page.viewportSize()!, pack + "-initial");
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await info(page, page.viewportSize()!, pack + "-dark");
    await local.press("ArrowDown");
    await expect(dialog.getByRole("radio", { name: "Mochi, your agent" })).toBeChecked();
    const skills = dialog.locator("summary").filter({ hasText: "Skills & tone" });
    await skills.press("Enter");
    const tone = dialog.getByRole("textbox", { name: "Tone", exact: true });
    await tone.fill("Concise");
    await skills.press("Enter");
    await expect(tone).toBeHidden();
    await skills.press("Enter");
    await expect(tone).toHaveValue("Concise");
    await tone.scrollIntoViewIfNeeded();
    await expect(submit).toBeInViewport({ ratio: 1 });
    const body = dialog.locator(".ch-agent-body");
    expect(await body.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await info(page, page.viewportSize()!, pack);
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
  }
});

test("OD3-AT-02: a space agent's sources are chosen in the workspace's picker: folders too, and a protected file says why it is not", async ({ page }) => {
  await page.context().addCookies([{ name: "ow_session", value: sessions.ada, url: origin, httpOnly: true }]);
  const files = origin + "/workspace-api/files";
  const make = async (kind: string, name: string) => {
    const made = await page.request.post(files, { data: { kind, name, parentId: null }, headers: { origin } });
    expect(made.status(), await made.text()).toBe(201);
    return (await made.json() as { id: string }).id;
  };
  await make("folder", "Policies");
  const guarded = await make("doc", "Guarded plan");
  const space = await call<ConversationView>(page, "chat.conversation.create", { kind: "space", name: "Sales", people: ["grace"] });
  // As Drive lists a file it protects (EN2), which takes a Conditional Access policy to set up.
  await page.route(files, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const answer = await route.fetch();
    await route.fulfill({ response: answer, json: (await answer.json() as { id: string }[]).map((entry) => entry.id === guarded ? { ...entry, protected: true } : entry) });
  });
  await page.goto(origin + "/#/chat/c/" + space.id);
  await menu(page).click();
  await page.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
  await page.getByRole("button", { name: "Agent for this space" }).click();
  const dialog = page.getByRole("dialog", { name: "Agent for this space" });
  await dialog.locator("summary").getByText("Sources", { exact: true }).click();
  await dialog.getByRole("button", { name: "Add from Drive" }).click();
  const picker = page.getByRole("dialog", { name: "Add from Drive" });
  await expect(picker.getByRole("tab", { name: "Recent" })).toBeVisible();
  // Nothing is uploaded for an agent, so there is no Upload.
  await expect(picker.getByRole("tab", { name: "Upload" })).toHaveCount(0);
  await picker.getByRole("tab", { name: "My files" }).click();
  const shielded = picker.getByRole("option", { name: /Guarded plan/ });
  await expect(shielded).toHaveAttribute("aria-disabled", "true");
  await expect(shielded).toContainText("Protected: open it in an approved browser");
  await shielded.focus();
  await page.keyboard.press("Space");
  await expect(shielded).toHaveAttribute("aria-selected", "false");
  const folder = picker.getByRole("option", { name: /Policies/ });
  await folder.click();
  await expect(folder).toHaveAttribute("aria-selected", "true");
  await picker.getByRole("button", { name: "Insert" }).click();
  await expect(picker).toHaveCount(0);
  await expect(dialog).toContainText("Policies");
});

/** A picture of what was checked, kept with the report for the reviewer who compares it with Google Chat. */
async function info(page: Page, viewport: { width: number }, name: string) {
  await test.info().attach(`space-agent-${name}-${viewport.width}`, { body: await page.screenshot(), contentType: "image/png" });
}

test("CA12: a member sees the localized default and then the shared name without manager controls", async ({ page, browser }) => {
  const member = await browser.newPage();
  try {
    for (const [reader, id] of [[page, "ada"], [member, "grace"]] as const) {
      await reader.context().addCookies([{ name: "ow_session", value: sessions[id], url: origin, httpOnly: true }]);
    }
    const { preferences } = await call<{ preferences: { uiLocale: { version: number } } }>(member, "localization.preferences.get", {});
    await call(member, "localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: preferences.uiLocale.version } } });
    const { id: conversation } = await call<ConversationView>(page, "chat.conversation.create", { kind: "space", name: "Studio", people: ["grace"] });
    const { offers } = await call<{ offers: { space: { id: string } } }>(page, "chat.agent.get", { conversation });
    const { agent } = await call<{ agent: { revision: number } }>(page, "chat.agent.appoint", { conversation, agent: offers.space.id });
    await member.goto(origin + "/#/chat/c/" + conversation);
    const header = member.locator(".ch-space-agent-name");
    await expect(header).toHaveText("群助手");
    await header.click();
    await expect(member.locator(".ch-agent-card")).toBeVisible();
    await expect(member.locator(".ch-agent-identity")).toHaveCount(0);
    await call(page, "chat.agent.update", { conversation, revision: agent.revision, displayName: "Studio Guide" });
    await member.reload();
    await expect(header).toHaveText("Studio Guide");
  } finally {
    await member.close();
  }
});

test("CA11: aligned thread previews, combined filters and reply links across interface packs", async ({ browser, page }) => {
  const grace = await browser.newPage();
  try {
    for (const [reader, id] of [[page, "ada"], [grace, "grace"]] as const) {
      await reader.context().addCookies([{ name: "ow_session", value: sessions[id], url: origin, httpOnly: true }]);
    }
    const { id: conversation } = await call<ConversationView>(page, "chat.conversation.create", { kind: "space", name: "Design", people: ["grace"] });
    const empty = await call<ConversationView>(page, "chat.conversation.create", { kind: "space", name: "Studio", people: ["grace"] });
    const group = await call<ConversationView>(page, "chat.conversation.create", { kind: "group", people: ["grace", "bob"] });
    const groupRoot = await call<ChatMessage>(page, "chat.message.send", { conversation: group.id, text: "Notes" });
    await call(grace, "chat.message.send", { conversation: group.id, thread: groupRoot.id, text: "First review" });
    const topics: ChatMessage[] = [];
    for (let index = 0; index < 8; index++) {
      const root = await call<ChatMessage>(grace, "chat.message.send", { conversation, text: "Proposal " + index });
      topics.push(root);
      await call(grace, "chat.message.send", { conversation, thread: root.id, text: index === 0 ? "Cobalt palette" : "Review" });
      if (index === 0 || index === 7) await call(page, "chat.thread.follow", { conversation, thread: root.id, following: true });
    }
    await call(page, "chat.thread.resolve", { conversation, thread: topics[7].id });
    // The matching root is outside the latest page. A jump must leave the live tail reachable.
    for (let i = 0; i < 54; i++) {
      await call(i % 2 ? page : grace, "chat.message.send", { conversation, text: "Later note " + i });
    }
    for (const pack of ["google", "slack"]) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.mouse.move(720, 450);
      await page.goto(origin + "/?pack=" + pack + "#/chat/c/" + empty.id);
      const toggle = page.getByRole("button", { name: "Threads in Design" });
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(page.locator(".ch-thread-toggle")).toHaveCount(2);
      await expect(page.locator(".ch-thread-tree")).toHaveCount(0);
      await test.info().attach(pack + "-collapsed", { body: await page.screenshot(), contentType: "image/png" });
      const sideToggle = page.locator(".ch-conversation-head").getByRole("button", { name: "View all threads", exact: true });
      await sideToggle.click();
      await page.locator(".ch-side").getByRole("button", { name: "Search threads and replies" }).click();
      const emptyDialog = page.getByRole("dialog", { name: "Threads in Studio" });
      await expect(emptyDialog).toBeInViewport({ ratio: 0.99 });
      await page.keyboard.press("Escape");
      await expect(emptyDialog).toHaveCount(0);
      await sideToggle.click();
      await toggle.hover();
      await expect.poll(() => toggle.evaluate(node => {
        const row = node.parentElement!.querySelector(".ch-nav-item")!;
        return row.getBoundingClientRect().left <= node.getBoundingClientRect().left
          && getComputedStyle(row).backgroundColor !== "rgba(0, 0, 0, 0)";
      })).toBeTruthy();
      await toggle.press("Enter");
      const tree = page.locator(".ch-thread-tree");
      const preview = tree.locator("a");
      await expect(preview).toHaveCount(5);
      await expect(preview.first()).toContainText("Proposal 0");
      await expect(preview.first().locator(".ch-thread-star")).toBeVisible();
      await expect(preview.nth(1)).toContainText("Proposal 6");
      await expect(tree).not.toContainText("Proposal 7");
      const avatarLeft = await page.locator('.ch-nav-item[data-kind="space"] > :first-child').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().left));
      expect(avatarLeft).toHaveLength(2);
      expect(avatarLeft[0]).toEqual(avatarLeft[1]);
      expect(await toggle.evaluate(node => node.getBoundingClientRect().right)).toBeLessThanOrEqual(avatarLeft[0]);
      await expect(tree.locator(".ch-badge").first()).toHaveCSS("height", "15px");
      await tree.getByRole("button", { name: "View all threads" }).click();
      const dialog = page.getByRole("dialog", { name: "Threads in Design" });
      await expect(dialog).toBeInViewport({ ratio: 0.99 });
      expect(await dialog.evaluate(node => {
        const box = node.getBoundingClientRect();
        return Math.abs(box.left + box.right - window.innerWidth) < 2;
      })).toBeTruthy();
      const rows = dialog.locator(".ch-thread-results a");
      await expect(rows).toHaveCount(8);
      await test.info().attach(pack + "-all-threads", { body: await page.screenshot(), contentType: "image/png" });
      await dialog.getByRole("button", { name: "Following", exact: true }).click();
      await expect(rows).toHaveCount(2);
      await dialog.getByRole("button", { name: "Resolved", exact: true }).click();
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText("Proposal 7");
      await dialog.getByRole("button", { name: "Unread", exact: true }).click();
      await expect(rows).toHaveCount(1);
      await dialog.getByRole("button", { name: "Unread", exact: true }).click();
      await dialog.getByRole("button", { name: "Unresolved" }).click();
      await expect(rows.first()).toContainText("Proposal 0");
      await dialog.getByRole("searchbox").fill("Cobalt");
      await expect(rows.first()).toContainText("Cobalt palette");
      await rows.first().click();
      await expect(dialog).toHaveCount(0);
      await expect(page.locator(".ch-timeline:not(.thread) .highlighted")).toContainText("Proposal 0");
      await expect(page.locator(".ch-thread .highlighted")).toContainText("Cobalt palette");
      await expect(page.locator(".ch-timeline:not(.thread) .highlighted")).toBeInViewport();
      await expect(page.locator(".ch-timeline:not(.thread)")).toContainText("Later note 53");
      await test.info().attach(pack + "-reply", { body: await page.screenshot(), contentType: "image/png" });
      await preview.nth(1).click();
      await expect(page.locator(".ch-thread .ch-message").first()).toContainText("Proposal 6");
      await expect(page.locator(".ch-timeline:not(.thread) .highlighted")).toContainText("Proposal 6");
      await tree.locator("button").click();
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(dialog).toBeInViewport({ ratio: 0.99 });
      await expect(rows).toHaveCount(8);
      await test.info().attach(pack + "-mobile", { body: await page.screenshot(), contentType: "image/png" });
      expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBeTruthy();
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(toggle).toBeVisible();
      if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
      await preview.first().click();
      await expect(page.locator(".ch-thread .ch-message").first()).toContainText("Proposal 0");
      await page.locator(".ch-thread > header a").click();
      await expect(page.locator(".ch-thread")).toHaveCount(0);
      const timeline = page.locator(".ch-timeline:not(.thread)");
      const inline = timeline.locator(".ch-message").filter({ hasText: "Proposal 6" }).locator(".ch-thread-summary");
      await inline.evaluate(link => link.scrollIntoView({ block: "center" }));
      await expect(inline).toBeInViewport({ ratio: 1 });
      const before = await timeline.evaluate(element => element.scrollTop);
      await inline.click();
      await expect(page.locator(".ch-thread .ch-message").first()).toContainText("Proposal 6");
      await page.locator(".ch-thread > header a").click();
      await expect(page.locator(".ch-thread")).toHaveCount(0);
      expect(Math.abs(await timeline.evaluate(element => element.scrollTop) - before)).toBeLessThan(5);
    }
  } finally {
    await grace.close();
  }
});
