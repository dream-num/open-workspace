import { ensurePanelOpen } from "@open-workspace/client-core/panels";

// Tool changes can add several history entries. Remember the app only for this visit to Copilot.
let host: string | undefined;

function isCopilot() {
  return /^#\/copilot(?:[/?]|$)/.test(location.hash);
}

function leaveFullPage() {
  if (isCopilot()) return;
  window.removeEventListener("hashchange", leaveFullPage);
  // Browser Back can also take the person straight back to the app that opened the panel.
  if (location.hash === host) ensurePanelOpen("copilot");
  host = undefined;
}

export function openFullPage() {
  if (!isCopilot()) {
    host = location.hash;
    window.addEventListener("hashchange", leaveFullPage);
  }
  location.hash = "#/copilot";
}

export function dockToSide() {
  if (host !== undefined) {
    location.hash = host;
    return;
  }
  // A direct link has no previous app in this tab.
  location.hash = "#/";
  ensurePanelOpen("copilot");
}
