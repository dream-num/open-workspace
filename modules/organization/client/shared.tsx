import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { CapabilityRefusal, callCapability as capability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { administers, type WorkspaceRole } from "@open-workspace/core/organization";
import "./organization.css";

export { capability };

/** What a refusal says to the reader: the server's reason, or, for a refusal of who is asking, the page's own words. */
export function useRefusal() {
  const t = useT();
  return (error: unknown) => error instanceof CapabilityRefusal && (error.code === "forbidden" || error.code === "unauthenticated")
    ? (error.message && error.message !== "Forbidden" ? error.message : t("organization.notAllowed"))
    : errorText(error);
}

/** A capability's answer, read when the page opens and again on `reload`. Without an id nothing is asked. */
export function useAnswer<T>(id: string | undefined, input: object = {}) {
  const refusal = useRefusal();
  const [answer, setAnswer] = useState<T>();
  const [failure, setFailure] = useState("");
  const key = JSON.stringify(input);
  const pass = useRef(0);
  const reload = useCallback(() => {
    const version = ++pass.current;
    if (!id) return;
    capability<T>(id, JSON.parse(key) as object)
      .then((value) => { if (pass.current === version) { setAnswer(value); setFailure(""); } })
      .catch((error: unknown) => { if (pass.current === version) setFailure(refusal(error)); });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, key]);
  useEffect(reload, [reload]);
  return { answer, failure, reload };
}

/** Who is reading: their id, their role in the organization, and whether they administer the deployment. */
export function useReader() {
  const who = useSession();
  const principal = who?.principal;
  const role: WorkspaceRole | undefined = principal?.workspace?.role;
  const deployment = Boolean(principal?.scopes.includes("admin"));
  return {
    id: principal?.user.id, role, deployment, administers: deployment || administers(role), owner: deployment || role === "owner",
    /** The groups they administer (W16), whose pages and settings are theirs to see. */
    groups: principal?.workspace?.administers ?? [],
  };
}

export function useDate() {
  const locale = useLocale();
  return (time: number | undefined) => time ? new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(time) : "—";
}

/** The page's heading, its lead and the buttons that act on the whole page. */
export function Heading({ title, lead, children }: { title: string; lead?: string; children?: ReactNode }) {
  return <div className="og-heading">
    <div><h1>{title}</h1>{lead && <p className="ad-lead">{lead}</p>}</div>
    {children && <div className="og-heading-actions">{children}</div>}
  </div>;
}

/** A line saying what went wrong, beside the part it went wrong in. */
export function Failure({ text }: { text: string }) {
  return text ? <p className="ad-error" role="alert">{text}</p> : null;
}

/**
 * A dialog with a form, as Google's console asks for an address or a name: a title, the fields, and Cancel beside
 * the button that does it. It stays open with the reason when the server refuses.
 */
export function FormDialog({ title, action, onClose, onSubmit, disabled, destructive, children }: {
  title: string; action: string; onClose: () => void; onSubmit: () => Promise<unknown>; disabled?: boolean; destructive?: boolean; children?: ReactNode;
}) {
  const t = useT();
  const refusal = useRefusal();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try { await onSubmit(); onClose(); } catch (error) { setFailure(refusal(error)); setBusy(false); }
  };
  return <Modal className="file-dialog og-dialog" labelledBy="og-dialog-title" onClose={onClose}>
    <form onSubmit={(event) => void submit(event)}>
      <h2 id="og-dialog-title">{title}</h2>
      {children}
      {failure && <p className="error" role="alert">{failure}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("organization.cancel")}</button>
        <button className={`text-button${destructive ? " destructive" : ""}`} disabled={busy || disabled}>{action}</button>
      </div>
    </form>
  </Modal>;
}

/** A role's name in the reader's language. */
export function useRoleName() {
  const t = useT();
  return (role: WorkspaceRole) => t(`organization.role.${role}`);
}
