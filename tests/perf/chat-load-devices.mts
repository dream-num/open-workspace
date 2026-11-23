import assert from "node:assert/strict";
import type { Browser, Page } from "@playwright/test";
import { PAGE, type Headers } from "../../apps/api/src/testing.ts";

type Capability = (headers: Headers, name: string, input: object) => Promise<any>;

async function newDevice(browser: Browser, credentials: Headers, path: string) {
  const context = await browser.newContext();
  await context.addCookies([{ name: "ow_session", value: credentials.cookie.slice("ow_session=".length), url: PAGE }]);
  const page = await context.newPage();
  await page.goto(PAGE + path);
  return page;
}

async function firstVisible(page: Page, selector: string, onVisible: (time: number) => void) {
  await page.exposeFunction("workspaceProbeDisplayed", onVisible);
  await page.evaluate(selector => {
    const observed = new MutationObserver(() => {
      if (!document.querySelector(selector)) return;
      observed.disconnect();
      void (window as unknown as { workspaceProbeDisplayed(time: number): Promise<void> }).workspaceProbeDisplayed(Date.now());
    });
    observed.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  }, selector);
}

// Two open pages observe membership and cross-device read updates while other
// people send. A separate three-member room keeps both full-size rooms intact.
export async function prepareDeviceProbe(
  browser: Browser, cap: Capability, sessions: Headers[], users: string[], otherDeviceSession: Headers,
) {
  const room = await cap(sessions[0], "chat.conversation.create", {
    kind: "space", name: "Device propagation", people: [users[1], users[2]],
  });
  const marker = await cap(sessions[0], "chat.message.send", { conversation: room.id, text: "Device propagation marker" });
  const reader = await newDevice(browser, otherDeviceSession, "/#/chat");
  const link = 'a.ch-nav-item[href="#/chat/c/' + room.id + '"]';
  await reader.locator(link + ".unread").waitFor();
  let readSeen: number | null = null;
  await firstVisible(reader, link + ":not(.unread)", time => { readSeen ??= time; });

  const removed = await newDevice(browser, sessions[2], "/#/chat/c/" + room.id);
  await removed.getByText("Device propagation marker", { exact: true }).waitFor();
  let removedSeen: number | null = null;
  await firstVisible(removed, ".ch-unavailable", time => { removedSeen ??= time; });
  return {
    room: room.id, message: marker.id,
    async result(start: number) {
      const removedState = await cap(sessions[2], "chat.message.locate", { conversation: room.id, message: marker.id });
      const readState = await cap(otherDeviceSession, "chat.conversation.get", { conversation: room.id });
      assert.equal(removedState.conversation, "unavailable");
      assert.ok(readState.readPosition >= marker.position);
      return {
        readPageMs: readSeen === null ? null : readSeen - start,
        removalPageMs: removedSeen === null ? null : removedSeen - start,
      };
    },
  };
}
