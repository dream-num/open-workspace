import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useSession } from "@open-workspace/client-core/account";
import { AgentAvatar } from "@open-workspace/client-core/AgentAvatar";
import { attentionDefaultText, attentionSource, attentionText, notifyAttentionChanged, openAttentionDetail, showAttentionSnackbar, useAttentionCardHost } from "@open-workspace/client-core/attention";
import { Button } from "@open-workspace/client-core/ui/Button";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { useT } from "@open-workspace/client-core/i18n";
import { composing, UserText } from "@open-workspace/client-core/text";
import { Bell, BellOff, Clock3, TriangleAlert, X } from "@open-workspace/client-core/ui/icons";
import type { AgentOwnerBadge } from "@open-workspace/core/agent-face";
import type { AttentionAction, AttentionItemView, AttentionNextCardResponse } from "@open-workspace/core/attention";
import { pendingChangeCapabilities } from "@open-workspace/core/pending-changes";
import {
  actAttention,
  collapseAttention,
  dismissAttention,
  getAttentionPreferences,
  liveTypes,
  muteAttentionKind,
  nextAttentionCard,
  presentAttention,
  readCount,
  readPage,
  refresh,
  setUnread,
  showOnDesktop,
  snoozeAttention,
  useVersion,
} from "./data";
import "./notifications.css";

// Let actions beside the card make room for it without moving the card when the route changes.
function reserveCardSpace(card: HTMLElement | null) {
  const shell = card?.closest<HTMLElement>(".ow-app");
  if (!card || !shell) return;
  const update = () => {
    shell.style.setProperty("--ow-attention-width", `${card.offsetWidth + 16}px`);
    shell.style.setProperty("--ow-attention-height", `${card.offsetHeight + 16}px`);
  };
  const observer = new ResizeObserver(update);
  observer.observe(card);
  update();
  return () => {
    observer.disconnect();
    shell.style.removeProperty("--ow-attention-width");
    shell.style.removeProperty("--ow-attention-height");
  };
}

/*
 * Part K.4: Bottom-right Single Attention Card.
 * - Strictly ONE card at a time — NEVER stacked!
 * - P0 shows immediately with desktop notification (when granted) and NEVER auto-collapses (`role="alert"`, `aria-live="assertive"`).
 * - P1/P2 shows only when the person is free (`nextcard` checks Calendar meetings/focus/working hours/OOO) and auto-collapses
 *   back into the Bell without marking seen after `cardCollapseSeconds` (default 30s), pausing while hovered or focused.
 * - Primary action button is OMITTED whenever `requiresDetailReview && !openedAt` (K.4 / N.4).
 */

export default function AttentionCard() {
  const t = useT();
  const session = useSession();
  const host = useAttentionCardHost();
  const version = useVersion();
  const [card, setCard] = useState<AttentionNextCardResponse>();
  const [busy, setBusy] = useState("");
  const [showSnooze, setShowSnooze] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;
  const presentedRef = useRef<Set<string>>(new Set());
  const request = useRef(0);
  const active = useRef(false);

  // The session owns delivery even when a page replaces its header or has no bell.
  useEffect(() => {
    active.current = true;
    void readCount().then(({ unread }) => { if (active.current) setUnread(unread); }, () => undefined);
    return () => {
      active.current = false;
      setUnread(undefined);
    };
  }, []);
  useLiveEvents(liveTypes, (event) => {
    void refresh();
    if (!event.type.endsWith(".created")) return;
    const id = (event.data as { notification?: string }).notification;
    if (!id) return;
    void Promise.all([
      readPage({ limit: 5, unread: true }),
      getAttentionPreferences().catch(() => undefined),
    ]).then(([page, prefs]) => {
      if (!active.current) return;
      const told = page.notifications.find((entry) => entry.id === id);
      if (!told) return;
      const isUrgentP0 = told.level === "P0" && !told.popupSuppressed;
      const isChosenKind = Boolean(told.kind && prefs?.desktopKinds?.includes(told.kind));
      if (isUrgentP0 || isChosenKind) void showOnDesktop(told);
    }, () => undefined);
  }, () => void refresh());

  const load = useCallback(async () => {
    const current = ++request.current;
    try {
      const next = await nextAttentionCard();
      if (!active.current || current !== request.current) return;
      setCard(next);
      if (next.item) {
        if (next.item.state === "new" && !presentedRef.current.has(next.item.id)) {
          presentedRef.current.add(next.item.id);
          void presentAttention(next.item.id).catch(() => undefined);
        }
        if (next.item.level === "P0" && !next.item.popupSuppressed) {
          void showOnDesktop(next.item);
        }
      }
    } catch {
      if (active.current && current === request.current) setCard(undefined);
    }
  }, []);

  useEffect(() => { void load(); }, [load, version]);

  // Gently poll every 30s so a waiting P1/P2 surfaces once a meeting ends or a snooze expires.
  useEffect(() => {
    const timer = window.setInterval(() => { void load(); }, 30_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const item = card?.item;
  const collapseSeconds = card?.cardCollapseSeconds ?? 30;
  // Relocating the card unmounts its old element without a blur or pointer-leave event.
  useEffect(() => { setHovered(false); setFocused(false); }, [host, Boolean(item)]);
  useEffect(() => { setShowSnooze(false); }, [item?.id]);

  // Auto-collapse untouched P1/P2 card into Bell WITHOUT marking seen (P0 NEVER auto-collapses).
  useEffect(() => {
    if (!item || item.level === "P0" || paused || showSnooze || busy !== "") return;
    const timer = window.setTimeout(() => {
      void collapseAttention(item.id).then(() => {
        notifyAttentionChanged();
        void load();
      }, () => undefined);
    }, Math.max(5, collapseSeconds) * 1000);
    return () => window.clearTimeout(timer);
  }, [item?.id, item?.level, collapseSeconds, paused, showSnooze, busy, load]);

  // Escape collapses non-P0 card (ignoring IME composition).
  useEffect(() => {
    if (!item || (item.level === "P0" && !showSnooze)) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !composing(event)) {
        if (showSnooze) {
          setShowSnooze(false);
          return;
        }
        void collapseAttention(item.id).then(() => {
          notifyAttentionChanged();
          void load();
        }, () => undefined);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [item, load, showSnooze]);

  if (!item || !host) return null;

  const primaryAction: AttentionAction | undefined = item.actions.find((a) => a.primary) ?? item.actions[0];
  // Strictly omit primary action on card when mandatory detail review hasn't been opened yet (K.4 / N.4).
  const needsReview = item.requiresDetailReview && !item.openedAt;
  const canConfirmFromCard = Boolean(primaryAction) && !needsReview;
  const warnings = [
    needsReview && t("notifications.attention.reviewRequired"),
    item.decision && !item.canUndo && t("notifications.attention.cannotUndo"),
  ].filter(Boolean).join(" ");
  const sessionUser = session?.principal?.user;
  const personalOwner: AgentOwnerBadge | undefined = item.personalAgent?.owner
    ?? (sessionUser ? { kind: "person", id: sessionUser.id, name: sessionUser.name, ...(sessionUser.picture ? { picture: sessionUser.picture } : {}) } : undefined);

  async function onPrimary(action: AttentionAction) {
    if (!item) return;
    setBusy(action.id);
    try {
      const res = await actAttention({ id: item.id, actionId: action.id, via: "card" });
      notifyAttentionChanged();
      void refresh();
      const undoTodo = res.item.canUndo && action.capability === "todos.item.complete" && typeof action.input?.item === "string";
      const undoPending = res.item.canUndo && action.capability === pendingChangeCapabilities.confirm && typeof action.input?.id === "string";
      showAttentionSnackbar({
        text: t("notifications.attention.actionDone", { action: attentionDefaultText(t, action.label) }),
        ...(undoTodo
          ? {
            undoLabel: t("notifications.attention.undo"),
            onUndo: async () => {
              await callCapability("todos.item.reopen", { item: action.input!.item });
              notifyAttentionChanged();
            },
          }
          : undoPending
            ? {
              undoLabel: t("notifications.attention.undo"),
              onUndo: async () => {
                await callCapability(pendingChangeCapabilities.undo, { id: action.input!.id, kind: "pending_change" });
                notifyAttentionChanged();
              },
            }
            : {}),
      });
      await load();
    } finally {
      setBusy("");
    }
  }

  async function onSnooze(minutes: number) {
    if (!item) return;
    setBusy("snooze");
    try {
      await snoozeAttention(item.id, Date.now() + minutes * 60_000);
      notifyAttentionChanged();
      void refresh();
      showAttentionSnackbar({ text: t("notifications.attention.snoozed") });
      await load();
    } finally {
      setBusy("");
    }
  }

  async function onMuteKind() {
    if (!item) return;
    setBusy("mute");
    try {
      await muteAttentionKind(item.kind, item.id);
      notifyAttentionChanged();
      void refresh();
      showAttentionSnackbar({ text: t("notifications.attention.mutedKind") });
      await load();
    } finally {
      setBusy("");
    }
  }

  async function onDismiss() {
    if (!item) return;
    setBusy("dismiss");
    try {
      await dismissAttention(item.id);
      notifyAttentionChanged();
      void refresh();
      await load();
    } finally {
      setBusy("");
    }
  }

  const isP0 = item.level === "P0";
  const title = attentionText(t, item, item.title);
  const detail = item.body || item.levelReason;
  const body = detail && attentionText(t, item, detail);
  const factsText = formatFacts(item, t);

  const content = <section
    ref={host.inline ? undefined : reserveCardSpace}
    className={`nt-at-card nt-at-card-${item.level.toLowerCase()}`}
    role={isP0 ? "alert" : "region"}
    aria-live={isP0 ? "assertive" : "polite"}
    aria-label={title}
    data-testid="attention-card"
    data-inline={host.inline ? "" : undefined}
    data-level={item.level}
    data-item-id={item.id}
    onMouseEnter={() => setHovered(true)}
    onMouseLeave={() => setHovered(false)}
    onFocus={() => setFocused(true)}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}
  >
    <div className="nt-at-card-head">
      {item.personalAgent ? <AgentAvatar
        agentId={item.personalAgent.id}
        agentName={item.personalAgent.name}
        face={item.personalAgent.face}
        state={item.personalAgent.state}
        size={32}
        owner={personalOwner}
      /> : <span className="nt-at-card-symbol"><Bell size={18} aria-hidden/></span>}
      <div className="nt-at-card-badges">
        {item.personalAgent && <strong><UserText>{item.personalAgent.name}</UserText></strong>}
        <span className="nt-at-card-kind">{attentionSource(t, item)}</span>
        {(isP0 || item.level === "P1") && <span className={`nt-level nt-level-${item.level.toLowerCase()}`}>
          {isP0 ? t("notifications.attention.urgent") : t("notifications.attention.important")}
        </span>}
        {item.onBehalfOfUserName && <span className="nt-state-pill">{t("notifications.attention.onBehalfOf", { name: item.onBehalfOfUserName })}</span>}
        {item.provenance?.outsideOrg && (
          <span className="nt-state-pill nt-state-warn">
            <TriangleAlert size={14}/> {t("notifications.attention.externalContent")}
            {item.provenance.sourceLabel ? ` · ${item.provenance.sourceLabel}` : ""}
          </span>
        )}
        {!item.provenance?.outsideOrg && item.provenance?.triggerKind === "content" && (
          <span className="nt-state-pill" data-testid="attention-card-content-badge">
            {t("notifications.attention.contentTriggered")}
            {item.provenance.sourceLabel ? ` · ${item.provenance.sourceLabel}` : ""}
          </span>
        )}
      </div>
      <IconButton icon={X} className="nt-at-card-close" label={t("notifications.attention.dismiss")} disabled={busy !== ""} onClick={() => void onDismiss()}/>
    </div>

    <div className="nt-at-card-title">{title}</div>
    {body && body !== title && <div className="nt-at-card-body">{body}</div>}
    {factsText && factsText !== title && factsText !== body && <div className="nt-at-card-facts">{factsText}</div>}
    {primaryAction && warnings && <div className="nt-at-card-warn"><TriangleAlert size={16}/> {warnings}</div>}

    <div className="nt-at-card-actions">
      <IconButton icon={BellOff} className="nt-at-card-mute" label={t("notifications.attention.stopSuggesting")}
        data-testid="attention-card-mute" disabled={busy !== ""} onClick={() => void onMuteKind()}/>
      <Button
        icon={Clock3}
        expanded={showSnooze}
        data-testid="attention-card-later"
        disabled={busy !== ""}
        onClick={() => setShowSnooze((v) => !v)}
      >
        {t("notifications.attention.later")}
      </Button>
      <Button
        variant={canConfirmFromCard ? "text" : "tonal"}
        data-testid="attention-card-details"
        disabled={busy !== ""}
        onClick={() => openAttentionDetail(item.id)}
      >
        {t("notifications.attention.viewDetails")}
      </Button>
      {canConfirmFromCard && primaryAction && <Button
        variant="filled"
        data-testid="attention-card-primary"
        disabled={busy !== ""}
        onClick={() => void onPrimary(primaryAction)}
      >
        {attentionDefaultText(t, primaryAction.label)}
      </Button>}
    </div>

    {showSnooze && <div className="nt-at-card-snooze">
      <Button variant="outlined" disabled={busy !== ""} onClick={() => void onSnooze(15)}>{t("notifications.attention.snooze15m")}</Button>
      <Button variant="outlined" disabled={busy !== ""} onClick={() => void onSnooze(60)}>{t("notifications.attention.snooze1h")}</Button>
      <Button variant="outlined" disabled={busy !== ""} onClick={() => void onSnooze(24 * 60)}>{t("notifications.attention.snoozeTomorrow")}</Button>
    </div>}
  </section>;
  return createPortal(content, host.element);
}

function formatFacts(item: AttentionItemView, t: ReturnType<typeof useT>): string {
  const parts: string[] = [];
  if (item.facts?.summaryLines?.length) parts.push(...item.facts.summaryLines.map((line) => attentionDefaultText(t, line)));
  if (typeof item.facts?.cellsRemoved === "number" && item.facts.cellsRemoved > 0) {
    parts.push(t("notifications.attention.factsCellsDeleted", { count: item.facts.cellsRemoved }));
  }
  if (typeof item.facts?.paragraphsRemoved === "number" && item.facts.paragraphsRemoved > 0) {
    parts.push(t("notifications.attention.factsParagraphsDeleted", { count: item.facts.paragraphsRemoved }));
  }
  if (item.facts?.reachesExternal) parts.push(t("notifications.attention.factsExternal"));
  return parts.join(" · ");
}
