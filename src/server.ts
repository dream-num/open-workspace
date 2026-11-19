/**
 * The browser's view of the workspace server (server/main.ts). The server converts Office and PDF files and draws
 * file covers; the editors work without it and offer import and export once it answers.
 */
export interface ServerStatus {
  ok: boolean;
  /** Whether the server has a Univer license pair; without one the SDK allows ten exports a month. */
  licensed: boolean;
  exportQuota: { limit: number | null; remaining: number | null } | null;
  /** Whether the server can draw covers: it needs its render page built (`page`) and a Chromium browser (`browser`). */
  covers?: { ready: boolean; reason?: "page" | "browser" };
}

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

let pending: Promise<ServerStatus | undefined> | undefined;

/** Asks once whether the server is running; `refresh` asks again, for example after an export used quota. */
export function serverStatus(refresh = false) {
  if (!pending || refresh) {
    pending = fetch(`${window.location.origin}/workspace-api/server`, { cache: "no-store" })
      .then(async (response) => response.ok ? await response.json() as ServerStatus : undefined)
      // No server, or a static host that answers every path with the page: both mean "not available".
      .catch(() => undefined);
  }
  return pending;
}
