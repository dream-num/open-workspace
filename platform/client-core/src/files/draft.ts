import { currentSession, sessionScope } from "../account";
import type { WorkspaceFile } from "../model";

// A copied URL, reload or account switch must never attach a file to someone's draft.
// Keep the selection in this tab only, bound to the exact destination and viewer.
let pending: { scope: string; hash: string; file: WorkspaceFile } | undefined;

function clearSelection() {
  pending = undefined;
  window.removeEventListener("hashchange", checkDestination);
}

function checkDestination() {
  if (pending?.hash !== window.location.hash) clearSelection();
}

export function openFileDraft(path: string, file: WorkspaceFile, scope: string) {
  if (scope !== sessionScope(currentSession())) return;
  const hash = "#" + path + "?fileDraft=" + crypto.randomUUID();
  pending = { scope, hash, file };
  window.addEventListener("hashchange", checkDestination);
  window.location.hash = hash;
}

export function takeFileDraft(path: string) {
  if (!pending || pending.hash !== window.location.hash || pending.hash.split("?")[0] !== "#" + path) return;
  const { file, scope } = pending;
  clearSelection();
  window.history.replaceState(window.history.state, "", "#" + path);
  if (scope === sessionScope(currentSession())) return file;
}
