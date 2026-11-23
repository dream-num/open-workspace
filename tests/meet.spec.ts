import { expect, test } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, visit, workIn } from "./support/accounts";

test("a meeting link opens a device-free lobby on a phone and the host can leave the call", async ({ browser }) => {
  const pages = await prepareAccounts(browser);
  const host = pages[0];
  try {
    await host.setViewportSize({ width: 390, height: 844 });
    await visit(host, "#/meet");
    await expect(host.locator(".meet-phone")).toBeVisible();
    const create = host.getByRole("button", { name: "New meeting", exact: true });
    await create.click();
    await host.keyboard.press("Escape");
    await expect(create).toBeFocused();
    await create.click();
    await host.getByRole("menuitem", { name: "Create a meeting for later" }).click();
    const link = host.getByRole("dialog");
    await expect(link.getByTestId("meeting-link")).toContainText(/#\/meet\/[a-z]{3}-[a-z]{4}-[a-z]{3}/);
    await link.getByRole("button", { name: "Join now" }).click();
    await expect(host.getByRole("heading", { name: "Ready to join?" })).toBeVisible();
    await host.getByRole("button", { name: "Join now" }).click();
    await expect(host.getByTestId("tile")).toBeVisible();
    await host.getByRole("button", { name: "Leave call" }).click();
    await expect(host.getByRole("heading", { name: "You left the meeting" })).toBeVisible();
    expect(await host.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  } finally { await closeAccounts(pages); }
});

test("a removed member loses the roster and the same meeting code opens a fresh session", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [host, member] = pages;
  try {
    const { meeting } = await call<{ meeting: { code: string } }>(host, "meet.meeting.create", {});
    await visit(host, `#/meet/${meeting.code}`);
    await host.getByRole("button", { name: "Join now" }).click();
    await expect(host.getByTestId("tile")).toHaveCount(1);
    const { meeting: { call: first } } = await call<{ meeting: { call: { id: string } } }>(host, "meet.meeting.get", { code: meeting.code });
    await visit(member, `#/meet/${meeting.code}`);
    await member.getByRole("button", { name: "Join now" }).click();
    await expect(member.getByTestId("tile")).toHaveCount(2);
    await call(host, "meet.message.post", { call: first.id, text: "First in-call message" });
    await member.getByRole("button", { name: "In-call messages" }).click();
    await expect(member.getByText("First in-call message", { exact: true })).toBeVisible();
    await member.getByRole("textbox", { name: "Send a message" }).fill("Second in-call message");
    await member.getByRole("button", { name: "Send", exact: true }).click();
    await expect(member.getByText("Second in-call message", { exact: true })).toBeVisible();
    await member.getByRole("button", { name: "Close", exact: true }).click();
    await member.getByRole("button", { name: "Raise hand" }).click();
    await expect(member.getByRole("button", { name: "Lower hand" })).toBeVisible();

    const storage = await member.evaluate(() => Object.entries(sessionStorage).find(([key]) => key.startsWith("meet.endpoint.")));
    expect(storage).toBeDefined();
    await Promise.all([host, member].map(page => page.getByRole("button", { name: "People", exact: true }).click()));
    await expect(member.getByRole("button", { name: "Host controls" })).toHaveCount(0);
    await expect(member.getByRole("button", { name: "End the call for everyone" })).toHaveCount(0);
    await expect(member.getByRole("button", { name: /Turn off .* microphone|Remove .* from the call/ })).toHaveCount(0);
    const mute = host.getByRole("button", { name: "Turn off Ada Lovelace's microphone" });
    await mute.click();
    for (const page of [host, member]) {
      await expect(page.getByRole("listitem").filter({ hasText: "Ada Lovelace" })).toContainText("Microphone turned off by a host");
    }
    await expect(mute).toHaveCount(0);
    await host.getByRole("button", { name: "Remove Ada Lovelace from the call" }).click();
    await expect(member.getByRole("heading", { name: "You no longer have access to this call" })).toBeVisible();
    await expect(member.getByTestId("tile")).toHaveCount(0);
    await expect(member.getByRole("button", { name: "Raise hand" })).toHaveCount(0);

    await expect(host.getByTestId("tile")).toHaveCount(1);
    await host.getByRole("button", { name: "End the call for everyone" }).click();
    await expect(host.getByRole("heading", { name: "The call has ended" })).toBeVisible();
    const next = await call<{ join: { call: { id: string } } }>(host, "meet.session.join", { code: meeting.code });
    expect(next.join.call.id).not.toBe(first.id);
    await member.evaluate(([key, value]) => sessionStorage.setItem(key, value), storage!);
    await visit(member, `#/meet/${meeting.code}`);
    await member.getByRole("button", { name: "Join now" }).click();
    await expect(member.getByTestId("tile")).toHaveCount(2);
    expect(await member.evaluate(key => JSON.parse(sessionStorage.getItem(key)!).call, storage![0])).toBe(next.join.call.id);
  } finally { await closeAccounts(pages); }
});

test("a member leaves a meeting for themselves and a co-host can end it for everyone", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [host, member] = pages;
  try {
    const memberId: string = (await (await member.request.get(api("session"))).json()).principal.user.id;
    const { meeting } = await call<{ meeting: { id: string; link: string } }>(host, "meet.meeting.create", {});
    await visit(host, meeting.link);
    await host.getByRole("button", { name: "Join now" }).click();
    await expect(host.getByTestId("tile")).toHaveCount(1);
    await visit(member, meeting.link);
    await member.getByRole("button", { name: "Join now" }).click();
    await expect(host.getByTestId("tile")).toHaveCount(2);

    await member.getByRole("button", { name: "Leave call" }).click();
    await expect(member.getByRole("heading", { name: "You left the meeting" })).toBeVisible();
    await expect(host.getByTestId("tile")).toHaveCount(1);
    await host.getByRole("button", { name: "Raise hand" }).click();
    await expect(host.getByRole("button", { name: "Lower hand" })).toBeVisible();

    await call(host, "meet.meeting.update", { meeting: meeting.id, cohosts: [memberId] });
    await visit(member, meeting.link);
    await member.getByRole("button", { name: "Join now" }).click();
    await expect(host.getByTestId("tile")).toHaveCount(2);
    for (const page of [host, member]) {
      await page.getByRole("button", { name: "People", exact: true }).click();
      await expect(page.getByText("Co-host", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: /Turn off .* microphone|Remove .* from the call/ })).toHaveCount(0);
    }
    await member.getByRole("button", { name: "End the call for everyone" }).click();
    for (const page of [host, member]) {
      await expect(page.getByRole("heading", { name: "The call has ended" })).toBeVisible();
      await expect(page.getByTestId("tile")).toHaveCount(0);
    }
  } finally { await closeAccounts(pages); }
});

test("the caller and the invited person enter a direct call and another member sees the refusal", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [caller, invitee, other] = pages;
  try {
    await visit(caller, "#/meet/calls");
    await caller.getByRole("checkbox", { name: "Choose Ada Lovelace" }).check();
    await caller.getByRole("button", { name: "Call", exact: true }).click();
    await expect(caller.getByRole("button", { name: "Leave call" })).toBeVisible();
    await visit(invitee, "#/meet");
    await invitee.getByRole("alertdialog").getByRole("button", { name: "Accept" }).click();
    await expect(invitee.getByTestId("tile")).toHaveCount(2);
    await visit(other, new URL(caller.url()).hash);
    await expect(other.getByRole("heading", { name: "You can't join this call" })).toBeVisible();
    await expect(other.getByTestId("tile")).toHaveCount(0);
    await invitee.getByRole("button", { name: "Leave call" }).click();
    await expect(caller.getByTestId("tile")).toHaveCount(0);
  } finally { await closeAccounts(pages); }
});

test("a guest asks to enter a later occurrence and sees only that call's messages", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [host, guest] = pages;
  try {
    const org = await call<{ id: string }>(host, "organization.organization.create", { name: "Recurring meeting test" });
    await workIn(host, org.id);
    const invitation = await call<{ id: string }>(host, "organization.invitation.create", { email: "grace@example.com", role: "guest" });
    expect((await guest.request.post(api("invitations/" + invitation.id))).ok()).toBe(true);
    await workIn(guest, org.id);
    const { meeting } = await call<{ meeting: { id: string; link: string } }>(host, "meet.meeting.create",
      { recurrence: "FREQ=WEEKLY;BYDAY=MO", guests: true, access: "trusted" });
    const session = () => call<{ join: { call: { id: string } } }>(host, "meet.session.join", { meeting: meeting.id });
    const first = (await session()).join.call.id;
    await call(host, "meet.message.post", { call: first, text: "Private first occurrence" });
    await call(host, "rtc.call.end", { call: first });

    const second = (await session()).join.call.id;
    expect(second).not.toBe(first);
    await call(host, "meet.message.post", { call: second, text: "Welcome to this occurrence" });
    await visit(guest, meeting.link);
    await guest.getByRole("button", { name: "Ask to join" }).click();
    await expect(guest.getByRole("heading", { name: "Asking to be let in…" })).toBeVisible();
    await expect(guest.getByTestId("tile")).toHaveCount(0);
    const roster = await call<{ participants: { id: string; admission: string }[] }>(host, "rtc.call.get", { call: second });
    const waiting = roster.participants.find(person => person.admission === "waiting")!;
    await call(host, "rtc.participant.admit", { call: second, participant: waiting.id, admit: true });
    await expect(guest.getByTestId("tile")).toHaveCount(2);
    await guest.getByRole("button", { name: "In-call messages" }).click();
    await expect(guest.getByText("Welcome to this occurrence", { exact: true })).toBeVisible();
    await expect(guest.getByText("Private first occurrence", { exact: true })).toHaveCount(0);
    await call(host, "rtc.call.end", { call: second });
  } finally { await closeAccounts(pages); }
});
