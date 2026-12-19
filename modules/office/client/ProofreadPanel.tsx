import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Availability } from "@open-workspace/core/capability";
import { administers } from "@open-workspace/core/organization";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability, capabilityAvailability } from "@open-workspace/client-core/capabilities";
import { translate, useLocale, useT } from "@open-workspace/client-core/i18n";
import { can, type WorkspaceFile } from "@open-workspace/client-core/model";
import { ChevronLeft, ChevronRight, X } from "@open-workspace/client-core/ui/icons";
import {
  type DocProofreadRenderer,
  type ProofreadCategory,
  type ProofreadDecorationItem,
} from "./doc-proofread-overlay";
import "./pickers.css";

export interface ProofreadSuggestion {
  id: string;
  category: ProofreadCategory;
  original: string;
  replacement: string;
  explanation: string;
}

interface ProofreadAnswer {
  applied: boolean;
  revision: number;
  changed: boolean;
  suggestions: ProofreadSuggestion[];
  correctedText: string;
  notices?: string[];
}

export interface ProofreadControls {
  isOpen: () => boolean;
  open: () => void;
  close: () => void;
  subscribe: (listener: () => void) => () => void;
  renderer: DocProofreadRenderer;
}

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * Non-modal Google Docs-style right-side Spelling & grammar review panel:
 * - Draws live red (spelling) and blue (grammar/punctuation/clarity) wavy underlines on the Univer Docs canvas
 * - Highlights and scrolls to the currently focused issue without blocking document interaction
 * - Supports stepping through issues, accepting or ignoring individually, or accepting all remaining corrections.
 */
export function DocProofreadPanel({ file, flush, controls }: {
  file: WorkspaceFile;
  flush: () => Promise<void>;
  controls: ProofreadControls;
}) {
  const open = useSyncExternalStore(controls.subscribe, controls.isOpen, controls.isOpen);
  if (!open) return null;
  return <DocProofreadPanelBody file={file} flush={flush} controls={controls}/>;
}

function DocProofreadPanelBody({ file, flush, controls }: {
  file: WorkspaceFile;
  flush: () => Promise<void>;
  controls: ProofreadControls;
}) {
  const t = useT();
  const locale = useLocale();
  const who = useSession();
  const isAdmin = Boolean(who?.principal?.scopes.includes("admin") || administers(who?.principal?.workspace?.role));

  const [availability, setAvailability] = useState<Availability>();
  const [checkCount, setCheckCount] = useState(0);
  const [focus, setFocus] = useState("");
  const [revision, setRevision] = useState<number>();
  const [suggestions, setSuggestions] = useState<ProofreadSuggestion[]>([]);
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
      const offered = await capabilityAvailability("office.doc.proofread", { refresh: checkCount > 0 }).catch(() => {
        throw new Error(translate("office.proofread.catalogError", locale));
      });
      if (!controller.signal.aborted) setAvailability(offered ?? { state: "not_enabled" });
    })().catch((cause: unknown) => {
      if (!controller.signal.aborted) setAvailability({ state: "unavailable", reason: messageOf(cause) });
    });
    return () => controller.abort();
  }, [locale, checkCount]);

  // Always clear canvas wavy underlines when the panel closes or unmounts.
  useEffect(() => () => { controls.renderer.clear(); }, [controls]);

  const runCheck = useCallback(async () => {
    if (!ready || busy) return;
    setBusy("checking");
    setError("");
    try {
      await flush();
      const answer = await callCapability<ProofreadAnswer>("office.doc.proofread", {
        id: file.id,
        apply: false,
        ...(focus.trim() ? { focus: focus.trim() } : {}),
      });
      setRevision(answer.revision);
      setSuggestions(answer.suggestions);
      setActiveId(answer.suggestions[0]?.id);
      setCheckedOnce(true);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(undefined);
    }
  }, [ready, busy, flush, file.id, focus]);

  // Automatically start proofreading when the panel opens and the capability is ready.
  useEffect(() => {
    if (ready && !autoChecked.current) {
      autoChecked.current = true;
      void runCheck();
    }
  }, [ready, runCheck]);

  // Paint live red/blue wavy underlines on canvas; renderer re-locates offsets on every doc mutation.
  const decorations = useMemo<ProofreadDecorationItem[]>(() => suggestions.map(({ id, category, original }) => ({
    id, category, original,
  })), [suggestions]);

  const activeIndex = useMemo(() => {
    if (!suggestions.length) return -1;
    const idx = activeId ? suggestions.findIndex((item) => item.id === activeId) : 0;
    return idx >= 0 ? idx : 0;
  }, [suggestions, activeId]);

  const activeItem = activeIndex >= 0 ? suggestions[activeIndex] : undefined;

  useEffect(() => {
    controls.renderer.render(decorations, activeItem?.id);
  }, [controls, decorations, activeItem?.id]);

  useEffect(() => {
    if (activeItem) controls.renderer.scrollToItem(activeItem.id);
  }, [controls, activeItem?.id]);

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

  async function acceptItems(items: ProofreadSuggestion[]) {
    if (!items.length || busy) return;
    setBusy("applying");
    setError("");
    try {
      await flush();
      const answer = await callCapability<ProofreadAnswer>("office.doc.proofread", {
        id: file.id,
        ...(revision !== undefined ? { expectedRevision: revision } : {}),
        apply: true,
        accepted: items.map(({ original, replacement }) => ({ original, replacement })),
      });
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
    aria-label={t("office.proofread.title")}
    data-testid="office-proofread-panel"
  >
    <div className="office-proofread-head">
      <div className="office-proofread-title-wrap">
        <h2>{t("office.proofread.title")}</h2>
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
