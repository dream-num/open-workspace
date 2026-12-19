import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { useCallback, useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import type {
  BitemporalFact,
  ConflictListResult,
  ConflictResolveResult,
  KnowledgeConflict,
} from "@open-workspace/core/knowledge";

type ConflictFilter = "open" | "resolved" | "all";

function formatDate(ms: number | null | undefined, openLabel: string): string {
  if (ms === null || ms === undefined) return openLabel;
  try {
    return new Date(ms).toISOString().slice(0, 10);
  } catch {
    return String(ms);
  }
}

function formatDateTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  try {
    return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + "Z";
  } catch {
    return String(ms);
  }
}

function factDisplayValue(fact: BitemporalFact): string {
  if (fact.value !== undefined && fact.value !== "") return fact.value;
  if (fact.valueJson !== undefined) return JSON.stringify(fact.valueJson);
  if (fact.objectId) return fact.objectId;
  return "—";
}

/**
 * GM3 review queue for overlapping bitemporal knowledge conflicts (BP68 U.5).
 * Displays only candidate facts backed by sources the signed-in reviewer may currently read,
 * and resolves conflicts without overwriting historical record-time versions.
 */
export default function KnowledgeConflicts({ workspace }: { workspace: string }) {
  const t = useT();
  const [filter, setFilter] = useState<ConflictFilter>("open");
  const [conflicts, setConflicts] = useState<KnowledgeConflict[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState("");
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async (status: ConflictFilter) => {
    setLoading(true);
    setFailure("");
    try {
      const res = await callCapability<ConflictListResult>("knowledge.conflict.list", { status, limit: 100 });
      setConflicts(res.conflicts ?? []);
    } catch (err) {
      setFailure(errorText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(filter);
  }, [workspace, filter, load]);

  async function resolve(conflict: KnowledgeConflict, winningFactId: string) {
    setBusyId(conflict.id);
    setFailure("");
    setNotice("");
    try {
      const note = notes[conflict.id]?.trim();
      await callCapability<ConflictResolveResult>("knowledge.conflict.resolve", {
        id: conflict.id,
        winningFactId,
        ...(note ? { note } : {}),
      });
      setNotice(t("admin.conflicts.resolvedNotice", { predicate: conflict.predicate }));
      setNotes((prev) => {
        const next = { ...prev };
        delete next[conflict.id];
        return next;
      });
      await load(filter);
    } catch (err) {
      setFailure(errorText(err));
    } finally {
      setBusyId("");
    }
  }

  const openEnded = t("admin.conflicts.openEnded");

  return (
    <section className="ad-section ad-conflicts" aria-label={t("admin.conflicts.title")}>
      <div className="ad-onto-head">
        <div>
          <h2>{t("admin.conflicts.title")}</h2>
          <p className="ad-lead">{t("admin.conflicts.lead")}</p>
        </div>
        <div className="ad-conflicts-controls">
          <div className="ad-family-tabs" role="tablist" aria-label={t("admin.conflicts.filter")}>
            {(["open", "resolved", "all"] as const).map((status) => (
              <button
                key={status}
                type="button"
                role="tab"
                aria-selected={filter === status}
                className={`ad-family-tab${filter === status ? " active" : ""}`}
                onClick={() => setFilter(status)}
              >
                {t(`admin.conflicts.status.${status}`)}
              </button>
            ))}
          </div>
          <button type="button" className="ad-button" disabled={loading} onClick={() => void load(filter)}>
            {t("admin.conflicts.refresh")}
          </button>
        </div>
      </div>

      {failure && <p role="alert" className="ad-error">{failure}</p>}
      {notice && <p role="status" className="ad-conflicts-notice">{notice}</p>}

      {loading ? (
        <LoadingBar label={t("admin.conflicts.loading")}/>
      ) : conflicts.length === 0 ? (
        <div className="ad-card">
          <p role="status">{t("admin.conflicts.empty")}</p>
        </div>
      ) : (
        <div className="ad-conflicts-list">
          {conflicts.map((conflict) => {
            const isOpen = conflict.status === "open";
            const busy = busyId === conflict.id;
            return (
              <article key={conflict.id} className="ad-card ad-conflict-card" data-conflict-id={conflict.id} data-conflict-status={conflict.status}>
                <header className="ad-conflict-head">
                  <div>
                    <h3>{conflict.entityType} · {conflict.predicate}</h3>
                    <div className="ad-code">{conflict.factKey}</div>
                  </div>
                  <span className={`ad-conflict-badge ${isOpen ? "is-open" : "is-resolved"}`}>
                    {t(isOpen ? "admin.conflicts.status.open" : "admin.conflicts.status.resolved")}
                  </span>
                </header>

                <dl className="ad-detail-list ad-conflict-meta">
                  <dt>{t("admin.conflicts.overlap")}</dt>
                  <dd>{formatDate(conflict.overlapStart, openEnded)} → {formatDate(conflict.overlapEnd, openEnded)}</dd>
                  {conflict.assignedToOwnerId && <>
                    <dt>{t("admin.conflicts.owner")}</dt>
                    <dd><PersonChip id={conflict.assignedToOwnerId} size={22}/></dd>
                  </>}
                  {conflict.resolvedAt !== undefined && <>
                    <dt>{t("admin.conflicts.resolvedAt")}</dt>
                    <dd>{formatDateTime(conflict.resolvedAt)}{conflict.resolvedBy ? ` · ${conflict.resolvedBy}` : ""}</dd>
                  </>}
                  {conflict.resolutionNote && <>
                    <dt>{t("admin.conflicts.note")}</dt>
                    <dd>{conflict.resolutionNote}</dd>
                  </>}
                </dl>

                <div className="ad-conflicts-grid">
                  {conflict.facts.map((fact) => {
                    const isWinner = conflict.resolvedWinningFactId === fact.id;
                    const primarySource = fact.sources[0];
                    return (
                      <div key={fact.id} className={`ad-conflict-candidate${isWinner ? " is-winner" : ""}`} data-fact-id={fact.id}>
                        <div className="ad-conflict-value">
                          <strong>{factDisplayValue(fact)}</strong>
                          {isWinner && <span className="ad-conflict-badge is-resolved">{t("admin.conflicts.winner")}</span>}
                        </div>
                        <div className="ad-conflict-details">
                          <span>{t("admin.conflicts.validRange", { from: formatDate(fact.validFrom, openEnded), to: formatDate(fact.validTo, openEnded) })}</span>
                          <span>{t("admin.conflicts.recordedAt", { at: formatDateTime(fact.recordedAt) })}</span>
                          <span>
                            {fact.extracted
                              ? t("admin.conflicts.extracted", { confidence: fact.confidence !== undefined ? `${Math.round(fact.confidence * 100)}%` : "—" })
                              : t("admin.conflicts.declared")}
                          </span>
                          {primarySource && (
                            <span className="ad-code">
                              {t("admin.conflicts.source", { source: `${primarySource.resource.type}:${primarySource.resource.id}` })}
                            </span>
                          )}
                        </div>
                        {isOpen && fact.supersededAt === null && (
                          <div className="ad-conflict-candidate-actions">
                            <button
                              type="button"
                              className="ad-button ad-button-primary"
                              disabled={busy}
                              onClick={() => void resolve(conflict, fact.id)}
                            >
                              {t("admin.conflicts.acceptValue")}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {isOpen && (
                  <div className="ad-conflict-note-row">
                    <label className="ad-field">
                      {t("admin.conflicts.noteInput")}
                      <input
                        className="ad-input"
                        type="text"
                        maxLength={500}
                        value={notes[conflict.id] ?? ""}
                        disabled={busy}
                        placeholder={t("admin.conflicts.notePlaceholder")}
                        onChange={(e) => setNotes((prev) => ({ ...prev, [conflict.id]: e.target.value }))}
                      />
                    </label>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
