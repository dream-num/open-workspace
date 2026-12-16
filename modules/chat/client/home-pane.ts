import { chatRoute, type ChatLink } from "@open-workspace/chat-contracts";

// Keep Home in browser history when navigating within its conversation. Shared links use chatRoute alone.
function paneHref(route: string, inHome: boolean) {
  if (!inHome) return "#" + route;
  return "#" + route + (route.includes("?") ? "&" : "?") + "pane=home";
}

export function conversationHref(link: ChatLink, inHome = false) {
  return paneHref(chatRoute(link), inHome);
}

export function searchHref(params: URLSearchParams, inHome: boolean) {
  return paneHref(params.size ? `/chat/search?${params}` : "/chat/search", inHome);
}

export function inHomePane(route: string) {
  return new URLSearchParams(route.split("?")[1]).get("pane") === "home";
}
