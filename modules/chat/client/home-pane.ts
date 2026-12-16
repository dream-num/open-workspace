import { chatRoute, type ChatLink } from "@open-workspace/chat-contracts";

// Keep Home in browser history when navigating within its conversation. Shared links use chatRoute alone.
export function conversationHref(link: ChatLink, inHome = false) {
  const route = chatRoute(link);
  if (!inHome) return "#" + route;
  return "#" + route + (route.includes("?") ? "&" : "?") + "pane=home";
}

export function inHomePane(route: string) {
  return new URLSearchParams(route.split("?")[1]).get("pane") === "home";
}
