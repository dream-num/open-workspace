import { CONNECTIONS_PAGE } from "@open-workspace/automation-contracts/connectors";

/** Only application-relative addresses can survive the browser's URL normalization and remain in this workspace. */
export function workspaceReturn(value: string | undefined) {
  if (!value || !value.startsWith("/") || value.startsWith("//") || /[\\\u0000-\u001f\u007f]/.test(value)) return;
  const base = "https://workspace.invalid";
  const url = new URL(value, base);
  if (url.origin === base && !url.pathname.startsWith("//")) return value;
}

export function connectorLanding(value: string | undefined, outcome: string) {
  const path = workspaceReturn(value) ?? "/";
  const hash = path.indexOf("#");
  if (hash < 0 && path !== "/") return path;
  const destination = hash < 0 ? CONNECTIONS_PAGE : path.slice(hash + 1).split("?")[0];
  const studio = /^\/flows\/connections(?:\/(?:mine|shared|catalog|nodes))?$/.test(destination);
  if (destination !== CONNECTIONS_PAGE && !studio) return path;
  const page = hash < 0 ? path : path.slice(0, hash);
  const params = new URLSearchParams(hash < 0 ? "" : path.slice(hash + 1 + destination.length));
  params.set("signIn", outcome);
  return `${page}#${destination}?${params}`;
}
