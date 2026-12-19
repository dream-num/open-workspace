import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { Suspense, useEffect, useId, useState } from "react";
import { appById, type ApprovalFormProps } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayDateTime } from "@open-workspace/client-core/model";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Link as LinkIcon, Plus, RefreshCw, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  APPROVAL_REQUEST_RESOURCE, approvalFormFieldsOf, toSharedFormDefinition,
  type ApprovalAttachment, type ApprovalHubItem, type ApprovalRequestDetail, type ApprovalTemplateView,
} from "@open-workspace/core/approvals";
import type { FileVersionEntry, FileVersionsAndApprovals } from "@open-workspace/core/drive-approvals";
import { evaluateFormPath, type FormAnswers } from "@open-workspace/core/forms";
import type { GoalBinding, ProjectRecord } from "@open-workspace/core/projects";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import { nativePin } from "./material-source";
import { projectApi } from "./project-api";
import "./project-sections.css";

interface Props { goal: ProjectRecord; canEdit: boolean; reload(): void }
type Row = { binding: GoalBinding; request?: ApprovalRequestDetail };
type Supplement = Parameters<NonNullable<ApprovalFormProps["supplement"]>>[0];
type Material = { binding: GoalBinding; name?: string; version?: FileVersionEntry };
const requestLink = (id: string) => "#/approvals/" + encodeURIComponent(id);
const readRequest = (id: string, signal?: AbortSignal) => callCapability<ApprovalRequestDetail>("approvals.request.get", { id }, { signal });
const isApproval = (binding: GoalBinding) => binding.resource.type === APPROVAL_REQUEST_RESOURCE;
const isFile = (binding: GoalBinding) => binding.resource.type === FILE_RESOURCE || binding.resource.type === "file";

// Drive save numbers, Drive content timestamps and Office revisions belong to three different sequences.
export function matchingDriveVersion(binding: GoalBinding, versions: FileVersionEntry[]): FileVersionEntry | undefined {
  const native = nativePin(binding);
  const nativeSource = binding.pinnedNativeRevision !== undefined || binding.pinnedRevision?.startsWith("collab:");
  return versions.find((version) => {
    if (version.fileId !== binding.resource.id) return false;
    if (nativeSource) return native !== undefined && Number(/\bcollab:(\d+)\b/.exec(version.note ?? "")?.[1]) === native;
    return !!binding.pinnedRevision && String(version.contentRevision) === binding.pinnedRevision;
  });
}

async function linkedFiles(bindings: GoalBinding[], signal?: AbortSignal): Promise<Material[]> {
  const results: Material[] = [];
  const ids = new Set(bindings.filter(isFile).map((binding) => binding.resource.id));
  for (const id of ids) {
    if (signal?.aborted) break;
    const data = await callCapability<FileVersionsAndApprovals>("drive.file.versions", { id }, { signal }).catch(() => undefined);
    for (const binding of bindings.filter((entry) => isFile(entry) && entry.resource.id === id)) {
      if (!data || data.fileId !== id) results.push({ binding });
      else results.push({ binding, name: data.fileName, version: matchingDriveVersion(binding, data.versions) });
    }
  }
  return results;
}

function EarlierRequest({ requests, schema, values, onChange, disabled }: Supplement & { requests: ApprovalRequestDetail[] }) {
  const t = useT();
  const [requestId, setRequestId] = useState("");
  const [fieldId, setFieldId] = useState("");
  const readable = requests.filter((request) => request.status === "approved");
  if (!readable.length) return null;
  const { reachableQuestionIds } = evaluateFormPath(toSharedFormDefinition(schema), values as FormAnswers);
  const fields = approvalFormFieldsOf(schema).filter((field) => !field.readOnly && reachableQuestionIds.has(field.id)
    && ["paragraph", "short_text", "short_answer"].includes(field.type) && !values[field.id]);
  const selected = readable.find((request) => request.id === requestId);
  const field = fields.find((entry) => entry.id === fieldId);
  if (!fields.length) return null;
  return <div className="ap-field">
    <span>{t("projects.approval.earlier")}</span>
    <SelectControl aria-label={t("projects.approval.earlier")} disabled={disabled} value={selected?.id ?? ""}
      onChange={(event) => setRequestId(event.target.value)}>
      <option value="">{t("projects.approval.pickEarlier")}</option>
      {readable.map((request) => <option key={request.id} value={request.id}>{request.title}</option>)}
    </SelectControl>
    {selected && <>
      <SelectControl aria-label={t("projects.approval.target")} disabled={disabled} value={field?.id ?? ""}
        onChange={(event) => setFieldId(event.target.value)}>
        <option value="">{t("projects.approval.target")}</option>
        {fields.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
      </SelectControl>
      <button type="button" disabled={disabled || !field} onClick={() => {
        if (field) onChange({ ...values, [field.id]: requestLink(selected.id) });
        setRequestId("");
        setFieldId("");
      }}>{t("projects.approval.insert")}</button>
      <small className="ap-muted">{t("projects.approval.private")}</small>
    </>}
  </div>;
}

function StartRequest({ goal, templates, requests, close, done }: {
  goal: ProjectRecord; templates: ApprovalTemplateView[]; requests: ApprovalRequestDetail[]; close(): void; done(): void;
}) {
  const t = useT();
  const Form = appById("approvals")?.approvalForm;
  const [materials, setMaterials] = useState<Material[]>();
  const [checked, setChecked] = useState<string[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    setMaterials(undefined);
    setChecked([]);
    void linkedFiles(goal.bindings, controller.signal).then((items) => {
      if (!controller.signal.aborted) setMaterials(items);
    });
    return () => controller.abort();
  }, [goal.bindings]);
  async function submit(input: Parameters<ApprovalFormProps["onSubmit"]>[0]) {
    const attachments: ApprovalAttachment[] = [];
    if (checked.length) {
      const current = await projectApi.getGoal(goal.id);
      const sources = await linkedFiles(current.bindings.filter((binding) => checked.includes(binding.id)));
      for (const id of checked) {
        const selected = materials?.find((item) => item.binding.id === id);
        const live = sources.find((item) => item.binding.id === id);
        if (!live?.version || !selected?.version || live.version.id !== selected.version.id ||
          live.name !== selected.name || live.version.versionNumber !== selected.version.versionNumber) {
          throw new Error(t("projects.approval.changed"));
        }
        attachments.push({ fileId: live.binding.resource.id, name: live.name, versionNumber: live.version.versionNumber });
      }
    }
    // The form stores only an internal link. No copy of the earlier request or its title goes to this audience.
    for (const request of requests) {
      if (request.status !== "approved" || !Object.values(input.formValues).includes(requestLink(request.id))) continue;
      if ((await readRequest(request.id)).status !== "approved") throw new Error(t("projects.approval.changed"));
    }
    await projectApi.startApproval({ projectId: goal.id, ...input, attachments });
    done();
  }
  if (!Form) return <p role="alert">{t("projects.approval.unavailable")}</p>;
  return <Suspense fallback={<LoadingBar placement="dialog" label={t("projects.panel.loading")}/>}>
    <Form templates={templates} initialTitle={goal.title} onClose={close} onSubmit={submit}
      testIds={{ dialog: "goal-start-approval-modal", template: "goal-approval-template-select", submit: "goal-approval-submit-btn" }}
      supplement={(fields) => <>
        <EarlierRequest {...fields} requests={requests}/>
        {!materials ? <LoadingBar label={t("projects.panel.loading")}/>
          : materials.length > 0 && <div className="ap-field">
            <span>{t("projects.approval.materials")}</span>
            {materials.map(({ binding, name, version }) => {
              const approved = version?.approvals.some((stamp) => stamp.status === "approved" && stamp.versionNumber === version.versionNumber);
              return <label key={binding.id} className="ap-check">
                <input type="checkbox" disabled={fields.disabled || !version} checked={checked.includes(binding.id)}
                  onChange={() => setChecked((ids) => ids.includes(binding.id) ? ids.filter((id) => id !== binding.id) : [...ids, binding.id])}/>
                <span>{name ?? t("projects.panel.unavailable")}
                  {name && <small className="ap-muted"> · {version
                    ? t(approved ? "projects.approval.stamped" : "projects.approval.version", { version: version.versionNumber })
                    : t("projects.approval.unmapped")}</small>}
                </span>
              </label>;
            })}
            <small className="ap-muted">{t("projects.approval.filesHelp")}</small>
          </div>}
      </>}/>
  </Suspense>;
}

function LinkRequest({ goal, close, done }: { goal: ProjectRecord; close(): void; done(): void }) {
  const t = useT();
  const locale = useLocale();
  const heading = useId();
  const [items, setItems] = useState<ApprovalHubItem[]>();
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const linked = new Set(goal.bindings.filter(isApproval).map((binding) => binding.resource.id));
    void callCapability<{ items: ApprovalHubItem[] }>("approvals.hub.list", { view: "all", kind: "template", limit: 200 }, { signal })
      .then((result) => {
        if (!signal.aborted) setItems(result.items.filter((item) => item.kind === "template" && !linked.has(item.id)));
      }, (reason) => { if (!signal.aborted) setError(errorText(reason)); });
    return () => controller.abort();
  }, [goal.bindings]);
  async function link(id: string) {
    setBusy(true);
    setError("");
    try {
      await projectApi.bindResource({
        projectId: goal.id, resource: { type: APPROVAL_REQUEST_RESOURCE, workspace: goal.workspaceId, id }, bindingRole: "approval",
      });
      done();
    } catch (reason) {
      setError(errorText(reason));
      setBusy(false);
    }
  }
  const found = items?.filter((item) => item.title.toLocaleLowerCase(locale).includes(query.trim().toLocaleLowerCase(locale)));
  return <Modal labelledBy={heading} className="psect-dialog" onClose={() => { if (!busy) close(); }}>
    <div className="psect-header">
      <h2 id={heading}>{t("projects.approval.link")}</h2>
      <button type="button" disabled={busy} aria-label={t("projects.panel.close")} onClick={close}><X size={18} aria-hidden/></button>
    </div>
    <p>{t("projects.panel.permission")}</p>
    <input type="search" placeholder={t("projects.panel.search")} aria-label={t("projects.panel.search")}
      value={query} onChange={(event) => setQuery(event.target.value)}/>
    {error && <p role="alert">{error}</p>}
    <div className="psect-picker">
      {!found ? !error && <LoadingBar label={t("projects.panel.loading")}/>
        : !found.length ? <p>{t("projects.panel.noResults")}</p>
        : found.map((item) => <button type="button" key={item.id} disabled={busy} onClick={() => void link(item.id)}>
          <span>{item.title}</span>
          <small>{[item.requester.name, t(`projects.approval.state.${item.status}`), displayDateTime(item.updatedAt, locale)].join(" · ")}</small>
        </button>)}
    </div>
  </Modal>;
}

export function ProjectApprovals(props: Props) {
  return <ApprovalList key={props.goal.id} {...props}/>;
}

export function useApprovalRows(goal: ProjectRecord) {
  const [rows, setRows] = useState<Row[]>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      const next: Row[] = [];
      setRows(undefined);
      const linked = goal.bindings.filter(isApproval);
      for (let index = 0; index < linked.length && !signal.aborted; index += 4) {
        const batch = await Promise.all(linked.slice(index, index + 4).map(async (binding) => {
          const request = await readRequest(binding.resource.id, signal).catch(() => undefined);
          return { binding, request };
        }));
        next.push(...batch);
      }
      if (!signal.aborted) setRows(next.sort((a, b) => (b.request?.updatedAt ?? 0) - (a.request?.updatedAt ?? 0)));
    }
    void load();
    const refresh = () => setAttempt((value) => value + 1);
    window.addEventListener("focus", refresh);
    return () => {
      controller.abort();
      window.removeEventListener("focus", refresh);
    };
  }, [goal.bindings, attempt]);
  return [rows, () => setAttempt(value => value + 1)] as const;
}

function ApprovalList({ goal, canEdit, reload }: Props) {
  const t = useT();
  const locale = useLocale();
  const [dialog, setDialog] = useState<"link" | "start">();
  const [templates, setTemplates] = useState<ApprovalTemplateView[]>();
  const [rows, refresh] = useApprovalRows(goal);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const editable = canEdit && goal.state === "active";
  function done() {
    setDialog(undefined);
    setTemplates(undefined);
    setFailure("");
    reload();
  }
  async function start() {
    if (busy) return;
    setBusy(true);
    setFailure("");
    try {
      const result = await callCapability<{ templates: ApprovalTemplateView[] }>("approvals.template.list", { status: "published" });
      setTemplates(result.templates);
      setDialog("start");
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }
  async function unlink(binding: GoalBinding) {
    setBusy(true);
    setFailure("");
    try {
      await projectApi.unbindResource(goal.id, binding.resource, binding.id);
      done();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }
  return <section className="psect" aria-busy={busy}>
    <div className="psect-header">
      <h2>{t("projects.approval.title")}</h2>
      <div className="psect-tools">
        <a href="#/approvals">{t("projects.approval.center")}</a>
        {editable && <>
          <button type="button" disabled={busy} onClick={() => setDialog("link")}>
            <LinkIcon size={16} aria-hidden/>{t("projects.approval.link")}
          </button>
          <button type="button" className="psect-primary" aria-disabled={busy} disabled={!appById("approvals")?.approvalForm}
            data-testid="goal-start-approval-btn" onClick={() => void start()}>
            <Plus size={16} aria-hidden/>{t("projects.approval.start")}
          </button>
        </>}
        <button type="button" disabled={busy} aria-label={t("projects.panel.refresh")} onClick={refresh}>
          <RefreshCw size={16} aria-hidden/>{t("projects.panel.refresh")}
        </button>
      </div>
    </div>
    {failure && <p role="alert">{failure}</p>}
    {!rows ? <LoadingBar label={t("projects.panel.loading")}/> : !rows.length ? <p>{t("projects.approval.empty")}</p>
      : <ul className="psect-list">{rows.map(({ binding, request }) => {
        const active = request?.steps.find((step) => step.status === "active");
        return <li key={binding.id} className="psect-row" data-testid={request && "goal-oa-approval-" + request.id}>
          {request ? <>
            <div><a href={requestLink(request.id)}>{request.title}</a>
              <small>{request.templateName && <>{request.templateName} · </>}
                <PersonChip id={request.requesterId} name={request.requesterName} size={20}/> · {displayDateTime(request.updatedAt, locale)}</small>
              {active && <small>{active.label}{active.assignedUsers.map(user =>
                <PersonChip key={user.userId} id={user.userId} name={user.name} size={20}/>)}</small>}
            </div>
            <strong>{t(`projects.approval.state.${request.status}`)}</strong>
          </> : <span>{t("projects.panel.unavailable")}</span>}
          {editable && <button type="button" disabled={busy} onClick={() => void unlink(binding)}
            aria-label={t("projects.panel.unlinkItem", { title: request?.title || t("projects.approval.title") })}>
            {t("projects.panel.unlink")}
          </button>}
        </li>;
      })}</ul>}
    {editable && dialog === "link" && <LinkRequest goal={goal} close={() => setDialog(undefined)} done={done}/>}
    {editable && dialog === "start" && templates && <StartRequest goal={goal} templates={templates}
      requests={rows?.flatMap((row) => row.request ? [row.request] : []) ?? []} close={() => setDialog(undefined)} done={done}/>}
  </section>;
}
