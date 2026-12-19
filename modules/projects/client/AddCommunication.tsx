import { useEffect, useId, useState } from "react";
import { createRoot } from "react-dom/client";
import { useT } from "@open-workspace/client-core/i18n";
import { isProjectCommunication } from "@open-workspace/client-core/project-communication";
import { useProjectIdentity } from "@open-workspace/client-core/project-identity";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { anchorQuoteOf, type PinnedAnchor } from "@open-workspace/core/anchors";
import type { ProjectRecord } from "@open-workspace/core/projects";
import { projectApi } from "./project-api";
import "./project-sections.css";

let dismiss: (() => void) | undefined;

export function openAddCommunication(target: PinnedAnchor) {
  dismiss?.();
  const holder = document.createElement("div");
  document.body.append(holder);
  const root = createRoot(holder);
  function close() {
    if (dismiss !== close) return;
    dismiss = undefined;
    root.unmount();
    holder.remove();
  }
  dismiss = close;
  root.render(<AddCommunication target={target} close={close}/>);
}

function AddCommunication({ target, close }: { target: PinnedAnchor; close(): void }) {
  const t = useT();
  const heading = useId();
  const identity = useProjectIdentity();
  const [projects, setProjects] = useState<ProjectRecord[]>();
  const [selected, select] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<ProjectRecord>();
  const { resource, anchor, revision } = target;
  const quote = anchorQuoteOf(anchor)?.exact;
  const project = projects?.find(row => row.id === selected);

  useEffect(() => {
    let current = true;
    void projectApi.listGoals({ state: "active", limit: 200 }).then(({ goals }) => {
      if (!current) return;
      const editable = goals.filter(goal => goal.workspaceId === resource.workspace && goal.canEdit);
      setProjects(editable);
      select(editable.find(item => item.id === identity.focusedProjectId)?.id ?? editable[0]?.id ?? "");
    }).catch(failure => { if (current) setError(errorText(failure)); });
    return () => { current = false; };
  }, [resource.workspace, identity.focusedProjectId]);

  async function add() {
    if (!project || !quote || busy) return;
    if (!isProjectCommunication(anchor)) return;
    setBusy(true);
    setError("");
    try {
      await projectApi.bindResource({
        projectId: project.id, resource, bindingRole: "supporting", communication: { ...anchor, quote: { exact: quote } },
        ...(anchor.kind === "message" && revision ? { pinnedRevision: revision } : {}),
      });
      setSaved(project);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  return <Modal labelledBy={heading} className="psect-dialog" onClose={() => { if (!busy) close(); }}>
    <div className="psect-header">
      <h2 id={heading}>{t("projects.communication.add")}</h2>
      <button type="button" disabled={busy} onClick={close} aria-label={t("projects.panel.close")}><X size={18} aria-hidden/></button>
    </div>
    {saved ? <div className="psect-stack">
      <p role="status">{t("projects.communication.saved", { project: saved.title })}</p>
      <a href={"#/projects/p/" + encodeURIComponent(saved.id) + "?section=communication"} onClick={close}>{t("projects.form.open")}</a>
    </div> : <div className="psect-stack">
      <section className="psect-communication-preview">
        <span className="psect-communication-badge">{t(`projects.communication.kind.${anchor.kind}`)}</span>
        <blockquote className="psect-communication-quote" dir="auto">{quote}</blockquote>
      </section>
      <p>{t("projects.communication.privacy")}</p>
      {error && <p role="alert">{error}</p>}
      {!quote ? <p role="alert">{t("projects.communication.noText")}</p>
        : !projects ? !error && <LoadingBar label={t("projects.panel.loading")}/>
        : !projects.length ? <><p>{t("projects.communication.none")}</p>
          <a href="#/projects" onClick={close}>{t("projects.communication.browse")}</a></>
        : <>
          <label>{t("projects.communication.choose")}
            <SelectControl disabled={busy} value={selected} onChange={event => select(event.target.value)}>
              {projects.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
            </SelectControl>
          </label>
          <div className="psect-tools">
            <button type="button" disabled={busy} onClick={close}>{t("workspace.cancel")}</button>
            <button type="button" disabled={busy || !project} className="psect-primary" onClick={() => void add()}>
              {t("projects.communication.add")}
            </button>
          </div>
        </>}
    </div>}
  </Modal>;
}
