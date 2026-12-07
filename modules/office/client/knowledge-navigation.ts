import { knowledgeCapabilities, type KnowledgePassage } from "@open-workspace/core/knowledge";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import { documentRoute } from "@open-workspace/core/navigation";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { translate, type Locale } from "@open-workspace/client-core/i18n";
import type { EditorSession } from "./session";

/** Keep the link opaque. Positions and texts come from a fresh, authorized, revision-checked source read. */
export function watchPassage(container: HTMLElement, session: EditorSession, file: string, kind: string, locale: Locale) {
  let ticket = 0;
  let status: HTMLElement | undefined;
  async function follow() {
    const request = ++ticket;
    status?.remove();
    const [path, query = ""] = location.hash.slice(1).split("?", 2);
    const search = new URLSearchParams(query);
    if (path !== documentRoute(file)) return;
    const selectionAnchor = search.get("anchor");
    if (selectionAnchor && session.focusSelectionAnchor) {
      await Promise.resolve(session.focusSelectionAnchor(selectionAnchor)).catch(() => false);
      return;
    }
    const id = search.get("passage"), revision = search.get("revision");
    if (!id || !revision) return;
    try {
      const passage = await callCapability<KnowledgePassage>(knowledgeCapabilities.get.id, { id });
      if (request !== ticket) return;
      if (passage.id === id && passage.revision === revision && passage.resource.type === FILE_RESOURCE_TYPE && passage.resource.id === file) {
        const { anchor } = passage;
        const opened = anchor.kind === "comment"
          ? await session.commands.openComment?.(kind, file, anchor.subUnitId, anchor.threadId) : await session.focusPassage?.(passage);
        if (opened || anchor.kind === "file") return;
      }
    } catch { /* The source may have changed, been removed, or become unreadable. */ }
    if (request !== ticket) return;
    status = document.createElement("div");
    status.className = "editor-toast";
    status.setAttribute("role", "status");
    status.textContent = translate("office.sourceLocationUnavailable", locale);
    container.insertAdjacentElement("afterend", status);
  }
  const change = () => { void follow(); };
  window.addEventListener("hashchange", change);
  change();
  return () => { ticket++; window.removeEventListener("hashchange", change); status?.remove(); };
}
