import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Availability } from "@open-workspace/core/capability";
import { administers } from "@open-workspace/core/organization";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability, capabilityAvailability } from "@open-workspace/client-core/capabilities";
import { translate, useLocale, useT } from "@open-workspace/client-core/i18n";
import { can, type WorkspaceFile } from "@open-workspace/client-core/model";
import { ChevronLeft, ChevronRight, X } from "@open-workspace/client-core/ui/icons";
import type { ProofreadCategory } from "./doc-proofread-overlay";
import type { SheetSession } from "./sheet";
import type { SlideSession } from "./slide";
import "./pickers.css";

export interface PanelToggleControls {
  isOpen: () => boolean;
  open: () => void;
  close: () => void;
  subscribe: (listener: () => void) => () => void;
}

export interface SheetSpellingSuggestion {
  id: string;
  sheet: string;
  cell: string;
  category: ProofreadCategory;
  original: string;
  replacement: string;
  explanation: string;
}

interface SheetProofreadAnswer {
  applied: boolean;
  sheet: string;
  revision: number;
  changed: boolean;
  suggestions: SheetSpellingSuggestion[];
  notices?: string[];
}

export interface SlideSpellingSuggestion {
  id: string;
  slideId: string;
  slideNumber: number;
  elementId: string;
  category: ProofreadCategory;
  original: string;
  replacement: string;
  explanation: string;
}

interface SlideProofreadAnswer {
  applied: boolean;
  revision: number;
  changed: boolean;
  suggestions: SlideSpellingSuggestion[];
  notices?: string[];
}

interface GenericSuggestion {
  id: string;
  category: ProofreadCategory;
  original: string;
  replacement: string;
  explanation: string;
  location: string;
}

const SLIDE_NOTES_ID = "__notes__";
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

function OfficeSpellingBody<T extends GenericSuggestion>({
  titleKey,
  checkAvailability,
  file,
  controls,
  check,
  apply,
  focusSuggestion,
}: {
  titleKey: string;
  checkAvailability: (refresh: boolean) => Promise<Availability | undefined>;
  file: WorkspaceFile;
  controls: PanelToggleControls;
  check: (focus: string) => Promise<{ revision: number; suggestions: T[] }>;
  apply: (items: T[], revision: number | undefined) => Promise<{ revision: number }>;
  focusSuggestion: (item: T) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const who = useSession();
  const isAdmin = Boolean(who?.principal?.scopes.includes("admin") || administers(who?.principal?.workspace?.role));

  const [availability, setAvailability] = useState<Availability>();
  const [checkCount, setCheckCount] = useState(0);
  const [focus, setFocus] = useState("");
  const [revision, setRevision] = useState<number>();
  const [suggestions, setSuggestions] = useState<T[]>([]);
  const [checkedOnce, setCheckedOnce] = useState(false);
  const [activeId, setActiveId] = useState<string>();
  const [busy, setBusy] = useState<"checking" | "applying">();
  const [error, setError] = useState("");
  const [appliedCount, setAppliedCount] = useState(0);
  const autoChecked = useRef(false);

  const editable = can(file, "canEdit");
  const ready = availability?.state === "ready" && editable && !file.protected;

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      const offered = await checkAvailability(checkCount > 0).catch(() => {
        throw new Error(translate("office.proofread.catalogError", locale));
      });
      if (!controller.signal.aborted) setAvailability(offered ?? { state: "not_enabled" });
    })().catch((cause: unknown) => {
      if (!controller.signal.aborted) setAvailability({ state: "unavailable", reason: messageOf(cause) });
    });
    return () => controller.abort();
  }, [checkAvailability, locale, checkCount]);

  const runCheck = useCallback(async () => {
    if (!ready || busy) return;
    setBusy("checking");
    setError("");
    try {
      const answer = await check(focus.trim());
      setRevision(answer.revision);
      setSuggestions(answer.suggestions);
      setActiveId(answer.suggestions[0]?.id);
      setCheckedOnce(true);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(undefined);
    }
  }, [ready, busy, check, focus]);

  useEffect(() => {
    if (ready && !autoChecked.current) {
      autoChecked.current = true;
      void runCheck();
    }
  }, [ready, runCheck]);

  const activeIndex = useMemo(() => {
    if (!suggestions.length) return -1;
    const idx = activeId ? suggestions.findIndex((item) => item.id === activeId) : 0;
    return idx >= 0 ? idx : 0;
  }, [suggestions, activeId]);

  const activeItem = activeIndex >= 0 ? suggestions[activeIndex] : undefined;

  useEffect(() => {
    if (activeItem) focusSuggestion(activeItem);
  }, [activeItem, focusSuggestion]);

  function step(delta: number) {
    if (!suggestions.length) return;
    const next = (activeIndex + delta + suggestions.length) % suggestions.length;
    setActiveId(suggestions[next].id);
  }

  function ignoreItem(id: string) {
    setSuggestions((prev) => {
      const idx = prev.findIndex((item) => item.id === id);
      const next = prev.filter((item) => item.id !== id);
      setActiveId(next[Math.min(idx, next.length - 1)]?.id);
      return next;
    });
  }

  async function acceptItems(items: T[]) {
    if (!items.length || busy) return;
    setBusy("applying");
    setError("");
    try {
      const answer = await apply(items, revision);
      setRevision(answer.revision);
      const acceptedIds = new Set(items.map((item) => item.id));
      setAppliedCount((n) => n + items.length);
      setSuggestions((prev) => {
        const idx = prev.findIndex((item) => acceptedIds.has(item.id));
        const remaining = prev.filter((item) => !acceptedIds.has(item.id));
        setActiveId(remaining[Math.min(Math.max(0, idx), remaining.length - 1)]?.id);
        return remaining;
      });
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(undefined);
    }
  }

  const showAdminLink = isAdmin && (availability?.state === "not_enabled" || availability?.state === "not_configured");

  return <aside
    className="office-proofread-panel"
    role="region"
    aria-label={t(titleKey)}
    data-testid="office-proofread-panel"
  >
    <div className="office-proofread-head">
      <div className="office-proofread-title-wrap">
        <h2>{t(titleKey)}</h2>
        {suggestions.length > 0 && (
          <span className="office-proofread-counter" data-testid="proofread-counter">
            {t("office.proofread.counter", { current: activeIndex + 1, total: suggestions.length })}
          </span>
        )}
      </div>
      <div className="office-proofread-head-actions">
        {suggestions.length > 1 && <>
          <button type="button" className="office-proofread-icon-btn" aria-label={t("office.proofread.previous")} onClick={() => step(-1)}>
            <ChevronLeft size={18}/>
          </button>
          <button type="button" className="office-proofread-icon-btn" aria-label={t("office.proofread.next")} onClick={() => step(1)}>
            <ChevronRight size={18}/>
          </button>
        </>}
        <button type="button" className="office-proofread-icon-btn" aria-label={t("workspace.close")} onClick={() => { if (!busy) controls.close(); }}>
          <X size={18}/>
        </button>
      </div>
    </div>

    <div className="office-proofread-body">
      <form className="office-proofread-focus" onSubmit={(event) => { event.preventDefault(); void runCheck(); }}>
        <input
          type="text"
          value={focus}
          maxLength={1000}
          disabled={Boolean(busy) || !ready}
          aria-label={t("office.proofread.focus")}
          placeholder={t("office.proofread.focusExample")}
          onChange={(event) => setFocus(event.target.value)}
        />
        <button type="submit" className="secondary" disabled={!ready || Boolean(busy)}>
          {t(checkedOnce ? "office.proofread.recheck" : "office.proofread.check")}
        </button>
      </form>

      {!editable && <p className="office-tools-note" role="status">{t("workspace.askForAccess")}</p>}
      {editable && file.protected && <p className="office-tools-note" role="status">{t("office.proofread.protected")}</p>}
      {editable && !file.protected && availability && !ready && <div className="office-tools-note" role="status">
        <span>{availability.reason ?? t("office.proofread.unavailable")}</span>
        {showAdminLink && <>
          {" "}
          <a className="office-tools-link" href="#/admin/models" onClick={() => controls.close()}>{t("office.tools.openModelsAdmin")}</a>
        </>}
        <div className="office-proofread-recheck-row">
          <button type="button" className="secondary" onClick={() => setCheckCount((n) => n + 1)}>
            {t("office.translation.check")}
          </button>
        </div>
      </div>}

      {busy && <p className="office-tools-note" role="status">{t(busy === "applying" ? "office.proofread.applying" : "office.proofread.checking")}</p>}
      {error && <p className="error" role="alert">{error}</p>}

      {checkedOnce && !busy && suggestions.length === 0 && (
        <p className="office-tools-note" role="status">
          {t(appliedCount > 0 ? "office.proofread.allResolved" : "office.proofread.noIssues")}
        </p>
      )}

      {activeItem && <div
        className={`office-proofread-active ${activeItem.category === "spelling" ? "is-spelling" : "is-grammar"}`}
        data-testid="proofread-active-card"
      >
        <div className="office-proofread-meta">
          <span className={`office-tools-badge ${activeItem.category === "spelling" ? "is-spelling" : "is-grammar"}`}>
            {t(`office.proofread.category.${activeItem.category}`)}
          </span>
          <span className="office-proofread-location">{activeItem.location}</span>
        </div>
        <p className="office-tools-diff">
          <del>{activeItem.original}</del> → <ins>{activeItem.replacement}</ins>
        </p>
        {activeItem.explanation && <p className="office-tools-explain">{activeItem.explanation}</p>}
        <div className="office-proofread-card-actions">
          <button type="button" className="primary" disabled={Boolean(busy)} onClick={() => void acceptItems([activeItem])}>
            {t("office.proofread.accept")}
          </button>
          <button type="button" className="text-button" disabled={Boolean(busy)} onClick={() => ignoreItem(activeItem.id)}>
            {t("office.proofread.ignore")}
          </button>
        </div>
      </div>}

      {suggestions.length > 1 && <ul className="office-proofread-list" aria-label={t("office.proofread.suggestions")}>
        {suggestions.map((item) => (
          <li key={item.id}>
            <button
              type="button"
              className={`office-proofread-item ${item.id === activeItem?.id ? "is-active" : ""}`}
              onClick={() => setActiveId(item.id)}
            >
              <span className={`office-proofread-dot ${item.category === "spelling" ? "is-spelling" : "is-grammar"}`} aria-hidden/>
              <span className="office-proofread-location">{item.location}</span>
              <span className="office-proofread-item-text">
                <del>{item.original}</del> → <strong>{item.replacement}</strong>
              </span>
            </button>
          </li>
        ))}
      </ul>}
    </div>

    {suggestions.length > 1 && <div className="office-proofread-foot">
      <button type="button" className="secondary" disabled={Boolean(busy)} onClick={() => void acceptItems(suggestions)}>
        {t("office.proofread.acceptAll")}
      </button>
    </div>}
  </aside>;
}

/** Non-modal right-side Spelling review panel for Google Sheets-style cell-by-cell proofreading. */
export function SheetSpellingPanel({ file, flush, session, controls }: {
  file: WorkspaceFile;
  flush: () => Promise<void>;
  session: SheetSession;
  controls: PanelToggleControls;
}) {
  const open = useSyncExternalStore(controls.subscribe, controls.isOpen, controls.isOpen);
  const checkedSheetRef = useRef<string | undefined>(undefined);

  const check = useCallback(async (focus: string) => {
    await flush();
    const activeSheet = session.workbook.getActiveSheet().getSheetName();
    checkedSheetRef.current = activeSheet;
    const answer = await callCapability<SheetProofreadAnswer>("office.sheet.proofread", {
      id: file.id,
      sheet: activeSheet,
      apply: false,
      ...(focus ? { focus } : {}),
    });
    checkedSheetRef.current = answer.sheet;
    return {
      revision: answer.revision,
      suggestions: answer.suggestions.map((item) => ({ ...item, location: item.cell })),
    };
  }, [file.id, flush, session]);

  const apply = useCallback(async (items: (SheetSpellingSuggestion & { location: string })[], revision: number | undefined) => {
    await flush();
    const answer = await callCapability<SheetProofreadAnswer>("office.sheet.proofread", {
      id: file.id,
      ...(checkedSheetRef.current ? { sheet: checkedSheetRef.current } : {}),
      ...(revision !== undefined ? { expectedRevision: revision } : {}),
      apply: true,
      accepted: items.map(({ sheet, cell, original, replacement }) => ({ sheet, cell, original, replacement })),
    });
    return { revision: answer.revision };
  }, [file.id, flush]);

  const focusSuggestion = useCallback((item: SheetSpellingSuggestion & { location: string }) => {
    const target = session.workbook.getSheetByName(item.sheet) ?? session.workbook.getActiveSheet();
    if (!target || target.isSheetHidden()) return;
    session.workbook.setActiveSheet(target);
    try {
      const range = target.getRange(item.cell);
      range.activate();
      target.scrollToCell(range.getRow(), range.getColumn(), 0);
    } catch {
      // Cell coordinate unavailable if sheet dimensions changed.
    }
  }, [session]);

  const checkSheetAvailability = useCallback((refresh: boolean) => capabilityAvailability("office.sheet.proofread", { refresh }), []);

  if (!open) return null;
  return <OfficeSpellingBody
    titleKey="office.proofread.sheetTitle"
    checkAvailability={checkSheetAvailability}
    file={file}
    controls={controls}
    check={check}
    apply={apply}
    focusSuggestion={focusSuggestion}
  />;
}

/** Non-modal right-side Spelling review panel for Slides text elements and speaker notes. */
export function SlideSpellingPanel({ file, flush, session, controls }: {
  file: WorkspaceFile;
  flush: () => Promise<void>;
  session: SlideSession;
  controls: PanelToggleControls;
}) {
  const t = useT();
  const open = useSyncExternalStore(controls.subscribe, controls.isOpen, controls.isOpen);

  const check = useCallback(async (focus: string) => {
    await flush();
    const answer = await callCapability<SlideProofreadAnswer>("office.slide.proofread", {
      id: file.id,
      apply: false,
      ...(focus ? { focus } : {}),
    });
    return {
      revision: answer.revision,
      suggestions: answer.suggestions.map((item) => ({
        ...item,
        location: item.elementId === SLIDE_NOTES_ID
          ? `${t("office.proofread.slideNumber", { number: item.slideNumber })} · ${t("office.proofread.speakerNotes")}`
          : t("office.proofread.slideNumber", { number: item.slideNumber }),
      })),
    };
  }, [file.id, flush, t]);

  const apply = useCallback(async (items: (SlideSpellingSuggestion & { location: string })[], revision: number | undefined) => {
    await flush();
    const answer = await callCapability<SlideProofreadAnswer>("office.slide.proofread", {
      id: file.id,
      ...(revision !== undefined ? { expectedRevision: revision } : {}),
      apply: true,
      accepted: items.map(({ slideId, elementId, original, replacement }) => ({ slideId, elementId, original, replacement })),
    });
    return { revision: answer.revision };
  }, [file.id, flush]);

  const focusSuggestion = useCallback((item: SlideSpellingSuggestion & { location: string }) => {
    session.focusSlideElement(item.slideId, item.elementId === SLIDE_NOTES_ID ? undefined : item.elementId);
  }, [session]);

  const checkSlideAvailability = useCallback((refresh: boolean) => capabilityAvailability("office.slide.proofread", { refresh }), []);

  if (!open) return null;
  return <OfficeSpellingBody
    titleKey="office.proofread.slideTitle"
    checkAvailability={checkSlideAvailability}
    file={file}
    controls={controls}
    check={check}
    apply={apply}
    focusSuggestion={focusSuggestion}
  />;
}
