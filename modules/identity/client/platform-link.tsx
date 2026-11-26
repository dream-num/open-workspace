import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { KeyRound } from "@open-workspace/client-core/ui/icons";

// The shell uses the route in sign-in redirects and assistant context. Only a tab-local reference may reach either.
function keepAddressInTab() {
  const match = /^#\/platform-link\/([\w-]{43})$/.exec(window.location.hash);
  if (!match) return;
  const route = "/platform-link/review/" + crypto.randomUUID();
  window.history.replaceState(window.history.state, "", "#" + route);
  sessionStorage.setItem(route, match[1]);
}
if (typeof window !== "undefined") {
  keepAddressInTab();
  window.addEventListener("hashchange", keepAddressInTab);
}

export const platformLink: AppManifest = {
  id: "platform-link", name: "Link your chat account", service: "identity", messages: "identity",
  color: "#1a73e8", icon: KeyRound, account: () => false, Page: lazy(() => import("./PlatformLinkPage")),
};
