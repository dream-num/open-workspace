import { routes, type ServerStatus } from "@open-workspace/core/api";

/*
 * The browser's view of the workspace server (apps/api/src/server.ts). The server is put together from modules:
 * converting Office and PDF files is one, drawing file covers another. Every app works without the server and
 * offers what a module provides once the server reports that module. What the two sides say to each other is
 * written once, in platform/core/src/api.ts.
 */
export { CONTENT_KIND, CONTENT_REVISION, COVER_CROP, COVER_REVISION, coverTargetFor, routes, type ServerStatus } from "@open-workspace/core/api";

/** The routes the Univer exchange clients call, as the Server SDK's File and Exchange Endpoints serve them. */
export function exchangeEndpoints(origin = window.location.origin) {
  return {
    uploadFileServerUrl: `${origin}/universer-api/stream/file/upload`,
    importServerUrl: `${origin}/universer-api/exchange/{type}/import`,
    exportServerUrl: `${origin}/universer-api/exchange/{type}/export`,
    getTaskServerUrl: `${origin}/universer-api/exchange/task/{taskID}`,
    signUrlServerUrl: `${origin}/universer-api/file/{fileID}/sign-url`,
    downloadEndpointUrl: `${origin}/`,
  };
}

/**
 * A server started from an older build answers in another shape, and keeps doing so until it is restarted.
 * Such an answer counts as no server, so the page neither trusts it nor trips over it.
 */
const understood = (answer: unknown) =>
  typeof (answer as ServerStatus | null)?.modules === "object" ? answer as ServerStatus : undefined;

let pending: Promise<ServerStatus | undefined> | undefined;

/** Asks once whether the server is running; `refresh` asks again, for example after an export used quota. */
export function serverStatus(refresh = false) {
  if (!pending || refresh) {
    pending = fetch(window.location.origin + routes.status, { cache: "no-store" })
      .then(async (response) => response.ok ? understood(await response.json()) : undefined)
      // No server, or a static host that answers every path with the page: both mean "not available".
      .catch(() => undefined);
  }
  return pending;
}
