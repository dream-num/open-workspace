import { useCallback, useEffect, useState, type FormEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Check, Hand, Play } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { computeTimekeeping, type MeetingAgendaView } from "@open-workspace/core/call-agenda";

/*
 * Meeting agenda pill and side panel (MA5; requirements-agent-host, AGH-140 to AGH-147, HAT-42 to HAT-46;
 * docs/ui/meet.md). Everyone in the call sees the current agenda item, live time left, raised-hand queue order,
 * recorded decisions/action items (with unnamed owners/dates kept open) and parked points. Hosts and co-hosts can
 * edit items, open/advance/close the agenda, extend item time, call the next raised hand, park off-topic points,
 * record/confirm decisions & actions, and (when an agent is hosting) send direct hosting instructions.
 */

function formatClock(seconds: number): string {
  const abs = Math.abs(Math.trunc(seconds));
  const mins = Math.floor(abs / 60);
  const secs = abs % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function useCallAgenda(which: { call?: string; meeting?: string } | undefined, tick?: unknown) {
  const [view, setView] = useState<MeetingAgendaView>();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const call = which?.call, meeting = which?.meeting;

  const read = useCallback(() => {
    if (!call && !meeting) return;
    void callCapability<MeetingAgendaView>("meet.agenda.get", call ? { call } : { meeting })
      .then((next) => { setView(next); setNowMs(Date.now()); }, () => setView(undefined));
  }, [call, meeting]);

  useEffect(read, [read, tick]);
  useLiveEvents(["meet.agenda.*", "meet.hand.*", "rtc.participant.*"], read, read);

  // Tick local display clock once a second while an item is active so time left counts down live (AGH-140).
  const active = view?.agenda.phase === "active" && Boolean(view.agenda.currentItemId);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);

  const liveTimekeeping = view
    ? computeTimekeeping(view.agenda, Math.max(nowMs, view.timekeeping.now))
    : undefined;

  return { view, timekeeping: liveTimekeeping ?? view?.timekeeping, refresh: read };
}

/** Compact stage status pill showing the current agenda item and time left for every participant (AGH-140). */
export function AgendaPill({ view, timekeeping, onOpen }: { view?: MeetingAgendaView; timekeeping?: MeetingAgendaView["timekeeping"]; onOpen(): void }) {
  const t = useT();
  if (!view) return null;
  const { agenda } = view;
  const currentIndex = agenda.currentItemId ? agenda.items.findIndex((item) => item.id === agenda.currentItemId) : -1;
  const current = currentIndex >= 0 ? agenda.items[currentIndex] : undefined;
  if (!current && agenda.phase !== "closing") return null;

  const tk = timekeeping ?? view.timekeeping;
  const timeText = current && tk.remainingSeconds !== undefined
    ? tk.remainingSeconds < 0
      ? t("meet.agenda.timeOver", { time: formatClock(tk.remainingSeconds) })
      : t("meet.agenda.timeLeft", { time: formatClock(tk.remainingSeconds) })
    : undefined;
  const stateClass = tk.overrun ? "overrun" : tk.warningReached ? "warn" : "";

  return (
    <button type="button" className={`mc-agenda-pill ${stateClass}`} data-testid="agenda-pill" onClick={onOpen} aria-label={t("meet.panel.agenda")}>
      <span className="mc-agenda-step">
        {current ? t("meet.agenda.progress", { current: currentIndex + 1, total: agenda.items.length }) : t("meet.agenda.phase.closing")}
      </span>
      <span className="mc-agenda-title">{current ? current.title : t("meet.agenda.closingTitle")}</span>
      {timeText && <span className="mc-agenda-timer" data-testid="agenda-timer">{timeText}</span>}
    </button>
  );
}

export function AgendaPanel({
  call, view, timekeeping, host, isAppointer, hostingActive, refresh,
}: {
  call: string;
  view?: MeetingAgendaView;
  timekeeping?: MeetingAgendaView["timekeeping"];
  host: boolean;
  isAppointer: boolean;
  hostingActive: boolean;
  refresh(): void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [goalDraft, setGoalDraft] = useState("");
  const [itemTitle, setItemTitle] = useState("");
  const [itemMinutes, setItemMinutes] = useState("10");
  const [parkText, setParkText] = useState("");
  const [decideKind, setDecideKind] = useState<"decision" | "action">("decision");
  const [decideText, setDecideText] = useState("");
  const [decideDate, setDecideDate] = useState("");
  const [decideConfirmed, setDecideConfirmed] = useState(true);
  const [instruction, setInstruction] = useState("");

  useEffect(() => {
    setGoalDraft(view?.agenda.goal ?? "");
  }, [view?.agenda.goal]);

  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setProblem(undefined);
    try {
      await work();
      refresh();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  if (!view) {
    return <div className="ma-panel"><LoadingBar placement="list" label={t("meet.agenda.loading")}/></div>;
  }

  const { agenda, hands, missing } = view;
  const tk = timekeeping ?? view.timekeeping;
  const currentIndex = agenda.currentItemId ? agenda.items.findIndex((item) => item.id === agenda.currentItemId) : -1;
  const current = currentIndex >= 0 ? agenda.items[currentIndex] : undefined;
  const pct = tk.percentUsed !== undefined ? Math.min(100, Math.max(0, tk.percentUsed)) : 0;

  const saveGoal = (event: FormEvent) => {
    event.preventDefault();
    void run(() => callCapability("meet.agenda.update", { call, goal: goalDraft.trim() }));
  };

  const addItem = (event: FormEvent) => {
    event.preventDefault();
    const title = itemTitle.trim();
    if (!title) return;
    const minutes = Math.max(1, Math.min(480, Number.parseInt(itemMinutes, 10) || 10));
    const items = [
      ...agenda.items.map((item) => ({
        id: item.id, title: item.title, minutes: item.minutes,
        ...(item.owner ? { owner: item.owner } : {}),
        ...(item.ownerName ? { ownerName: item.ownerName } : {}),
        ...(item.notes ? { notes: item.notes } : {}),
      })),
      { title, minutes },
    ];
    setItemTitle("");
    void run(() => callCapability("meet.agenda.update", { call, items }));
  };

  const parkPoint = (event: FormEvent) => {
    event.preventDefault();
    const text = parkText.trim();
    if (!text) return;
    setParkText("");
    void run(() => callCapability("meet.agenda.park", { call, text }));
  };

  const recordOutcome = (event: FormEvent) => {
    event.preventDefault();
    const text = decideText.trim();
    if (!text) return;
    setDecideText("");
    setDecideDate("");
    void run(() => callCapability("meet.agenda.decide", {
      call,
      kind: decideKind,
      text,
      ...(decideKind === "action" && decideDate ? { dueDate: decideDate } : {}),
      confirmed: decideConfirmed,
    }));
  };

  const sendInstruction = (event: FormEvent) => {
    event.preventDefault();
    const text = instruction.trim();
    if (!text) return;
    setInstruction("");
    void run(() => callCapability("meet.agent.instruct", { call, instruction: text }));
  };

  return (
    <div className="ma-panel" data-testid="agenda-panel">
      {problem && <p className="ma-error" role="alert">{problem}</p>}

      {/* Meeting goal */}
      <section className="ma-section">
        <div className="ma-section-head">
          <h3>{t("meet.agenda.goalHeading")}</h3>
          <span className={`ma-phase ma-phase-${agenda.phase}`}>{t(`meet.agenda.phase.${agenda.phase}`)}</span>
        </div>
        {host ? (
          <form className="ma-inline-form" onSubmit={saveGoal}>
            <input
              type="text"
              value={goalDraft}
              onChange={(event) => setGoalDraft(event.target.value)}
              placeholder={t("meet.agenda.goalPlaceholder")}
              aria-label={t("meet.agenda.goalHeading")}
            />
            <button type="submit" className="ma-btn-tonal" disabled={busy}>{t("meet.agenda.save")}</button>
          </form>
        ) : (
          <p className="ma-goal-text">{agenda.goal || t("meet.agenda.noGoal")}</p>
        )}
      </section>

      {/* Current item & timekeeping */}
      {current && (
        <section className={`ma-current ${tk.overrun ? "overrun" : tk.warningReached ? "warn" : ""}`} data-testid="agenda-current">
          <div className="ma-current-head">
            <span className="ma-step-chip">{t("meet.agenda.progress", { current: currentIndex + 1, total: agenda.items.length })}</span>
            {tk.remainingSeconds !== undefined && (
              <span className="ma-time-badge">
                {tk.remainingSeconds < 0
                  ? t("meet.agenda.timeOver", { time: formatClock(tk.remainingSeconds) })
                  : t("meet.agenda.timeLeft", { time: formatClock(tk.remainingSeconds) })}
              </span>
            )}
          </div>
          <strong className="ma-current-title">{current.title}</strong>
          {current.ownerName && <small className="ma-meta">{t("meet.agenda.owner", { name: current.ownerName })}</small>}
          <div className="ma-bar" aria-hidden="true"><span style={{ width: `${pct}%` }}/></div>
          {tk.overrun && <p className="ma-alert-note" role="status">{t("meet.agenda.overrunNotice")}</p>}
          {!tk.overrun && tk.warningReached && <p className="ma-alert-note" role="status">{t("meet.agenda.warningNotice")}</p>}
          {host && (
            <div className="ma-actions">
              <button type="button" className="ma-btn-primary" disabled={busy} onClick={() => void run(() => callCapability("meet.agenda.advance", { call, action: "next" }))}>
                <Play size={16}/>{t("meet.agenda.nextItem")}
              </button>
              <button type="button" className="ma-btn-outline" disabled={busy} onClick={() => void run(() => callCapability("meet.agenda.update", { call, extend: { itemId: current.id, addMinutes: 5 } }))}>
                {t("meet.agenda.extendFive")}
              </button>
              <button type="button" className="ma-btn-outline" disabled={busy} onClick={() => void run(() => callCapability("meet.agenda.advance", { call, action: "closing" }))}>
                {t("meet.agenda.moveClosing")}
              </button>
            </div>
          )}
        </section>
      )}

      {/* Open / close host controls when no item is active */}
      {host && !current && (
        <div className="ma-actions">
          {agenda.phase === "planned" && agenda.items.length > 0 && (
            <button type="button" className="ma-btn-primary" disabled={busy} onClick={() => void run(() => callCapability("meet.agenda.advance", { call, action: "open" }))}>
              <Play size={16}/>{t("meet.agenda.start")}
            </button>
          )}
          {agenda.phase === "closing" && (
            <button type="button" className="ma-btn-primary" disabled={busy} onClick={() => void run(() => callCapability("meet.agenda.advance", { call, action: "close" }))}>
              <Check size={16}/>{t("meet.agenda.finish")}
            </button>
          )}
        </div>
      )}

      {/* Missing invitees */}
      {missing.length > 0 && (
        <section className="ma-section">
          <h3>{t("meet.agenda.missingHeading", { count: missing.length })}</h3>
          <p className="ma-meta">{missing.map((person) => person.name).join(", ")}</p>
        </section>
      )}

      {/* Previous occurrence open items (AGH-016) */}
      {agenda.previousOpen && (
        <section className="ma-section" data-testid="agenda-previous">
          <h3>{t("meet.agenda.previousHeading")}</h3>
          {agenda.previousOpen.decisions.length > 0 && (
            <ul className="ma-simple-list">
              {agenda.previousOpen.decisions.map((text, index) => <li key={`pd-${index}`}>{text}</li>)}
            </ul>
          )}
          {agenda.previousOpen.actions.length > 0 && (
            <ul className="ma-simple-list">
              {agenda.previousOpen.actions.map((action, index) => (
                <li key={`pa-${index}`}>
                  {action.text} · {action.ownerName ?? t("meet.agenda.ownerOpen")}
                  {action.dueDate ? ` · ${action.dueDate}` : ""}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {/* Agenda items list with decisions and action items */}
      <section className="ma-section">
        <h3>{t("meet.agenda.itemsHeading", { count: agenda.items.length })}</h3>
        {agenda.items.length === 0 ? (
          <p className="ma-empty">{t("meet.agenda.noItems")}</p>
        ) : (
          <ol className="ma-items" data-testid="agenda-items">
            {agenda.items.map((item) => (
              <li key={item.id} className={`ma-item ma-item-${item.status}`}>
                <div className="ma-item-row">
                  <span className="ma-item-title">{item.title}</span>
                  <span className="ma-item-mins">{t("meet.agenda.minutes", { count: item.minutes })}</span>
                </div>
                <div className="ma-item-sub">
                  <span>{t(`meet.agenda.status.${item.status}`)}</span>
                  {item.ownerName && <span>{item.ownerName}</span>}
                </div>
                {(item.decisions.length > 0 || item.actions.length > 0) && (
                  <div className="ma-outcomes">
                    {item.decisions.map((decision) => (
                      <div key={decision.id} className="ma-outcome">
                        <span className="ma-tag">{t("meet.agenda.kind.decision")}</span>
                        <span>{decision.text}</span>
                        {decision.confirmed && <span className="ma-confirmed">{t("meet.agenda.confirmed")}</span>}
                      </div>
                    ))}
                    {item.actions.map((action) => (
                      <div key={action.id} className="ma-outcome">
                        <span className="ma-tag">{t("meet.agenda.kind.action")}</span>
                        <span>
                          {action.text} · {action.ownerName ?? t("meet.agenda.ownerOpen")}
                          {" · "}
                          {action.dueDate ?? t("meet.agenda.dateOpen")}
                        </span>
                        {action.confirmed && <span className="ma-confirmed">{t("meet.agenda.confirmed")}</span>}
                      </div>
                    ))}
                  </div>
                )}
              </li>
            ))}
          </ol>
        )}

        {host && (
          <form className="ma-add-form" onSubmit={addItem}>
            <input
              type="text"
              value={itemTitle}
              onChange={(event) => setItemTitle(event.target.value)}
              placeholder={t("meet.agenda.addItemPlaceholder")}
              aria-label={t("meet.agenda.addItemPlaceholder")}
            />
            <input
              type="number"
              min={1}
              max={480}
              className="ma-min-input"
              value={itemMinutes}
              onChange={(event) => setItemMinutes(event.target.value)}
              aria-label={t("meet.agenda.minutesLabel")}
            />
            <button type="submit" className="ma-btn-tonal" disabled={busy || !itemTitle.trim()}>{t("meet.agenda.add")}</button>
          </form>
        )}

        {host && agenda.items.length > 0 && (
          <form className="ma-decide-form" onSubmit={recordOutcome}>
            <div className="ma-decide-row">
              <SelectControl value={decideKind} onChange={(event) => setDecideKind(event.target.value as "decision" | "action")} aria-label={t("meet.agenda.outcomeKind")}>
                <option value="decision">{t("meet.agenda.kind.decision")}</option>
                <option value="action">{t("meet.agenda.kind.action")}</option>
              </SelectControl>
              {decideKind === "action" && (
                <input type="date" value={decideDate} onChange={(event) => setDecideDate(event.target.value)} aria-label={t("meet.agenda.dueDateLabel")}/>
              )}
            </div>
            <input
              type="text"
              value={decideText}
              onChange={(event) => setDecideText(event.target.value)}
              placeholder={t("meet.agenda.outcomePlaceholder")}
              aria-label={t("meet.agenda.outcomePlaceholder")}
            />
            <div className="ma-decide-row">
              <label className="ma-check">
                <input type="checkbox" checked={decideConfirmed} onChange={(event) => setDecideConfirmed(event.target.checked)}/>
                <span>{t("meet.agenda.confirmed")}</span>
              </label>
              <button type="submit" className="ma-btn-tonal" disabled={busy || !decideText.trim()}>{t("meet.agenda.record")}</button>
            </div>
          </form>
        )}
      </section>

      {/* Raised hands queue strictly in order (AGH-144, HAT-44) */}
      <section className="ma-section" data-testid="agenda-hands">
        <div className="ma-section-head">
          <h3>{t("meet.agenda.handsHeading", { count: hands.length })}</h3>
          {host && hands.length > 0 && (
            <button type="button" className="ma-btn-tonal" disabled={busy} onClick={() => void run(() => callCapability("meet.hand.next", { call }))}>
              <Hand size={16}/>{t("meet.agenda.callNext")}
            </button>
          )}
        </div>
        {hands.length === 0 ? (
          <p className="ma-empty">{t("meet.agenda.noHands")}</p>
        ) : (
          <ol className="ma-hands">
            {hands.map((entry) => (
              <li key={entry.participant}>
                <span className="ma-hand-pos">{entry.position}</span>
                <span>{entry.user.name}</span>
              </li>
            ))}
          </ol>
        )}
      </section>

      {/* Parked off-topic points (AGH-145, HAT-45) */}
      <section className="ma-section" data-testid="agenda-parked">
        <h3>{t("meet.agenda.parkedHeading", { count: agenda.parked.length })}</h3>
        {agenda.parked.length === 0 ? (
          <p className="ma-empty">{t("meet.agenda.noParked")}</p>
        ) : (
          <ul className="ma-parked-list">
            {agenda.parked.map((entry) => (
              <li key={entry.id}>
                <span>{entry.text}</span>
                {entry.raisedByName && <small>{t("meet.agenda.raisedBy", { name: entry.raisedByName })}</small>}
              </li>
            ))}
          </ul>
        )}
        {host && (
          <form className="ma-inline-form" onSubmit={parkPoint}>
            <input
              type="text"
              value={parkText}
              onChange={(event) => setParkText(event.target.value)}
              placeholder={t("meet.agenda.parkPlaceholder")}
              aria-label={t("meet.agenda.parkPlaceholder")}
            />
            <button type="submit" className="ma-btn-tonal" disabled={busy || !parkText.trim()}>{t("meet.agenda.park")}</button>
          </form>
        )}
      </section>

      {/* Host direct instruction to appointed hosting agent (AGH-013, meet.agent.instruct) */}
      {hostingActive && isAppointer && (
        <section className="ma-section" data-testid="agenda-instruct">
          <h3>{t("meet.agenda.instructHeading")}</h3>
          <form className="ma-inline-form" onSubmit={sendInstruction}>
            <input
              type="text"
              value={instruction}
              onChange={(event) => setInstruction(event.target.value)}
              placeholder={t("meet.agenda.instructPlaceholder")}
              aria-label={t("meet.agenda.instructPlaceholder")}
            />
            <button type="submit" className="ma-btn-primary" disabled={busy || !instruction.trim()}>{t("meet.agenda.send")}</button>
          </form>
        </section>
      )}
    </div>
  );
}
