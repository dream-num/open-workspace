import { chatRoute, type ChatLink } from "@open-workspace/chat-contracts";
import { createContext, useContext } from "react";

// Only descendants of the reading pane inherit its navigation. A pop-up can be open alongside it.
export const HomePane = createContext(false);
export const useHomePane = () => useContext(HomePane);

// Keep Home in browser history when navigating within its conversation. Shared links use chatRoute alone.
export function paneRoute(route: string, inHome: boolean) {
  if (!inHome) return route;
  return route + (route.includes("?") ? "&" : "?") + "pane=home";
}

export function conversationHref(link: ChatLink, inHome = false) {
  return "#" + paneRoute(chatRoute(link), inHome);
}

export function searchHref(params: URLSearchParams, inHome: boolean) {
  return "#" + paneRoute(params.size ? `/chat/search?${params}` : "/chat/search", inHome);
}

export function inHomePane(route: string) {
  return new URLSearchParams(route.split("?")[1]).get("pane") === "home";
}
