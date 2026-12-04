import { useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { capability } from "./availability";
import { DocumentSources } from "./DocumentSources";
import { revisionNow, type OpenDeck } from "./PresentationPlan";

/*
 * One slide drafted from instructions, in Slides' panel (BP19; GEN-003; docs/ui/copilot.md), as Gemini drafts a
 * slide (support.google.com/docs/answer/16961475): the person says what the slide should say, or how the selected
 * slide should change; the draft is shown, title, bullets and speaker notes, and nothing changes until Replace puts
 * it in place of the selected slide or Insert adds it after it. Both are Office's capabilities.
 *
 * The form belongs to the presentation it was opened on. The revision and the selected slide are read from the editor
 * when the person asks for a draft, and the draft goes in at that revision: a later edit asks for a new draft.
 */

interface Drafted { layout: string; title: string; body: string; notes: string }
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function SlideDraft({ deck, onClose }: { deck: OpenDeck; onClose(): void }) {
  const t = useT();
  const [instructions, setInstructions] = useState("");
  const [changing, setChanging] = useState(false);
  const [sources, setSources] = useState<string[]>([]);
  const [draft, setDraft] = useState<{ slide: Drafted; notices?: string[]; revision: number; selected?: string }>();
  const [selected] = useState(() => { const now = revisionNow(deck); return "slide" in now ? now.slide : undefined; });
  const [busy, setBusy] = useState<"drafting" | "placing">();
  const [error, setError] = useState<string>();
  const [placed, setPlaced] = useState<"insert" | "replace">();

  async function ask() {
    const now = revisionNow(deck);
    if ("reason" in now) { setError(t(now.reason)); return; }
    setBusy("drafting");
    setError(undefined);
    try {
      const answer = await callCapability<{ slide: Drafted; notices?: string[] }>(capability("office.slide.draft"), {
        id: deck.id, instructions, expectedRevision: now.revision, ...(changing && now.slide ? { slideId: now.slide } : {}), ...(sources.length ? { sources } : {}),
      });
      setDraft({ ...answer, revision: now.revision, ...(now.slide ? { selected: now.slide } : {}) });
    } catch (failure) { setError(message(failure)); }
    setBusy(undefined);
  }
  async function place(mode: "insert" | "replace") {
    if (!draft) return;
    setBusy("placing");
    setError(undefined);
    try {
      await callCapability(capability("office.slide.place"), { id: deck.id, slide: draft.slide, mode, expectedRevision: draft.revision, ...(draft.selected ? { slideId: draft.selected } : {}) });
      setPlaced(mode);
    } catch (failure) { setError(message(failure)); }
    setBusy(undefined);
  }

  if (placed) return <section className="cp-plan" aria-label={t("copilot.slideDraft.title")}>
    <h2 className="cp-plan-title">{t("copilot.slideDraft.title")}</h2>
    <p role="status">{t(placed === "replace" ? "copilot.slideDraft.replaced" : "copilot.slideDraft.inserted")}</p>
    <button type="button" className="cp-chip" onClick={onClose}>{t("copilot.deck.close")}</button>
  </section>;

  return <section className="cp-plan" aria-label={t("copilot.slideDraft.title")}>
    <h2 className="cp-plan-title">{t("copilot.slideDraft.title")}</h2>
    <label className="cp-plan-field"><span>{t("copilot.slideDraft.about")}</span>
      <textarea rows={3} value={instructions} maxLength={4000} disabled={Boolean(busy)} placeholder={t("copilot.slideDraft.example")} onChange={(event) => setInstructions(event.target.value)}/>
    </label>
    {selected && <label className="cp-plan-check"><input type="checkbox" checked={changing} disabled={Boolean(busy)} onChange={(event) => setChanging(event.target.checked)}/>{t("copilot.slideDraft.changeSelected")}</label>}
    <DocumentSources current={deck.id} selected={sources} onChange={setSources}/>
    {draft && <article className="cp-slide-preview" aria-label={t("copilot.slideDraft.preview")}>
      <h3>{draft.slide.title}</h3>
      {draft.slide.body && <ul>{draft.slide.body.split("\n").map((line, index) => <li key={index}>{line}</li>)}</ul>}
      {draft.slide.notes && <p className="cp-plan-note"><strong>{t("copilot.slideDraft.notes")}</strong> {draft.slide.notes}</p>}
      {draft.notices?.map((notice) => <p key={notice} className="cp-plan-note">{notice}</p>)}
    </article>}
    {error && <p role="alert" className="cp-plan-error">{error}</p>}
    {busy && <p role="status">{t(busy === "drafting" ? "copilot.slideDraft.drafting" : "copilot.slideDraft.placing")}</p>}
    <div className="cp-plan-actions">
      <button type="button" className="cp-chip" disabled={Boolean(busy) || !instructions.trim()} onClick={() => void ask()}>{t(draft ? "copilot.slideDraft.again" : "copilot.slideDraft.create")}</button>
      {draft?.selected && <button type="button" className="cp-chip cp-plan-approve" disabled={Boolean(busy)} onClick={() => void place("replace")}>{t("copilot.slideDraft.replace")}</button>}
      {draft && <button type="button" className={`cp-chip${draft.selected ? "" : " cp-plan-approve"}`} disabled={Boolean(busy)} onClick={() => void place("insert")}>{t("copilot.slideDraft.insert")}</button>}
      <button type="button" className="cp-chip" disabled={busy === "placing"} onClick={onClose}>{t("copilot.deck.cancel")}</button>
    </div>
  </section>;
}
