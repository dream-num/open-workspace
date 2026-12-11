import { useState } from "react";
import type { PartsRefusal } from "@open-workspace/core/parts";
import type { WorkspaceRequest } from "@open-workspace/core/request";
import { callCapability, CapabilityRefusal } from "./capabilities";
import { Dialog } from "./home/dialogs";
import { useT } from "./i18n";
import "./parts.css";

/*
 * Protected parts of a resource (decision 0095), where a person meets one they do not pass: a copy that would take them
 * out of their protection, or a change of one. The page says which part it is and offers to ask for access to it; the
 * one who protected the part and the file's owner get the request. What a part is called and which capability asks for
 * it come from the server's refusal, so nothing here knows a document.
 */

/** "Ask for access" to one part, and what became of it. */
export function AskForPart({ file, part, ask }: { file: string; part: { id: string }; ask: (input: { file: string; part: string }) => Promise<{ request?: WorkspaceRequest | null }> }) {
  const t = useT();
  const [state, setState] = useState<"idle" | "busy" | "asked" | "passes">("idle");
  const [request, setRequest] = useState<WorkspaceRequest>();
  const [error, setError] = useState("");
  async function send() {
    if (state !== "idle") return;
    setState("busy");
    setError("");
    try {
      const { request: made } = await ask({ file, part: part.id });
      setRequest(made ?? undefined);
      setState(made ? "asked" : "passes");
    } catch (cause) {
      setState("idle");
      setError(cause instanceof CapabilityRefusal && cause.code === "conflict" ? t("workspace.parts.askedAlready") : cause instanceof Error ? cause.message : String(cause));
    }
  }
  return <span className="parts-ask">
    {state === "asked" && request
      ? <span role="status">{t("workspace.parts.asked")} <a href={`#/requests/${encodeURIComponent(request.id)}`}>{t("workspace.parts.follow")}</a></span>
      : state === "passes" ? <span role="status">{t("workspace.parts.passes")}</span>
      : <button type="button" className="text-button" disabled={state === "busy"} onClick={() => void send()}>{t("workspace.parts.ask")}</button>}
    {error && <span role="alert">{error}</span>}
  </span>;
}

/** Says that something was refused because of protected parts, names them, and offers to ask for access to each. */
export default function PartsRefused({ refusal, onClose }: { refusal: PartsRefusal & { ask: string }; onClose: () => void }) {
  const t = useT();
  return <Dialog title={t("workspace.parts.refusedTitle")} className="parts-refused" onClose={onClose}>
    <p>{t("workspace.parts.refused")}</p>
    <ul className="parts-list" aria-label={t("workspace.parts.list")}>
      {refusal.parts.map((part) => <li key={part.id}><span className="parts-name">{part.name || t("workspace.parts.unnamed")}</span><AskForPart file={part.parent} part={part} ask={(input) => callCapability(refusal.ask, input)}/></li>)}
    </ul>
    <div className="dialog-actions"><button type="button" onClick={onClose}>{t("workspace.close")}</button></div>
  </Dialog>;
}
