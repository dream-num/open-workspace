import { AgentEntryMark } from "./AgentEntryMark";
import { displayDate } from "./model";
import { useCallback, useEffect, useState } from "react";
import { DEFAULT_WORKSPACE } from "@open-workspace/core/context";
import { ATTENTION_LIVE_EVENTS, safeAttentionHref, type AttentionAction, type AttentionHistoryEntry, type AttentionItemView } from "@open-workspace/core/attention";
import { pendingChangeCapabilities } from "@open-workspace/core/pending-changes";
import { useSession } from "./account";
import { attentionDefaultText, attentionSource, attentionText, closeAttentionDetail, findAttentionDetailRenderer, notifyAttentionChanged, showAttentionSnackbar } from "./attention";
import { callCapability } from "./capabilities";
import { useLocale, useT } from "./i18n";
import { useLiveEvents } from "./live";
import { PeoplePicker } from "./people/PeoplePicker";
import { errorText } from "./shell";
import { askSecretary, providerId } from "./surface";
import { composing } from "./text";
import { LoadingBar } from "./ui/LoadingBar";
import { Clock3, ExternalLink, History, TriangleAlert, X } from "./ui/icons";

/*
 * Part K.5: Shared Attention Detail Panel sliding in from the right without leaving
 * the current page. Renders all 8 sections (conclusion + priority reason, secretary
 * account + computed facts + contributed app content, evidence & checks, effect &
 * deadline & undo warning, trigger provenance, full actions, 2nd-level links, and
 * immutable item history).
 */

const LIVE_EVENTS = [...ATTENTION_LIVE_EVENTS];

interface DetailPayload {
  item: AttentionItemView;
  history: AttentionHistoryEntry[];
}

export default function AttentionDetailPanel({ id }: { id: string }) {
  const t = useT();
  const locale = useLocale();
  const who = useSession();
  const [data, setData] = useState<DetailPayload>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [askNote, setAskNote] = useState("");
  const [showAskBox, setShowAskBox] = useState(false);
  const [showHandoverBox, setShowHandoverBox] = useState(false);
  const [delegateUserId, setDelegateUserId] = useState("");
  const [delegateUserName, setDelegateUserName] = useState("");
  const [handoverNote, setHandoverNote] = useState("");
  const [showSnoozeChoices, setShowSnoozeChoices] = useState(false);

  const load = useCallback(async (markOpened: boolean) => {
    setError("");
    try {
      if (markOpened) {
        await callCapability("notifications.attention.open", { id }).catch(() => undefined);
        notifyAttentionChanged();
      }
      const res = await callCapability<DetailPayload>("notifications.attention.get", { id });
      setData(res);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    setLoading(true);
    setShowAskBox(false);
    setShowHandoverBox(false);
    setShowSnoozeChoices(false);
    void load(true);
  }, [load]);

  useLiveEvents(LIVE_EVENTS, (event) => {
    const itemId = (event.data as { itemId?: string } | undefined)?.itemId;
    if (!itemId || itemId === id) void load(false);
  });

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !composing(event)) closeAttentionDetail();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const formatTime = (at: number) => displayDate(at, locale, { dateStyle: "medium", timeStyle: "short" });

  async function runAction(action: AttentionAction) {
    setBusy(action.id);
    setError("");
    try {
      const res = await callCapability<{ item: AttentionItemView }>("notifications.attention.act", {
        id,
        actionId: action.id,
        via: "panel",
      });
      setData((prev) => prev ? { ...prev, item: res.item } : prev);
      notifyAttentionChanged();
      const undoTodo = res.item.canUndo && action.capability === "todos.item.complete" && typeof action.input?.item === "string";
      const undoPending = res.item.canUndo && action.capability === pendingChangeCapabilities.confirm && typeof action.input?.id === "string";
      showAttentionSnackbar({
        text: t("workspace.attention.actionDone", { action: attentionDefaultText(t, action.label) }),
        ...(undoTodo
          ? {
            undoLabel: t("workspace.attention.undo"),
            onUndo: async () => {
              await callCapability("todos.item.reopen", { item: action.input!.item });
              notifyAttentionChanged();
            },
          }
          : undoPending
            ? {
              undoLabel: t("workspace.attention.undo"),
              onUndo: async () => {
                await callCapability(pendingChangeCapabilities.undo, { id: action.input!.id, kind: "pending_change" });
                notifyAttentionChanged();
              },
            }
            : {}),
      });
      closeAttentionDetail();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy("");
    }
  }

  async function runAskChanges() {
    if (!askNote.trim()) return;
    setBusy("ask_changes");
    setError("");
    try {
      await callCapability("notifications.attention.act", {
        id,
        actionId: "ask_changes",
        via: "panel",
        note: askNote.trim(),
      });
      notifyAttentionChanged();
      showAttentionSnackbar({ text: t("workspace.attention.changesRequested") });
      closeAttentionDetail();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy("");
    }
  }

  async function runHandOver() {
    if (!delegateUserId.trim()) return;
    setBusy("hand_over");
    setError("");
    try {
      await callCapability("notifications.attention.act", {
        id,
        actionId: "hand_over",
        via: "panel",
        delegateUserId: delegateUserId.trim(),
        ...(handoverNote.trim() ? { note: handoverNote.trim() } : {}),
      });
      notifyAttentionChanged();
      showAttentionSnackbar({ text: t("workspace.attention.handedOver") });
      closeAttentionDetail();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy("");
    }
  }

  async function runSnooze(minutes: number) {
    setBusy("snooze");
    setError("");
    try {
      await callCapability("notifications.attention.snooze", {
        id,
        until: Date.now() + minutes * 60_000,
      });
      notifyAttentionChanged();
      showAttentionSnackbar({ text: t("workspace.attention.snoozed") });
      closeAttentionDetail();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy("");
    }
  }

  async function runDismiss() {
    setBusy("dismiss");
    setError("");
    try {
      await callCapability("notifications.attention.dismiss", { id });
      notifyAttentionChanged();
      showAttentionSnackbar({ text: t("workspace.attention.dismissed") });
      closeAttentionDetail();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy("");
    }
  }

  function historyLabel(event: string) {
    const key = `workspace.attention.historyEvent.${event}`;
    const text = t(key);
    return text === key ? event : text;
  }

  const item = data?.item;
  const history = data?.history ?? [];
  const contributed = item ? findAttentionDetailRenderer(item)?.(item) : undefined;
  const levelClass = item ? `at-badge at-badge-${item.level.toLowerCase()}` : "at-badge";
  const isOpenTodo = item ? (item.state === "new" || item.state === "presented" || item.state === "seen" || item.state === "snoozed") : false;

  const title = item ? attentionText(t, item, item.title) : t("workspace.attention.detailsTitle");
  return <aside
    className="at-drawer"
    role="dialog"
    aria-modal="false"
    aria-label={title}
    data-testid="attention-detail-panel"
    data-item-id={id}
  >
    <header className="at-drawer-head">
      <div className="at-actions">
        {item && <span className={levelClass}>{item.level}</span>}
        {item?.onBehalfOfUserName && <span className="at-badge">{t("workspace.attention.onBehalfOf", { name: item.onBehalfOfUserName })}</span>}
      </div>
      <button type="button" className="at-drawer-close" aria-label={t("workspace.close")} title={t("workspace.close")} onClick={closeAttentionDetail}>
        <X size={20}/>
      </button>
    </header>

    {loading && <LoadingBar label={t("workspace.attention.loading")}/>}
    <div className="at-drawer-body">
      {error && <p className="at-warn" role="alert">{error}</p>}

      {item && <>
        {/* 1. Conclusion + priority reason */}
        <section className="at-section" aria-label={t("workspace.attention.sectionConclusion")}>
          <h2>{title}</h2>
          {item.body && <p>{attentionText(t, item, item.body)}</p>}
          {item.levelReason && <p className="at-note">{t("workspace.attention.levelReason", { reason: attentionText(t, item, item.levelReason) })}</p>}
          <p className="at-note">
            <span>{attentionSource(t, item)}</span> · {t(`workspace.attention.state.${item.state}`)}
            {item.decidedVia && <> · {t(`workspace.attention.via.${item.decidedVia}`)}</>}
          </p>
        </section>

        {/* 2. Secretary's account + computed facts + contributed app content */}
        {(item.account || item.facts || contributed) && <section className="at-section" aria-label={t("workspace.attention.sectionAccount")}>
          <h3>{t("workspace.attention.sectionAccount")}</h3>
          {item.account && item.account !== item.body && <p>{attentionText(t, item, item.account)}</p>}
          {item.facts && <dl className="at-facts">
            <div><dt>{t("workspace.attention.factKind")}</dt><dd>{t(`workspace.attention.factType.${item.facts.kind}`)}</dd></div>
            {item.facts.summaryLines.length > 0 && <div><dt>{t("workspace.attention.factSummary")}</dt><dd>{item.facts.summaryLines.map((line) => attentionDefaultText(t, line)).join(" · ")}</dd></div>}
            {typeof item.facts.cellsRemoved === "number" && item.facts.cellsRemoved > 0 && (
              <div><dt>{t("workspace.attention.factCellsDeleted")}</dt><dd>{item.facts.cellsRemoved}</dd></div>
            )}
            {typeof item.facts.paragraphsRemoved === "number" && item.facts.paragraphsRemoved > 0 && (
              <div><dt>{t("workspace.attention.factParagraphsDeleted")}</dt><dd>{item.facts.paragraphsRemoved}</dd></div>
            )}
            {item.facts.reachesExternal && <div><dt>{t("workspace.attention.factExternal")}</dt><dd>{t("workspace.attention.yes")}</dd></div>}
            {item.facts.outsideRecipients && item.facts.outsideRecipients.length > 0 && (
              <div><dt>{t("workspace.attention.factOutsideRecipients")}</dt><dd>{item.facts.outsideRecipients.join(", ")}</dd></div>
            )}
          </dl>}
          {contributed}
        </section>}

        {/* 3. Evidence & checks */}
        {item.evidence.length > 0 && <section className="at-section" aria-label={t("workspace.attention.sectionEvidence")}>
          <h3>{t("workspace.attention.sectionEvidence")}</h3>
          <ul className="at-links">
            {item.evidence.map((ev, index) => {
              const safeEvLink = safeAttentionHref(ev.link);
              return <li key={`${ev.label}-${index}`}>
                {safeEvLink ? <a href={safeEvLink} rel="noopener noreferrer">{ev.label}</a> : <span>{ev.label}</span>}
                {ev.status && <span className="at-badge">{ev.status}</span>}
                {ev.checkResult && <span className="at-note"> — {ev.checkResult}</span>}
              </li>;
            })}
          </ul>
        </section>}

        {/* 4. Effect, risk, deadline & undo warning */}
        <section className="at-section" aria-label={t("workspace.attention.sectionEffect")}>
          <h3>{t("workspace.attention.sectionEffect")}</h3>
          {item.effect?.summary && !item.facts?.summaryLines.includes(item.effect.summary) && item.facts?.summaryLines.join("; ") !== item.effect.summary && <p>{attentionDefaultText(t, item.effect.summary)}</p>}
          {item.effect?.affected && item.effect.affected.length > 0 && (
            <p className="at-note"><strong>{t("workspace.attention.effectAffected")}:</strong> {item.effect.affected.join(", ")}</p>
          )}
          {item.effect?.outsideOrg && (
            <p className="at-warn"><TriangleAlert size={14}/> {t("workspace.attention.effectOutsideOrg")}</p>
          )}
          {item.effect?.conflicts && item.effect.conflicts.length > 0 && (
            <p className="at-warn"><TriangleAlert size={14}/> <strong>{t("workspace.attention.effectConflicts")}:</strong> {item.effect.conflicts.join(" · ")}</p>
          )}
          {(item.deadlineAt ?? item.effect?.deadlineAt) !== undefined && (
            <p className="at-note"><Clock3 size={14}/> {t("workspace.attention.deadline", { when: formatTime((item.deadlineAt ?? item.effect?.deadlineAt)!) })}</p>
          )}
          {item.effect?.undoNote && <p className="at-note">{attentionDefaultText(t, item.effect.undoNote)}</p>}
          {item.actions.length > 0 && item.decision && !item.canUndo && !item.effect?.undoNote && (
            <p className="at-warn"><TriangleAlert size={14}/> {t("workspace.attention.cannotUndo")}</p>
          )}
          {item.actions.length > 0 && item.canUndo && !item.effect?.undoNote && <p className="at-note">{t("workspace.attention.canUndoHint")}</p>}
        </section>

        {/* 5. Trigger & provenance */}
        {item.provenance && <section className="at-section" aria-label={t("workspace.attention.sectionProvenance")}>
          <h3>{t("workspace.attention.sectionProvenance")}</h3>
          {item.provenance.triggerKind === "content" && (
            <p className="at-actions">
              <span className="at-badge" data-testid="attention-detail-content-badge">{t("workspace.attention.contentTriggeredBadge")}</span>
              {(item.provenance.sourceLabel || item.provenance.sourceKind) && (
                <span className="at-note">{item.provenance.sourceLabel ?? item.provenance.sourceKind}</span>
              )}
            </p>
          )}
          <p className="at-note">
            {t("workspace.attention.provenanceInitiation", { initiation: t(`workspace.attention.trigger.${item.provenance.triggerKind}`) })}
            {(item.provenance.sourceLabel || item.provenance.sourceKind) && <> · {item.provenance.sourceLabel ?? item.provenance.sourceKind}</>}
          </p>
          {item.provenance.outsideOrg && (
            <p className="at-warn"><TriangleAlert size={14}/> {t("workspace.attention.outsideOrgWarning")}</p>
          )}
        </section>}

        {/* 6. Full actions */}
        <section className="at-section" aria-label={t("workspace.attention.sectionActions")}>
          <h3>{t("workspace.attention.sectionActions")}</h3>
          <div className="at-actions">
            {isOpenTodo && <>
              {item.actions.map((action) => <button
                key={action.id}
                type="button"
                className={action.primary ? "at-btn at-btn-primary" : "at-btn"}
                disabled={busy !== ""}
                data-testid={`attention-detail-action-${action.id}`}
                onClick={() => void runAction(action)}
              >
                {attentionDefaultText(t, action.label)}
              </button>)}
              {item.decision && <button type="button" className="at-btn" disabled={busy !== ""} onClick={() => setShowAskBox((v) => !v)}>
                {t("workspace.attention.askChanges")}
              </button>}
              <button type="button" className="at-btn" disabled={busy !== ""} onClick={() => setShowSnoozeChoices((v) => !v)}>
                {t("workspace.attention.later")}
              </button>
              <button type="button" className="at-btn" disabled={busy !== ""} onClick={() => setShowHandoverBox((v) => !v)}>
                {t("workspace.attention.handOver")}
              </button>
              <button type="button" className="at-btn" disabled={busy !== ""} onClick={() => void runDismiss()}>
                {t("workspace.attention.dismiss")}
              </button>
            </>}
            {Boolean(who?.modelsConfigured) && <button
              type="button"
              className="at-btn"
              data-testid="attention-detail-ask-secretary"
              onClick={() => {
                closeAttentionDetail();
                askSecretary({
                  surface: {
                    moduleId: item.app || "notifications",
                    surfaceId: item.link || "#/notifications",
                    providerId: providerId("notifications", "attention"),
                    resources: item.resource
                      ? [{ workspace: who?.principal?.workspace?.id ?? DEFAULT_WORKSPACE, type: item.resource.type, id: item.resource.id }]
                      : [],
                    viewState: {
                      attentionItemId: item.id,
                      kind: item.kind,
                      level: item.level,
                      state: item.state,
                      title,
                      decision: item.decision,
                      ...(item.account ? { account: item.account } : {}),
                    },
                  },
                  prompt: t("workspace.attention.askSecretaryPrompt", { title }),
                });
              }}
            >
              <AgentEntryMark size={14}/> {t("workspace.attention.askSecretary")}
            </button>}
          </div>

          {showSnoozeChoices && <div className="at-actions">
            <button type="button" className="at-btn" disabled={busy !== ""} onClick={() => void runSnooze(15)}>{t("workspace.attention.snooze15m")}</button>
            <button type="button" className="at-btn" disabled={busy !== ""} onClick={() => void runSnooze(60)}>{t("workspace.attention.snooze1h")}</button>
            <button type="button" className="at-btn" disabled={busy !== ""} onClick={() => void runSnooze(24 * 60)}>{t("workspace.attention.snoozeTomorrow")}</button>
          </div>}

          {showAskBox && <div className="at-section">
            <textarea
              rows={2}
              value={askNote}
              placeholder={t("workspace.attention.askChangesPlaceholder")}
              onChange={(event) => setAskNote(event.target.value)}
            />
            <button type="button" className="at-btn at-btn-primary" disabled={busy !== "" || !askNote.trim()} onClick={() => void runAskChanges()}>
              {t("workspace.attention.sendChanges")}
            </button>
          </div>}

          {showHandoverBox && <div className="at-section">
            <PeoplePicker
              kinds={["person"]}
              label={t("workspace.attention.handOverPickerLabel")}
              placeholder={t("workspace.attention.handOverUserPlaceholder")}
              exclude={who?.principal?.user.id ? [who.principal.user.id] : undefined}
              disabled={busy !== ""}
              onPick={(entry) => { setDelegateUserId(entry.id); setDelegateUserName(entry.name); }}
            />
            {delegateUserId && <p className="at-note">
              {t("workspace.attention.handOverSelected", { name: delegateUserName || delegateUserId })}{" "}
              <button type="button" className="at-btn" disabled={busy !== ""} onClick={() => { setDelegateUserId(""); setDelegateUserName(""); }}>
                {t("workspace.attention.handOverClear")}
              </button>
            </p>}
            <input
              type="text"
              value={handoverNote}
              placeholder={t("workspace.attention.handOverNotePlaceholder")}
              onChange={(event) => setHandoverNote(event.target.value)}
            />
            <button type="button" className="at-btn at-btn-primary" disabled={busy !== "" || !delegateUserId.trim()} onClick={() => void runHandOver()}>
              {t("workspace.attention.confirmHandOver")}
            </button>
          </div>}
        </section>

        {/* 7. 2nd-level links */}
        {item.secondLevelLinks.some((lnk) => Boolean(safeAttentionHref(lnk.href))) && <section className="at-section" aria-label={t("workspace.attention.sectionLinks")}>
          <h3>{t("workspace.attention.sectionLinks")}</h3>
          <div className="at-actions">
            {item.secondLevelLinks.map((lnk, idx) => {
              const safeHref = safeAttentionHref(lnk.href);
              if (!safeHref) return null;
              return <a
                key={`${safeHref}-${idx}`}
                className="at-btn"
                href={safeHref}
                rel="noopener noreferrer"
                onClick={closeAttentionDetail}
              >
                <ExternalLink size={14}/> {attentionDefaultText(t, lnk.label)}
              </a>;
            })}
          </div>
        </section>}

        {/* 8. Immutable item history */}
        <section className="at-section" aria-label={t("workspace.attention.sectionHistory")}>
          <h3><History size={14}/> {t("workspace.attention.sectionHistory")}</h3>
          <ol className="at-history">
            {history.map((entry) => <li key={entry.id}>
              <strong>{historyLabel(entry.event)}</strong>
              {entry.actorName && <> · {entry.actorName}</>}
              {entry.via && <> ({t(`workspace.attention.via.${entry.via}`)})</>}
              {" · "}
              <time dateTime={new Date(entry.at).toISOString()}>{formatTime(entry.at)}</time>
            </li>)}
          </ol>
        </section>
      </>}
    </div>
  </aside>;
}
