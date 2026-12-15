import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { FormCoverContent } from "@open-workspace/core/api";
import { sessionScope, useSession } from "@open-workspace/client-core/account";
import { useLiveEvents } from "@open-workspace/client-core/live";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { FORM_PREVIEW_BATCH_SIZE } from "@open-workspace/forms-contracts";
import { formsApi } from "./api";

type Task = { id: string; scope: string; show: (preview: FormCoverContent) => void };
const pending = new Set<Task>();
let scheduled = false;

// Keep one batch in flight. Never retain previews across cards or account changes.
function schedule() {
  if (scheduled || !pending.size) return;
  scheduled = true;
  requestAnimationFrame(async () => {
    const batch = new Map<string, Task[]>();
    const scope = pending.values().next().value?.scope;
    for (const task of pending) {
      if (task.scope !== scope) continue;
      if (batch.size === FORM_PREVIEW_BATCH_SIZE) break;
      pending.delete(task);
      batch.set(task.id, [...(batch.get(task.id) ?? []), task]);
    }
    try {
      if (!batch.size) return;
      const { previews } = await formsApi.previews([...batch.keys()]);
      for (const preview of previews) {
        for (const task of batch.get(preview.fileId) ?? []) task.show(preview);
      }
    } catch {
      // Keep the product icon when the workspace is unreachable.
    } finally {
      scheduled = false;
      schedule();
    }
  });
}

function color(value: string, fallback: string) {
  return /^#(?:[a-f\d]{3}|[a-f\d]{6})$/i.test(value) ? value : fallback;
}

function Preview({ form }: { form: FormCoverContent }) {
  const clip = useId();
  const accent = color(form.accentColor, "#673ab7");
  return (
    <svg className="fm-thumbnail" width="100%" height="100%" viewBox="0 0 320 240" preserveAspectRatio="xMidYMin slice" aria-hidden="true">
      <defs><clipPath id={clip}><rect x="34" width="252" height="240"/></clipPath></defs>
      <rect width="320" height="240" fill={color(form.backgroundColor, "#f0ebf8")}/>
      <rect x="18" y="14" width="284" height="60" rx="6" fill={accent}/>
      <rect x="18" y="21" width="284" height="53" rx="5" fill="white"/>
      <g clipPath={`url(#${clip})`}>
        <text x="34" y="53" fontSize="18" fontWeight="500" fill="#202124">{form.title}</text>
      </g>
      {form.questions.map((q, index) => (
        <g key={index} transform={`translate(0 ${84 + index * 76})`}>
          <rect x="18" width="284" height="66" rx="6" fill="white"/>
          <text x="34" y="26" fontSize="14" fill="#202124" clipPath={`url(#${clip})`}>
            {q.title}{q.required && <tspan fill="#b3261e"> *</tspan>}
          </text>
          {q.type === "multiple_choice" || q.type === "checkboxes" ? (
            <g stroke="#747775" fill="none">
              <rect x="34" y="38" width="12" height="12" rx={q.type === "checkboxes" ? 2 : 6}/>
              <path d="M54 44h80" stroke="#dadce0" strokeWidth="4"/>
            </g>
          ) : <path d={q.type === "paragraph" ? "M34 48h250" : "M34 48h146"} stroke="#bdc1c6" strokeDasharray="3 2"/>}
        </g>
      ))}
    </svg>
  );
}

function VisibleCard({ id, scope, children }: { id: string; scope: string; children: ReactNode }) {
  const element = useRef<HTMLSpanElement>(null);
  const [preview, setPreview] = useState<FormCoverContent>();
  useEffect(() => {
    if (preview) return;
    let current: Task | undefined;
    const cancel = () => {
      if (current) pending.delete(current);
      current = undefined;
    };
    const enqueue = () => {
      if (current) return;
      const task: Task = { id, scope, show: data => { if (current === task) setPreview(data); } };
      current = task;
      pending.add(task);
      schedule();
    };
    if (typeof IntersectionObserver === "undefined") {
      enqueue();
      return cancel;
    }
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) enqueue();
        else cancel();
      }
    });
    observer.observe(element.current!);
    return () => { observer.disconnect(); cancel(); };
  }, [id, scope, preview]);
  return (
    <span ref={element} style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", overflow: "hidden" }}>
      {preview ? <Preview form={preview}/> : children}
    </span>
  );
}

export function FormThumbnail({ id, children }: { id: string; children: ReactNode }) {
  const scope = sessionScope(useSession());
  const [revision, refresh] = useState(0);
  const update = () => refresh(n => n + 1);
  useLiveEvents(["forms.form.*", "authorization.access.*", "authorization.protection.*", "drive.label.*", "drive.file.label.*", "files.file.changed", "files.file.deleted"], event => {
    const data = event.data as { fileId?: string; fields?: string[] };
    if (event.type === "files.file.changed" && !data?.fields?.some(field => field === "parentId" || field === "trashedAt" || field === "protected")) return;
    if (event.subject === id || data?.fileId === id || !event.type.startsWith("forms.")) update();
  }, update);
  if (!scope) return <>{children}</>;
  return <VisibleCard key={JSON.stringify([scope, id, revision])} scope={scope} id={id}>{children}</VisibleCard>;
}

export default function FormCover({ file, children }: { file: WorkspaceFile; children: ReactNode }) {
  if (file.protected || file.trashedAt) return <>{children}</>;
  return <FormThumbnail id={file.id}>{children}</FormThumbnail>;
}
