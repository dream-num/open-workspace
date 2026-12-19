import { useEffect, useState } from "react";
import { AiFeedbackControls } from "@open-workspace/client-core/AiFeedbackControls";
import { AiFeedbackRequestBar } from "@open-workspace/client-core/AiFeedbackRequestBar";
import { recordImplicitFeedbackSignal } from "@open-workspace/client-core/ai-feedback";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { isTrashed, type WorkspaceFile } from "@open-workspace/client-core/model";
import { listFiles } from "@open-workspace/client-core/storage";
import { describeSurface } from "@open-workspace/client-core/surface";
import { documentBlocked, openDocument } from "@open-workspace/copilot-contracts";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { capability } from "./availability";
import { DocumentSources } from "./DocumentSources";

/*
 * A document drafted from instructions, optional tone/style, Drive sources and an optional sample document whose
 * heading structure and writing tone it follows (BP19; GEN-005, GEN-006; docs/ui/copilot.md). Nothing changes until
 * the person clicks Insert or Replace at the saved revision the draft was prepared for.
 */

export interface OpenDoc { workspace: string; id: string }
interface DraftBlock { kind: "heading" | "paragraph"; level?: number; text: string }
interface DraftAnswer {
  draft: { blocks: DraftBlock[]; text: string };
  sample?: { id: string; name: string; kind: string; headings: { level: number; text: string }[] };
  notices?: string[];
}

export function docRevisionNow(doc: OpenDoc): { revision: number; beforeParagraph?: string } | { reason: string } {
  const surface = describeSurface();
  if (surface.surfaceId !== `doc:${doc.id}` && surface.surfaceId !== `smartdoc:${doc.id}`) return { reason: "copilot.docDraft.notOpen" };
  const blocked = documentBlocked(surface);
  const open = openDocument(surface);
  if (blocked === "unsaved") return { reason: "copilot.docDraft.unsaved" };
  if (!open || open.id !== doc.id || open.workspace !== doc.workspace) return { reason: "copilot.docDraft.notOpen" };
  return { revision: open.revision, ...(open.beforeParagraph ? { beforeParagraph: open.beforeParagraph } : {}) };
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function SamplePicker({ current, selected, disabled, onChange }: {
  current: string; selected?: { id: string; name: string }; disabled: boolean; onChange(sample?: { id: string; name: string }): void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [files, setFiles] = useState<WorkspaceFile[]>();
  const [error, setError] = useState(false);
  const [query, setQuery] = useState("");
  useEffect(() => {
    if (!open) return;
    let live = true;
    setError(false);
    setFiles(undefined);
    void listFiles().then((all) => {
      if (live) setFiles(all.filter((file) => file.id !== current && (file.kind === "doc" || file.kind === "smartdoc") && !isTrashed(all, file)));
    }, () => { if (live) setError(true); });
    return () => { live = false; };
  }, [open, current]);
  const shown = files?.filter((file) => file.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  return <details className="cp-doc-sources" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>{selected ? t("copilot.docDraft.sampleChosen", { name: selected.name }) : t("copilot.docDraft.sample")}</summary>
    {open && <div>
      <input type="search" aria-label={t("copilot.docDraft.sampleFind")} placeholder={t("copilot.docDraft.sampleFind")} value={query} disabled={disabled} onChange={(event) => setQuery(event.target.value)}/>
      <label><input type="radio" name="cp-doc-sample" checked={!selected} disabled={disabled} onChange={() => onChange(undefined)}/>{t("copilot.docDraft.sampleNone")}</label>
      {error ? <p role="alert">{t("copilot.sources.error")}</p> : !shown ? <LoadingBar label={t("copilot.loading")}/>
        : !shown.length && <p role="status">{t("copilot.sources.empty")}</p>}
      {shown?.map((file) => <label key={file.id}><input type="radio" name="cp-doc-sample" checked={selected?.id === file.id} disabled={disabled}
        onChange={() => onChange({ id: file.id, name: file.name })}/>{file.name}</label>)}
    </div>}
  </details>;
}

function PreviewBlock({ block }: { block: DraftBlock }) {
  if (block.kind === "paragraph") return <p>{block.text}</p>;
  const level = block.level ?? 2;
  if (level <= 1) return <h3>{block.text}</h3>;
  if (level === 2) return <h4>{block.text}</h4>;
  if (level === 3) return <h5>{block.text}</h5>;
  return <h6>{block.text}</h6>;
}

export function DocDraft({ doc, onClose }: { doc: OpenDoc; onClose(): void }) {
  const t = useT();
  const [instructions, setInstructions] = useState("");
  const [style, setStyle] = useState("");
  const [sample, setSample] = useState<{ id: string; name: string }>();
  const [sources, setSources] = useState<string[]>([]);
  const [draft, setDraft] = useState<{ blocks: DraftBlock[]; sample?: DraftAnswer["sample"]; notices?: string[]; revision: number; beforeParagraph?: string }>();
  const [busy, setBusy] = useState<"drafting" | "placing">();
  const [error, setError] = useState<string>();
  const [placed, setPlaced] = useState<"insert" | "replace">();

  async function ask() {
    const now = docRevisionNow(doc);
    if ("reason" in now) { setError(t(now.reason)); return; }
    const regenerating = Boolean(draft);
    setBusy("drafting");
    setError(undefined);
    try {
      const answer = await callCapability<DraftAnswer>(capability("office.doc.draft"), {
        id: doc.id, instructions, expectedRevision: now.revision,
        ...(style.trim() ? { style: style.trim() } : {}),
        ...(sample ? { sample: sample.id } : {}),
        ...(sources.length ? { sources } : {}),
      });
      if (regenerating) void recordImplicitFeedbackSignal(doc.id, "regenerated", "generated_doc");
      setDraft({
        blocks: answer.draft.blocks, sample: answer.sample, notices: answer.notices,
        revision: now.revision, ...(now.beforeParagraph ? { beforeParagraph: now.beforeParagraph } : {}),
      });
    } catch (failure) { setError(message(failure)); }
    setBusy(undefined);
  }

  async function place(mode: "insert" | "replace") {
    if (!draft) return;
    setBusy("placing");
    setError(undefined);
    try {
      await callCapability(capability("office.doc.place"), {
        id: doc.id, blocks: draft.blocks, mode, expectedRevision: draft.revision,
        ...(mode === "insert" && draft.beforeParagraph ? { beforeParagraph: draft.beforeParagraph } : {}),
      });
      void recordImplicitFeedbackSignal(doc.id, "inserted", "generated_doc");
      setPlaced(mode);
    } catch (failure) { setError(message(failure)); }
    setBusy(undefined);
  }

  if (placed) return <section className="cp-plan" aria-label={t("copilot.docDraft.title")}>
    <h2 className="cp-plan-title">{t("copilot.docDraft.title")}</h2>
    <p role="status">{t(placed === "replace" ? "copilot.docDraft.replaced" : "copilot.docDraft.inserted")}</p>
    <AiFeedbackControls outputId={doc.id} outputKind="generated_doc"/>
    <AiFeedbackRequestBar outputId={doc.id} outputKind="generated_doc" featureId="office"/>
    <button type="button" className="cp-chip" onClick={onClose}>{t("copilot.deck.close")}</button>
  </section>;

  return <section className="cp-plan" aria-label={t("copilot.docDraft.title")}>
    <h2 className="cp-plan-title">{t("copilot.docDraft.title")}</h2>
    <label className="cp-plan-field"><span>{t("copilot.docDraft.about")}</span>
      <textarea rows={3} value={instructions} maxLength={4000} disabled={Boolean(busy)} placeholder={t("copilot.docDraft.example")} onChange={(event) => setInstructions(event.target.value)}/>
    </label>
    <label className="cp-plan-field"><span>{t("copilot.docDraft.style")}</span>
      <input type="text" value={style} maxLength={500} disabled={Boolean(busy)} placeholder={t("copilot.docDraft.styleExample")} onChange={(event) => setStyle(event.target.value)}/>
    </label>
    <SamplePicker current={doc.id} selected={sample} disabled={Boolean(busy)} onChange={setSample}/>
    <DocumentSources current={doc.id} selected={sources} onChange={setSources}/>
    {draft && <article className="cp-doc-preview" aria-label={t("copilot.docDraft.preview")}>
      {draft.blocks.map((block, index) => <PreviewBlock key={index} block={block}/>)}
      {draft.sample && <p className="cp-plan-note">{t("copilot.docDraft.matchedStyle", { name: draft.sample.name })}</p>}
      {draft.notices?.map((notice) => <p key={notice} className="cp-plan-note">{notice}</p>)}
      <AiFeedbackControls outputId={doc.id} outputKind="generated_doc"/>
      <AiFeedbackRequestBar outputId={doc.id} outputKind="generated_doc" featureId="office"/>
    </article>}
    {error && <p role="alert" className="cp-plan-error">{error}</p>}
    {busy && <p role="status">{t(busy === "drafting" ? "copilot.docDraft.drafting" : "copilot.docDraft.placing")}</p>}
    <div className="cp-plan-actions">
      <button type="button" className="cp-chip" disabled={Boolean(busy) || !instructions.trim()} onClick={() => void ask()}>{t(draft ? "copilot.docDraft.again" : "copilot.docDraft.create")}</button>
      {draft && <button type="button" className="cp-chip cp-plan-approve" disabled={Boolean(busy)} onClick={() => void place("insert")}>{t("copilot.docDraft.insert")}</button>}
      {draft && <button type="button" className="cp-chip" disabled={Boolean(busy)} onClick={() => void place("replace")}>{t("copilot.docDraft.replace")}</button>}
      <button type="button" className="cp-chip" disabled={busy === "placing"} onClick={onClose}>{t("copilot.deck.cancel")}</button>
    </div>
  </section>;
}
