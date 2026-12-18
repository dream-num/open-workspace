import { useEffect, useRef, useState, type ReactNode } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { appOfKind, turnedOff } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { displayFormats } from "@open-workspace/client-core/localization";
import { useProjectIdentity } from "@open-workspace/client-core/project-identity";
import { errorText, filePath, ProductIcon } from "@open-workspace/client-core/shell";
import { createFile } from "@open-workspace/client-core/storage";
import { focusSecretaryComposer } from "@open-workspace/client-core/surface";
import { CalendarDays, ChevronDown, Mail, MessagesSquare, Plus, Upload, Video } from "@open-workspace/client-core/ui/icons";
import { Popover } from "@open-workspace/client-core/ui/Popover";
import type { CreationPolicy } from "@open-workspace/core/document-management";
import type { Category, Period } from "./activity";
import { sourceStatus, type useOverview } from "./Overview";
import { approvalCount, reportDraft } from "./report";
import type { Results } from "./sources";

export function NewLink({ href, label, empty }: { href: string; label: string; empty: boolean }) {
  return <a className="wb-add" href={href} title={label} aria-label={label}>
    <Plus size={18} aria-hidden/>{empty && label}
  </a>;
}

function SectionMenu({ label, trigger, className, children }: {
  label: string; trigger: ReactNode; className: string; children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  // The Slack sheet scrolls independently. Position the menu in the shared viewport portal.
  return <Popover triggerLabel={label} triggerClassName={className} trigger={<span title={label}>{trigger}</span>}
    className="wb-menu" open={open} onOpenChange={setOpen}>
    <div onClick={event => { if ((event.target as HTMLElement).closest("a, button")) setOpen(false); }}>{children}</div>
  </Popover>;
}

function NewMenu({ label, empty, children }: { label: string; empty: boolean; children: ReactNode }) {
  return <SectionMenu className="wb-add" label={label} trigger={<><Plus size={18} aria-hidden/>{empty && label}</>}>
    {children}
  </SectionMenu>;
}

export function NewProject({ empty }: { empty: boolean }) {
  const t = useT();
  const identity = useProjectIdentity();
  return identity.canInitiateGoal && <NewLink href="#/projects?create=project" label={t("workbench.newProject")} empty={empty}/>;
}

export function NewGroup({ empty }: { empty: boolean }) {
  const t = useT();
  const session = useSession();
  const [allowed, setAllowed] = useState(false);
  useEffect(() => {
    if (session?.principal?.workspace?.role === "guest") return;
    const controller = new AbortController();
    void callCapability<{ allowed: boolean }>("organization.group.creation", {}, { signal: controller.signal })
      .then(result => setAllowed(result.allowed), () => setAllowed(false));
    return () => controller.abort();
  }, [session]);
  return allowed && <NewLink href="#/groups?create=group" label={t("workbench.newGroup")} empty={empty}/>;
}

export function NewEvent({ empty }: { empty: boolean }) {
  const t = useT();
  return <NewMenu label={t("workbench.schedule")} empty={empty}>
    <a href="#/calendar?create=event"><CalendarDays size={18}/>{t("workbench.schedule")}</a>
    <a href="#/calendar?create=meeting"><Video size={18}/>{t("workbench.meet")}</a>
  </NewMenu>;
}

export function ContactMenu({ data, channels }: { data: Results; channels: ("mail" | "chat")[] }) {
  const t = useT();
  const address = data.mail?.sendFrom;
  return <NewMenu label={t("workbench.newContact")} empty={channels.every(id => data[id]?.rows.length === 0)}>
    {channels.includes("chat") && <a href="#/chat?create=conversation"><MessagesSquare size={18}/>{t("workbench.startChat")}</a>}
    {address && <a href={"#/mail/" + encodeURIComponent(address) + "/inbox?compose=1"}><Mail size={18}/>{t("workbench.compose")}</a>}
    {data.mail?.canConnect && <a href="#/mail?setup=1"><Mail size={18}/>{t("workbench.connect")}</a>}
    {channels.includes("chat") && <a href="#/chat">{t("workbench.title.chat")}</a>}
    {channels.includes("mail") && <a href="#/mail">{t("workbench.title.mail")}</a>}
  </NewMenu>;
}

export function NewFile({ empty }: { empty: boolean }) {
  const t = useT();
  const session = useSession();
  const [policy, setPolicy] = useState<CreationPolicy>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    void callCapability<CreationPolicy>("drive.policy.creation.get", {}, { signal: controller.signal })
      .then(setPolicy, () => setPolicy(undefined));
    return () => controller.abort();
  }, []);
  const create = async (kind: "doc" | "sheet" | "upload", blob?: File) => {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const made = await createFile(kind, null, blob ? { blob, name: blob.name } : {});
      location.hash = filePath(made);
    } catch (reason) { setError(errorText(reason)); }
    finally { setSaving(false); }
  };
  const kinds = (["doc", "sheet", "upload"] as const).filter(kind => {
    if (!policy?.allowFileCreation || !policy.allowedKinds.includes(kind) || policy.disabledKinds[kind]) return false;
    if (kind === "upload") return true;
    const app = appOfKind(kind);
    return app && app.state !== "planned" && !turnedOff(app, session?.servicesOff);
  });
  if (!kinds.length) return null;
  return <>
    {error && <p role="alert">{error}</p>}
    <input type="file" ref={file} hidden onChange={event => {
      const upload = event.target.files?.[0];
      event.target.value = "";
      if (upload) void create("upload", upload);
    }}/>
    <NewMenu label={t("workbench.newFile")} empty={empty}>
      {kinds.map(kind => kind === "upload"
        ? <button type="button" key={kind} disabled={saving} onClick={() => file.current?.click()}><Upload size={18}/>{t("workbench.upload")}</button>
        : <button type="button" key={kind} disabled={saving} onClick={() => void create(kind)}>
          <ProductIcon kind={kind} size={18}/>{kind === "doc" ? t("workbench.newDoc") : t("workbench.newSheet")}
        </button>)}
    </NewMenu>
  </>;
}

export function NewTask({ close, refresh, initialDue }: { close(): void; refresh(): void; initialDue?: string }) {
  const t = useT();
  const [due, setDue] = useState(initialDue ?? "");
  const [task, setTask] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  async function save() {
    if (!task.trim() || saving) return;
    setError("");
    setSaving(true);
    try {
      await callCapability("todos.item.create", { title: task.trim(), ...(due ? { due } : {}) });
      refresh();
      close();
    } catch (reason) {
      setError(errorText(reason));
      setSaving(false);
    }
  }
  return <form className="wb-task-form" onSubmit={event => { event.preventDefault(); void save(); }}>
    <input autoFocus aria-label={t("workbench.taskTitle")} placeholder={t("workbench.taskTitle")} value={task}
      onChange={event => setTask(event.target.value)} onKeyDown={event => { if (event.key === "Escape") close(); }}/>
    <input type="date" aria-label={t("workbench.dueDate")} value={due} onChange={event => setDue(event.target.value)}/>
    <button type="submit" disabled={!task.trim() || saving}>{t("workbench.add")}</button>
    <button type="button" onClick={close}>{t("workbench.cancel")}</button>
    {error && <p role="alert">{error}</p>}
  </form>;
}

type Summary = ReturnType<typeof useOverview>;
export function Reports({ summary, data, enabled, period, busy }: {
  summary: Summary; data: Results; enabled: Category[]; period: Period; busy: boolean;
}) {
  const t = useT();
  const main = period === "week" || period === "lastWeek" ? "weekly" : period === "month" || period === "lastMonth" ? "monthly" : "summary";
  function draft(kind: string) {
    const incomplete = enabled.filter(source => sourceStatus(data, source) !== "ready");
    if (data.approved === null && !incomplete.includes("approvals")) incomplete.push("approvals");
    focusSecretaryComposer({ starter: reportDraft(kind, summary, data, incomplete, t, displayFormats()) });
  }
  if (busy) return null;
  const approved = data.approved;
  return <>
    {!!approved?.rows.length && <small>{t("workbench.report.count", { count: approvalCount(approved.rows.length, approved.truncated, displayFormats()) })}</small>}
    <SectionMenu label={t("workbench.reportMore")} className="wb-reports"
      trigger={<>{t(`workbench.report.${main}`)}<ChevronDown size={14}/></>}>
      {[main, "pending", "next", "project"].map(kind => <button type="button" key={kind} onClick={() => draft(kind)}>
        {t(`workbench.report.${kind}`)}
      </button>)}
    </SectionMenu>
  </>;
}
