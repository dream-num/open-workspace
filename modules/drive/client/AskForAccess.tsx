import { useState } from "react";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { WorkspaceRequest } from "@open-workspace/core/request";

/*
 * "Ask for access", where a file's address opens nothing for this person (AGP-033, AGP-AT-05). The page cannot tell a
 * file that is gone from one that was not shared, and does not say: it offers to ask, and the server answers whether
 * there was something to ask for. The request goes to whoever may share the file, and the person follows it on the
 * requests page.
 */
const roles = ["viewer", "commenter", "editor"] as const;

export default function AskForAccess({ id }: { id: string }) {
  const t = useT();
  const [role, setRole] = useState<(typeof roles)[number]>("viewer");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [asked, setAsked] = useState<WorkspaceRequest>();
  const [error, setError] = useState<string>();

  async function ask() {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      setAsked(await callCapability<WorkspaceRequest>("drive.access.request", { id, role, ...(message.trim() ? { message: message.trim() } : {}) }));
    } catch (cause) {
      const code = cause instanceof CapabilityRefusal ? cause.code : "";
      setError(code === "not_found" ? "drive.askAccess.nothing" : code === "conflict" ? "drive.askAccess.already" : "drive.askAccess.failed");
    } finally { setBusy(false); }
  }

  if (asked) {
    const required = asked.requiredApprovals ?? 1;
    const votes = asked.approvals ?? [];
    return <section aria-label={t("drive.askAccess.title")}>
      <p role="status">{t("drive.askAccess.asked")}</p>
      {required > 1 && <div className="dr-ask-quorum">
        <p>{t("drive.askAccess.quorumProgress", { approved: votes.length, required })}</p>
        {votes.length > 0 && <ul className="dr-ask-voters" aria-label={t("drive.askAccess.approvedBy")}>
          {votes.map((vote) => (
            <li key={vote.id}><PersonChip id={vote.id} name={vote.name} size={20}/></li>
          ))}
        </ul>}
      </div>}
      <p><a href={`#/requests/${encodeURIComponent(asked.id)}`}>{t("drive.askAccess.follow")}</a></p>
    </section>;
  }
  return <section aria-label={t("drive.askAccess.title")}>
    <p>{t("drive.askAccess.hint")}</p>
    <form onSubmit={(event) => { event.preventDefault(); void ask(); }}>
      <p><label>{t("drive.askAccess.role")}{" "}
        <SelectControl value={role} disabled={busy} onChange={(event) => setRole(event.target.value as (typeof roles)[number])}>
          {roles.map((value) => <option key={value} value={value}>{t(`drive.askAccess.role.${value}`)}</option>)}
        </SelectControl></label></p>
      <p><label>{t("drive.askAccess.message")}{" "}
        <input value={message} disabled={busy} maxLength={500} autoComplete="off" onChange={(event) => setMessage(event.target.value)}/></label></p>
      <p><button type="submit" className="primary" disabled={busy}>{t("drive.askAccess.ask")}</button></p>
    </form>
    {error && <p role="alert">{t(error)}</p>}
  </section>;
}
