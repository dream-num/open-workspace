import { useEffect, useId, useState, type FormEvent } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import { X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { PlainDate } from "@open-workspace/core/localization";
import { calendarApi, type BuildingView, type WorkLocationKind } from "./api";

const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;

export function WorkLocationDialog({ date, onClose, onSaved }: {
  date: PlainDate;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const t = useT();
  const heading = useId();
  const [mode, setMode] = useState<"date" | "weekly">("date");
  const [selectedDate, setSelectedDate] = useState<string>(date);
  const [weekdays, setWeekdays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [kind, setKind] = useState<WorkLocationKind>("office");
  const [buildingId, setBuildingId] = useState("");
  const [label, setLabel] = useState("");
  const [buildings, setBuildings] = useState<BuildingView[]>([]);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string>();

  useEffect(() => {
    void calendarApi.buildings().then((found) => {
      setBuildings(found);
      if (found.length > 0 && !buildingId) setBuildingId(found[0].id);
    }, () => undefined);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggleDay = (day: number) => {
    setWeekdays((current) => current.includes(day) ? current.filter((d) => d !== day) : [...current, day].sort((a, b) => a - b));
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setProblem(undefined);
    try {
      await calendarApi.setWorkLocation({
        ...(mode === "date" ? { date: selectedDate } : { weekdays }),
        kind,
        ...(kind === "building" && buildingId ? { buildingId } : {}),
        ...(kind === "custom" ? { label: label.trim() } : {}),
      });
      onSaved(t("calendar.workloc.saved"));
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  };

  const clear = async () => {
    setSaving(true);
    setProblem(undefined);
    try {
      await calendarApi.clearWorkLocation(mode === "date" ? { date: selectedDate } : { weekdays });
      onSaved(t("calendar.workloc.cleared"));
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  };

  return <Modal className="cal-bp34-modal" labelledBy={heading} onClose={onClose}>
    <form onSubmit={(e) => void submit(e)}>
      <header className="cal-bp34-head">
        <h2 id={heading}>{t("calendar.workloc.title")}</h2>
        <button type="button" className="cal-round" aria-label={t("calendar.close")} onClick={onClose}><X size={20}/></button>
      </header>
      <div className="cal-bp34-body">
        <div className="cal-segmented" role="radiogroup" aria-label={t("calendar.workloc.appliesTo")}>
          <button type="button" role="radio" aria-checked={mode === "date"} className={mode === "date" ? "chosen" : ""} onClick={() => setMode("date")}>
            {t("calendar.workloc.thisDay")}
          </button>
          <button type="button" role="radio" aria-checked={mode === "weekly"} className={mode === "weekly" ? "chosen" : ""} onClick={() => setMode("weekly")}>
            {t("calendar.workloc.weeklyRepeat")}
          </button>
        </div>

        {mode === "date" ? (
          <label className="cal-field">
            <span>{t("calendar.workloc.date")}</span>
            <input type="date" value={selectedDate} required onChange={(e) => setSelectedDate(e.target.value)}/>
          </label>
        ) : (
          <fieldset className="cal-weekday-picker">
            <legend>{t("calendar.workloc.weekdays")}</legend>
            <div className="cal-weekday-chips">
              {WEEKDAYS.map((day) => (
                <button key={day} type="button" aria-pressed={weekdays.includes(day)}
                  className={`cal-chip-toggle ${weekdays.includes(day) ? "chosen" : ""}`}
                  onClick={() => toggleDay(day)}>{t(`calendar.workloc.day.${day}`)}</button>
              ))}
            </div>
          </fieldset>
        )}

        <label className="cal-field">
          <span>{t("calendar.workloc.location")}</span>
          <SelectControl value={kind} onChange={(e) => setKind(e.target.value as WorkLocationKind)}>
            <option value="office">{t("calendar.workloc.kind.office")}</option>
            <option value="home">{t("calendar.workloc.kind.home")}</option>
            <option value="building" disabled={buildings.length === 0}>{t("calendar.workloc.kind.building")}</option>
            <option value="custom">{t("calendar.workloc.kind.custom")}</option>
          </SelectControl>
        </label>

        {kind === "building" && (
          <label className="cal-field">
            <span>{t("calendar.admin.building")}</span>
            <SelectControl value={buildingId} required onChange={(e) => setBuildingId(e.target.value)}>
              {buildings.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </SelectControl>
          </label>
        )}

        {kind === "custom" && (
          <label className="cal-field">
            <span>{t("calendar.workloc.customLabel")}</span>
            <input value={label} required maxLength={200} placeholder={t("calendar.workloc.customPlaceholder")} onChange={(e) => setLabel(e.target.value)}/>
          </label>
        )}

        {problem && <p className="cal-problem" role="alert">{problem}</p>}
      </div>
      <div className="cal-dialog-actions">
        <button type="button" className="cal-text-button" disabled={saving || (mode === "weekly" && weekdays.length === 0)} onClick={() => void clear()}>
          {t("calendar.workloc.clear")}
        </button>
        <button type="submit" className="cal-filled" disabled={saving || (mode === "weekly" && weekdays.length === 0) || (kind === "building" && !buildingId) || (kind === "custom" && !label.trim())}>
          {t("calendar.save")}
        </button>
      </div>
    </form>
  </Modal>;
}
