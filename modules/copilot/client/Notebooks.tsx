import { Fragment, useEffect, useState, type FormEvent } from "react";
import {
  notebookBriefKinds,
  type KnowledgePassage, type KnowledgeSearchPage, type NotebookAskResult, type NotebookBriefKind,
  type NotebookBriefResult, type NotebookCitation, type NotebookDetail, type NotebookSummary,
} from "@open-workspace/core/knowledge";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { Plus, Search, Send, Trash2, X } from "@open-workspace/client-core/ui/icons";
import "./notebooks.css";

interface QaTurn {
  id: string;
  question: string;
  result: NotebookAskResult;
}

interface ModelStatus {
  ready: boolean;
  reason?: string;
}

function CitedText({ text, onSelect }: { text: string; onSelect(citationNumber: number): void }) {
  const parts = text.split(/(\[\d+\])/g);
  return <>{parts.map((part, idx) => {
    const match = /^\[(\d+)\]$/.exec(part);
    if (!match) return <Fragment key={idx}>{part}</Fragment>;
    const num = Number(match[1]);
    return <button key={idx} type="button" className="nb-cite-pill" onClick={() => onSelect(num)}>{part}</button>;
  })}</>;
}

function CitationList({ citations, highlighted }: { citations: NotebookCitation[]; highlighted?: number }) {
  const t = useT();
  if (!citations.length) return null;
  return <ol className="nb-citations" aria-label={t("copilot.notebooks.citations")}>
    {citations.map(citation => (
      <li key={`${citation.number}-${citation.sourceId}`} className={`nb-citation-item${highlighted === citation.number ? " highlighted" : ""}`}>
        <div className="nb-citation-head">
          <span className="nb-badge">[{citation.number}]</span>
          {citation.href
            ? <a href={citation.href}>{citation.sourceTitle}</a>
            : <strong>{citation.sourceTitle}</strong>}
          {citation.href && <a href={citation.href}>{t("copilot.notebooks.openCitation")}</a>}
        </div>
        <p className="nb-citation-excerpt" dir="auto">{citation.excerpt}</p>
      </li>
    ))}
  </ol>;
}

const briefLabels: Record<NotebookBriefKind, string> = {
  study_guide: "copilot.notebooks.brief.study_guide",
  briefing: "copilot.notebooks.brief.briefing",
  faq: "copilot.notebooks.brief.faq",
  timeline: "copilot.notebooks.brief.timeline",
};

export default function Notebooks({ initialId }: { initialId?: string }) {
  const t = useT();
  const [list, setList] = useState<NotebookSummary[]>([]);
  const [activeId, setActiveId] = useState<string | undefined>(initialId);
  const [detail, setDetail] = useState<NotebookDetail>();
  const [selectedSources, setSelectedSources] = useState<Set<string>>(new Set());
  const [newTitle, setNewTitle] = useState("");
  const [editTitle, setEditTitle] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [addTab, setAddTab] = useState<"workspace" | "note">("workspace");
  const [sourceQuery, setSourceQuery] = useState("");
  const [sourceHits, setSourceHits] = useState<KnowledgePassage[]>();
  const [noteTitle, setNoteTitle] = useState("");
  const [noteContent, setNoteContent] = useState("");
  const [question, setQuestion] = useState("");
  const [turns, setTurns] = useState<QaTurn[]>([]);
  const [highlightedCitation, setHighlightedCitation] = useState<number>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState("");
  const [modelStatus, setModelStatus] = useState<ModelStatus>({ ready: true });

  async function refreshList(selectId?: string) {
    const page = await callCapability<{ notebooks: NotebookSummary[] }>("knowledge.notebook.list", {});
    setList(page.notebooks);
    const target = selectId ?? activeId ?? page.notebooks[0]?.id;
    if (target && page.notebooks.some(n => n.id === target)) {
      setActiveId(target);
    } else if (page.notebooks.length) {
      setActiveId(page.notebooks[0].id);
    } else {
      setActiveId(undefined);
      setDetail(undefined);
    }
  }

  async function loadDetail(id: string) {
    const loaded = await callCapability<NotebookDetail>("knowledge.notebook.get", { id });
    setDetail(loaded);
    setEditTitle(loaded.title);
    setEditDescription(loaded.description);
    setSelectedSources(new Set(loaded.sources.filter(s => s.readable !== false).map(s => s.id)));
  }

  useEffect(() => {
    let live = true;
    void refreshList(initialId).catch(err => { if (live) setError(errorText(err)); });
    void fetch("/workspace-api/capabilities")
      .then(res => res.ok ? res.json() : [])
      .then((catalog: { id: string; availability?: { state: string; reason?: string } }[]) => {
        if (!live) return;
        const askCap = catalog.find(entry => entry.id === "knowledge.notebook.ask");
        if (askCap?.availability && askCap.availability.state !== "ready") {
          setModelStatus({ ready: false, reason: askCap.availability.reason });
        } else {
          setModelStatus({ ready: true });
        }
      })
      .catch(() => {});
    return () => { live = false; };
  }, []);

  useEffect(() => {
    if (!activeId) return;
    let live = true;
    setTurns([]);
    setHighlightedCitation(undefined);
    void loadDetail(activeId).catch(err => { if (live) setError(errorText(err)); });
    return () => { live = false; };
  }, [activeId]);

  async function createNotebook(event: FormEvent) {
    event.preventDefault();
    if (!newTitle.trim()) return;
    setBusy("create"); setError("");
    try {
      const created = await callCapability<NotebookDetail>("knowledge.notebook.create", { title: newTitle.trim() });
      setNewTitle("");
      setDetail(created);
      setEditTitle(created.title);
      setEditDescription(created.description);
      setSelectedSources(new Set());
      await refreshList(created.id);
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(undefined); }
  }

  async function saveDetails(event: FormEvent) {
    event.preventDefault();
    if (!detail || !editTitle.trim()) return;
    setBusy("save"); setError("");
    try {
      const updated = await callCapability<NotebookDetail>("knowledge.notebook.update", {
        id: detail.id, title: editTitle.trim(), description: editDescription.trim(), expectedVersion: detail.version,
      });
      setDetail(updated);
      await refreshList(updated.id);
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(undefined); }
  }

  async function deleteNotebook(id: string) {
    setBusy("delete"); setError("");
    try {
      await callCapability("knowledge.notebook.delete", { id });
      await refreshList(id === activeId ? undefined : activeId);
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(undefined); }
  }

  async function searchWorkspace(event: FormEvent) {
    event.preventDefault();
    if (!sourceQuery.trim()) return;
    setBusy("search"); setError("");
    try {
      const page = await callCapability<KnowledgeSearchPage>("knowledge.search", {
        query: sourceQuery.trim(), ranking: "keyword", limit: 10,
      });
      setSourceHits(page.passages);
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(undefined); }
  }

  async function addWorkspaceSource(passage: KnowledgePassage) {
    if (!detail) return;
    setBusy("add-source"); setError("");
    try {
      const added = await callCapability<{ id: string }>("knowledge.notebook.source.add", {
        notebookId: detail.id,
        kind: "resource",
        title: passage.text.trim().slice(0, 80),
        resource: passage.resource,
        passageId: passage.id,
      });
      await loadDetail(detail.id);
      setSelectedSources(prev => new Set([...prev, added.id]));
      await refreshList(detail.id);
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(undefined); }
  }

  async function addNoteSource(event: FormEvent) {
    event.preventDefault();
    if (!detail || !noteTitle.trim() || !noteContent.trim()) return;
    setBusy("add-note"); setError("");
    try {
      const added = await callCapability<{ id: string }>("knowledge.notebook.source.add", {
        notebookId: detail.id, kind: "note", title: noteTitle.trim(), content: noteContent.trim(),
      });
      setNoteTitle(""); setNoteContent("");
      await loadDetail(detail.id);
      setSelectedSources(prev => new Set([...prev, added.id]));
      await refreshList(detail.id);
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(undefined); }
  }

  async function removeSource(sourceId: string) {
    if (!detail) return;
    setBusy("remove-source"); setError("");
    try {
      await callCapability("knowledge.notebook.source.remove", { notebookId: detail.id, sourceId });
      await loadDetail(detail.id);
      await refreshList(detail.id);
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(undefined); }
  }

  function toggleSource(id: string) {
    setSelectedSources(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  async function askQuestion(event: FormEvent) {
    event.preventDefault();
    if (!detail || !question.trim() || selectedSources.size === 0) return;
    const prompt = question.trim();
    setBusy("ask"); setError("");
    try {
      const result = await callCapability<NotebookAskResult>("knowledge.notebook.ask", {
        notebookId: detail.id,
        question: prompt,
        sourceIds: [...selectedSources],
      });
      setTurns(prev => [...prev, { id: String(Date.now()), question: prompt, result }]);
      setQuestion("");
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(undefined); }
  }

  async function generateBrief(kind: NotebookBriefKind) {
    if (!detail || selectedSources.size === 0) return;
    setBusy("brief"); setError("");
    try {
      await callCapability<NotebookBriefResult>("knowledge.notebook.brief", {
        notebookId: detail.id,
        kind,
        sourceIds: [...selectedSources],
      });
      await loadDetail(detail.id);
      await refreshList(detail.id);
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(undefined); }
  }

  const aiDisabled = !modelStatus.ready;

  return <div className="nb-shell">
    <aside className="nb-list-pane" aria-label={t("copilot.notebooks.heading")}>
      <h2>{t("copilot.notebooks.heading")}</h2>
      <form className="nb-create-form" onSubmit={createNotebook}>
        <input value={newTitle} maxLength={200} placeholder={t("copilot.notebooks.titlePlaceholder")}
          aria-label={t("copilot.notebooks.new")} onChange={e => setNewTitle(e.target.value)}/>
        <button type="submit" className="nb-btn" disabled={Boolean(busy) || !newTitle.trim()}>
          <Plus size={16}/>{t("copilot.notebooks.create")}
        </button>
      </form>
      {list.length === 0 ? <p className="nb-muted">{t("copilot.notebooks.empty")}</p> : (
        <ul className="nb-list">
          {list.map(nb => (
            <li key={nb.id} className={`nb-list-item${nb.id === activeId ? " active" : ""}`}>
              <button type="button" className="nb-select" onClick={() => setActiveId(nb.id)}>
                <strong>{nb.title}</strong>
                <small>{t("copilot.notebooks.counts", { sources: nb.sourceCount, notes: nb.noteCount })}</small>
              </button>
              <button type="button" className="cp-icon" aria-label={t("copilot.notebooks.delete")}
                disabled={Boolean(busy)} onClick={() => void deleteNotebook(nb.id)}><Trash2 size={16}/></button>
            </li>
          ))}
        </ul>
      )}
    </aside>

    <div className="nb-workspace">
      {error && <p className="nb-banner nb-banner-warn" role="alert">{error}</p>}
      {aiDisabled && modelStatus.reason && (
        <p className="nb-banner" role="status">{t("copilot.notebooks.modelUnavailable", { reason: modelStatus.reason })}</p>
      )}
      {!detail ? <p className="nb-muted">{t("copilot.notebooks.selectHint")}</p> : <>
        <form className="nb-edit-head" onSubmit={saveDetails}>
          <input className="nb-title-input" value={editTitle} maxLength={200} aria-label={t("copilot.notebooks.titlePlaceholder")}
            onChange={e => setEditTitle(e.target.value)}/>
          <input className="nb-desc-input" value={editDescription} maxLength={2000} placeholder={t("copilot.notebooks.descriptionPlaceholder")}
            aria-label={t("copilot.notebooks.descriptionPlaceholder")} onChange={e => setEditDescription(e.target.value)}/>
          <button type="submit" className="nb-btn nb-btn-tonal" disabled={Boolean(busy) || !editTitle.trim()}>{t("copilot.notebooks.save")}</button>
        </form>

        <div className="nb-grid">
          <section className="nb-card" aria-label={t("copilot.notebooks.sourcesHeading")}>
            <h3>{t("copilot.notebooks.sourcesHeading")}</h3>
            {detail.sources.length === 0 ? <p className="nb-muted">{t("copilot.notebooks.sourcesEmpty")}</p> : (
              <ul className="nb-sources-list">
                {detail.sources.map(src => (
                  <li key={src.id} className="nb-source-row">
                    <label>
                      <input type="checkbox" checked={selectedSources.has(src.id)} disabled={src.readable === false}
                        onChange={() => toggleSource(src.id)}/>
                      <span className="nb-source-title" title={src.title}>{src.title}</span>
                    </label>
                    <span className="nb-badge">{t(src.kind === "note" ? "copilot.notebooks.kindNote" : "copilot.notebooks.kindResource")}</span>
                    {src.readable === false && <span className="nb-badge nb-badge-warn">{t("copilot.notebooks.unavailable")}</span>}
                    <button type="button" className="cp-icon" aria-label={t("copilot.notebooks.removeSource")}
                      disabled={Boolean(busy)} onClick={() => void removeSource(src.id)}><X size={16}/></button>
                  </li>
                ))}
              </ul>
            )}

            <h3>{t("copilot.notebooks.addSource")}</h3>
            <div className="nb-add-tabs" role="tablist">
              <button type="button" role="tab" aria-selected={addTab === "workspace"} className={`nb-btn ${addTab === "workspace" ? "nb-btn-tonal" : "nb-btn-ghost"}`}
                onClick={() => setAddTab("workspace")}>{t("copilot.notebooks.tabWorkspace")}</button>
              <button type="button" role="tab" aria-selected={addTab === "note"} className={`nb-btn ${addTab === "note" ? "nb-btn-tonal" : "nb-btn-ghost"}`}
                onClick={() => setAddTab("note")}>{t("copilot.notebooks.tabNote")}</button>
            </div>

            {addTab === "workspace" ? (
              <form className="nb-add-form" onSubmit={searchWorkspace}>
                <input value={sourceQuery} placeholder={t("copilot.notebooks.searchPlaceholder")}
                  aria-label={t("copilot.notebooks.searchPlaceholder")} onChange={e => setSourceQuery(e.target.value)}/>
                <button type="submit" className="nb-btn nb-btn-tonal" disabled={Boolean(busy) || !sourceQuery.trim()}>
                  <Search size={16}/>{t("copilot.notebooks.searchAction")}
                </button>
                {sourceHits && (sourceHits.length === 0 ? <p className="nb-muted">{t("copilot.notebooks.searchNoResults")}</p> : (
                  <ul className="nb-search-hits">
                    {sourceHits.map(hit => (
                      <li key={hit.id} className="nb-search-hit">
                        <span title={hit.text}>{hit.text}</span>
                        <button type="button" className="nb-btn nb-btn-tonal" disabled={Boolean(busy)}
                          onClick={() => void addWorkspaceSource(hit)}>{t("copilot.notebooks.addAction")}</button>
                      </li>
                    ))}
                  </ul>
                ))}
              </form>
            ) : (
              <form className="nb-add-form" onSubmit={addNoteSource}>
                <input value={noteTitle} maxLength={200} placeholder={t("copilot.notebooks.noteTitle")}
                  aria-label={t("copilot.notebooks.noteTitle")} onChange={e => setNoteTitle(e.target.value)}/>
                <textarea rows={4} value={noteContent} placeholder={t("copilot.notebooks.noteContent")}
                  aria-label={t("copilot.notebooks.noteContent")} onChange={e => setNoteContent(e.target.value)}/>
                <button type="submit" className="nb-btn nb-btn-tonal" disabled={Boolean(busy) || !noteTitle.trim() || !noteContent.trim()}>
                  <Plus size={16}/>{t("copilot.notebooks.addNote")}
                </button>
              </form>
            )}
          </section>

          <div className="nb-main-col">
            <section className="nb-card" aria-label={t("copilot.notebooks.qaHeading")}>
              <h3>{t("copilot.notebooks.qaHeading")}</h3>
              {turns.length === 0 ? <p className="nb-muted">{t("copilot.notebooks.qaEmpty")}</p> : (
                <div className="nb-qa-thread">
                  {turns.map(turn => (
                    <article key={turn.id} className="nb-qa-turn">
                      <p className="nb-qa-q">{turn.question}</p>
                      {turn.result.excludedSources > 0 && (
                        <p className="nb-muted" role="status">{t("copilot.notebooks.excludedSources", { count: turn.result.excludedSources })}</p>
                      )}
                      {turn.result.found && turn.result.answer ? (
                        <>
                          <p className="nb-qa-a"><CitedText text={turn.result.answer} onSelect={setHighlightedCitation}/></p>
                          <CitationList citations={turn.result.citations} highlighted={highlightedCitation}/>
                        </>
                      ) : <p className="nb-muted">{t("copilot.notebooks.noAnswer")}</p>}
                    </article>
                  ))}
                </div>
              )}
              {busy === "ask" && <p className="nb-muted" role="status">{t("copilot.notebooks.asking")}</p>}
              <form className="nb-ask-form" onSubmit={askQuestion}>
                <input value={question} maxLength={2000} disabled={aiDisabled || Boolean(busy)}
                  placeholder={t("copilot.notebooks.questionPlaceholder")} aria-label={t("copilot.notebooks.questionPlaceholder")}
                  onChange={e => setQuestion(e.target.value)}/>
                <button type="submit" className="nb-btn" disabled={aiDisabled || Boolean(busy) || !question.trim() || selectedSources.size === 0}
                  title={aiDisabled ? modelStatus.reason : undefined}>
                  <Send size={16}/>{t("copilot.notebooks.ask")}
                </button>
              </form>
            </section>

            <section className="nb-card" aria-label={t("copilot.notebooks.briefHeading")}>
              <h3>{t("copilot.notebooks.briefHeading")}</h3>
              <div className="nb-brief-actions">
                {notebookBriefKinds.map(kind => (
                  <button key={kind} type="button" className="nb-btn nb-btn-tonal"
                    disabled={aiDisabled || Boolean(busy) || selectedSources.size === 0}
                    title={aiDisabled ? modelStatus.reason : undefined}
                    onClick={() => void generateBrief(kind)}>
                    {t(briefLabels[kind])}
                  </button>
                ))}
              </div>
              {busy === "brief" && <p className="nb-muted" role="status">{t("copilot.notebooks.briefGenerating")}</p>}
              {detail.notes.length === 0 ? <p className="nb-muted">{t("copilot.notebooks.notesEmpty")}</p> : (
                <div className="nb-notes-list">
                  {detail.notes.map(note => (
                    <article key={note.id} className="nb-note-card">
                      <div className="nb-note-head">
                        <span className="nb-badge">{note.kind in briefLabels ? t(briefLabels[note.kind as NotebookBriefKind]) : note.kind}</span>
                        <strong>{note.title}</strong>
                      </div>
                      <p className="nb-note-body"><CitedText text={note.content} onSelect={setHighlightedCitation}/></p>
                      <CitationList citations={note.citations} highlighted={highlightedCitation}/>
                    </article>
                  ))}
                </div>
              )}
            </section>
          </div>
        </div>
      </>}
    </div>
  </div>;
}
