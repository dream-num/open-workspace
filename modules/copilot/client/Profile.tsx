import { useEffect, useRef, useState, type ReactNode } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { download } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Download, Import, Lock } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { profileStyles, type ProfileInEffect, type ProfileItem } from "@open-workspace/copilot-contracts";

/*
 * The person's agent.md (COP-06, COP-07, SAT-03): each item with the value in effect and where it comes from, the ones
 * the organization locked shown locked with the reason, the organization's policy above them, and the person's own
 * values to change, import and export. What does not take effect is said, item by item.
 */

interface Read { profile: ProfileInEffect; markdown: { person: string; organization: string } }
interface Changed { profile: ProfileInEffect; skipped: { item: ProfileItem; reason: string }[]; problems: string[] }
const editable = ["name", "language", "style", "instructions"] as const;

export function Profile() {
  const t = useT();
  const [read, setRead] = useState<Read>();
  const [draft, setDraft] = useState<Partial<Record<ProfileItem, string>>>({});
  const [outcome, setOutcome] = useState<{ saved: boolean; lines: string[] }>();
  const [error, setError] = useState("");
  const picker = useRef<HTMLInputElement>(null);
  const load = () => callCapability<Read>("copilot.profile.read").then((answer) => {
    setRead(answer);
    setDraft(Object.fromEntries(editable.map((item) => [item, answer.profile.person[item] ?? ""])));
  }, (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)));
  useEffect(() => { void load(); }, []);
  if (!read) return <div className="cp-profile">{error ? <p role="status">{error}</p> : <LoadingBar label={t("copilot.loading")}/>}</div>;
  const { items, policy } = read.profile;

  const report = (changed: Changed) => {
    setOutcome({ saved: true, lines: [...changed.skipped.map(({ item, reason }) => t("copilot.profile.skipped", { item: t(`copilot.profile.${item}`), reason })), ...changed.problems] });
    void load();
  };
  const save = async () => {
    setOutcome(undefined);
    const changes = Object.fromEntries(editable.filter((item) => (draft[item] ?? "") !== (read.profile.person[item] ?? ""))
      .map((item) => [item, draft[item]?.trim() ? draft[item]!.trim() : null]));
    try {
      report(await callCapability<Changed>("copilot.profile.update", { scope: "person", items: changes }));
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
  };
  const importFile = async (file: File | undefined) => {
    if (!file) return;
    setOutcome(undefined);
    try {
      report(await callCapability<Changed>("copilot.profile.update", { scope: "person", markdown: await file.text() }));
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
  };

  const source = (item: ProfileItem) => <span className={`cp-source cp-source-${items[item].source}`}>
    {items[item].locked ? <><Lock size={14}/>{t("copilot.profile.locked", { reason: items[item].locked! })}</> : t(`copilot.profile.source.${items[item].source}`)}
  </span>;
  const field = (item: ProfileItem, control: (props: { id: string; disabled: boolean }) => ReactNode) => <div className="cp-field" data-item={item}>
    <label htmlFor={`cp-${item}`}>{t(`copilot.profile.${item}`)}</label>
    {control({ id: `cp-${item}`, disabled: Boolean(items[item].locked) })}
    <p className="cp-in-effect">{items[item].value !== undefined && items[item].source !== "person"
      ? t("copilot.profile.inEffect", { value: item === "style" ? t(`copilot.profile.style.${items[item].value}`) : items[item].value! }) : ""} {source(item)}</p>
  </div>;

  return <form className="cp-profile" onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <p className="cp-intro">{t("copilot.profile.intro")}</p>
    {policy && <section className="cp-policy" aria-label={t("copilot.profile.policy")}><h3>{t("copilot.profile.policy")}</h3><p>{policy.text}</p></section>}
    {field("name", (props) => <input {...props} value={draft.name ?? ""} maxLength={60} onChange={(event) => setDraft({ ...draft, name: event.target.value })}/>)}
    {field("language", (props) => <input {...props} value={draft.language ?? ""} maxLength={35} placeholder={t("copilot.profile.languagePlaceholder")}
      onChange={(event) => setDraft({ ...draft, language: event.target.value })}/>)}
    {field("style", (props) => <SelectControl {...props} value={draft.style ?? ""} onChange={(event) => setDraft({ ...draft, style: event.target.value })}>
      <option value="">{t("copilot.profile.style.inherit")}</option>
      {profileStyles.map((style) => <option key={style} value={style}>{t(`copilot.profile.style.${style}`)}</option>)}
    </SelectControl>)}
    {field("instructions", (props) => <textarea {...props} rows={8} value={draft.instructions ?? ""} placeholder={t("copilot.profile.instructionsPlaceholder")}
      onChange={(event) => setDraft({ ...draft, instructions: event.target.value })}/>)}
    {outcome && <div className="cp-outcome" role="status"><p>{t("copilot.profile.saved")}</p>{outcome.lines.map((line) => <p key={line} className="cp-skipped">{line}</p>)}</div>}
    {error && <p className="cp-error" role="alert">{error}</p>}
    <div className="cp-profile-actions">
      <button type="button" className="secondary" onClick={() => picker.current?.click()}><Import size={16}/>{t("copilot.profile.import")}</button>
      <button type="button" className="secondary" onClick={() => download(new Blob([read.markdown.person], { type: "text/markdown" }), "agent.md")}><Download size={16}/>{t("copilot.profile.export")}</button>
      <button type="submit" className="primary">{t("copilot.profile.save")}</button>
    </div>
    <input ref={picker} type="file" accept=".md,text/markdown,text/plain" hidden aria-label={t("copilot.profile.import")} onChange={(event) => { void importFile(event.target.files?.[0]); event.target.value = ""; }}/>
  </form>;
}
