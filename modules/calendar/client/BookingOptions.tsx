import { useId, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Checkbox } from "@open-workspace/client-core/ui/Checkbox";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { Plus, X } from "@open-workspace/client-core/ui/icons";
import { Select } from "@open-workspace/client-core/ui/Select";
import { TextField } from "@open-workspace/client-core/ui/TextField";
import type { BookingQuestion } from "@open-workspace/calendar-contracts/booking";
import { bookingRequestId } from "./booking-request";

export function BookingQuestions({ questions, change }: { questions: BookingQuestion[]; change: (items: BookingQuestion[]) => void }) {
  const t = useT(), heading = useId();
  const [item, edit] = useState<BookingQuestion>();
  const close = () => edit(undefined);
  const phone = t("calendar.schedule.phone");
  const canAddPhone = !questions.some(q => q.type === "phone" && q.id !== item?.id);
  const adding = !item?.id;
  const label = item?.type === "phone" ? phone : item?.label.trim();
  function save() {
    if (!item || !label) return;
    const next = { ...item, label };
    change(adding ? [...questions, { ...next, id: bookingRequestId() }] : questions.map(q => q.id === next.id ? next : q));
    close();
  }
  return <div className="cs-questions">
    <div className="cs-chips">
      {[t("calendar.booking.first"), t("calendar.booking.last"), t("calendar.booking.email")].map(field => <span key={field}>{field}*</span>)}
      {questions.map(q => <span key={q.id}>
        <Button size="sm" onClick={() => edit(q)}>{q.type === "phone" ? phone : q.label}{q.required && "*"}</Button>
        <IconButton size="sm" icon={X} label={t("calendar.schedule.removeQuestion", { label: q.label })} onClick={() => change(questions.filter(item => item !== q))}/>
      </span>)}
    </div>
    <small>*{t("calendar.schedule.required")}</small>
    <Button variant="outlined" icon={Plus} disabled={questions.length >= 10}
      onClick={() => edit({ id: "", type: canAddPhone ? "phone" : "text", label: "", required: false })}>{t("calendar.schedule.addItem")}</Button>
    {item && <Modal className={`cs-option${item.type === "text" ? " cs-wide" : ""}`} labelledBy={heading} onClose={close}>
      <div onKeyDown={e => { if (e.key === "Enter" && e.target instanceof HTMLInputElement) { e.preventDefault(); save(); } }}>
        <h2 id={heading}>{t(adding ? "calendar.schedule.addItem" : "calendar.schedule.editItem")}</h2>
        <Select aria-label={t("calendar.schedule.itemType")} value={item.type} onChange={e => edit({ ...item, type: e.target.value === "phone" ? "phone" : "text" })}>
          {canAddPhone && <option value="phone">{phone}</option>}
          <option value="text">{t("calendar.schedule.customItem")}</option>
        </Select>
        {item.type === "text" && <TextField aria-label={t("calendar.schedule.question")} maxLength={120} value={item.label}
          onChange={e => edit({ ...item, label: e.target.value })}/>}
        <label><Checkbox checked={item.required} onChange={e => edit({ ...item, required: e.target.checked })}/>{t("calendar.schedule.required")}</label>
        <div className="dialog-actions"><Button onClick={close}>{t("calendar.cancel")}</Button>
          <Button disabled={!label} onClick={save}>{t(adding ? "calendar.schedule.add" : "calendar.save")}</Button></div>
      </div>
    </Modal>}
  </div>;
}

const presets = [0, 5, 10, 15, 30, 60, 1440];
const defaults = [1440, 10, 60, 30, 5];
const units = [1, 60, 1440, 10080];
function unitOf(minutes: number) {
  return [...units].reverse().find(unit => minutes > 0 && minutes % unit === 0) ?? 1;
}

export function BookingReminders({ leads, change }: { leads: number[]; change: (items: number[]) => void }) {
  const t = useT(), heading = useId();
  const [custom, setCustom] = useState<number>();
  const [amount, setAmount] = useState("1");
  const [unit, setUnit] = useState(1440);
  const [previous, setPrevious] = useState([1440]);
  const label = (minutes: number) => {
    if (!minutes) return t("calendar.schedule.atStart");
    const step = unitOf(minutes), count = minutes / step;
    return t("calendar.schedule.before", { time: t(step === 10080 ? "calendar.schedule.weeks" : step === 1440 ? "calendar.schedule.days" :
      step === 60 ? "calendar.schedule.hours" : "calendar.schedule.minutes", { count }) });
  };
  const close = () => setCustom(undefined);
  const value = Number(amount) * unit;
  const duplicate = leads.some((n, i) => i !== custom && n === value);
  const valid = amount !== "" && Number.isInteger(Number(amount)) && value >= 0 && value <= 40320 && !duplicate;
  function replace(index: number, minutes: number) {
    change(leads.map((n, i) => i === index ? minutes : n));
    close();
  }
  return <div className="cs-reminders">
    <label><Checkbox checked={!!leads.length} onChange={e => {
      if (!e.target.checked) setPrevious(leads);
      change(e.target.checked ? previous : []);
    }}/>{t("calendar.schedule.emailReminder")}</label>
    <small>{t("calendar.schedule.reminderHint")}</small>
    {leads.map((lead, i) => <div key={i} className="cs-lead">
      <Select aria-label={t("calendar.schedule.reminderTime", { count: i + 1 })} value={lead} onChange={e => {
        if (e.target.value !== "custom") { replace(i, Number(e.target.value)); return; }
        setUnit(unitOf(lead)); setAmount(String(lead / unitOf(lead))); setCustom(i);
      }}>
        {(presets.includes(lead) ? presets : [...presets, lead]).map(minutes =>
          <option key={minutes} value={minutes} disabled={lead !== minutes && leads.includes(minutes)}>{label(minutes)}</option>)}
        <option value="custom">{t("calendar.schedule.customReminderOption")}</option>
      </Select>
      {leads.length > 1 && <IconButton size="sm" icon={X} label={t("calendar.schedule.removeReminder")} onClick={() => change(leads.filter(n => n !== lead))}/>}
    </div>)}
    {!!leads.length && leads.length < 5 && <Button onClick={() => change([...leads, defaults.find(n => !leads.includes(n))!])}>{t("calendar.schedule.addReminder")}</Button>}
    {custom !== undefined && <Modal className="cs-option cs-wide" labelledBy={heading} onClose={close}>
      <div onKeyDown={e => {
        if (e.key === "Enter" && e.target instanceof HTMLInputElement) { e.preventDefault(); if (valid) replace(custom, value); }
      }}>
        <h2 id={heading}>{t("calendar.schedule.customReminder")}</h2>
        <div className="cs-lead">
          <TextField type="number" min={0} max={40320 / unit} aria-label={t("calendar.schedule.amount")} value={amount} onChange={e => setAmount(e.target.value)}/>
          <Select aria-label={t("calendar.schedule.unit")} value={unit} onChange={e => setUnit(Number(e.target.value))}>
            {units.map((n, index) => <option key={n} value={n}>{[t("calendar.schedule.minuteUnit"), t("calendar.schedule.hourUnit"),
              t("calendar.schedule.dayUnit"), t("calendar.schedule.weekUnit")][index]}</option>)}
          </Select>
        </div>
        {!valid && <small role="alert">{t(duplicate ? "calendar.schedule.duplicateReminder" : "calendar.schedule.invalidReminder")}</small>}
        <div className="dialog-actions"><Button onClick={close}>{t("calendar.cancel")}</Button>
          <Button disabled={!valid} onClick={() => replace(custom, value)}>{t("calendar.done")}</Button></div>
      </div>
    </Modal>}
  </div>;
}
