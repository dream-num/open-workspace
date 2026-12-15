import { useRef, useState } from "react";
import { localeNames, useLocale, useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { interfaceLanguages } from "@open-workspace/core/localization";

export function LanguageChooser({ options, value, onChoose, onClose }: {
  options: string[]; value: string; onChoose: (language: string) => void; onClose: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState(value);
  const names = new Intl.DisplayNames(locale, { type: "language" });
  const needle = query.trim().toLocaleLowerCase(locale);
  const matches = options.filter(tag => [tag, localeNames[tag], names.of(tag)].some(name => name?.toLocaleLowerCase(locale).includes(needle)));
  return <Modal className="lr-chooser" labelledBy="lr-choose-title" onClose={onClose} focus={search}>
    <h2 id="lr-choose-title">{t("localization.chooseLanguage")}</h2>
    <input type="search" ref={search} aria-label={t("localization.searchLanguage")} placeholder={t("localization.searchLanguage")} value={query} onChange={event => setQuery(event.target.value)}/>
    <div className="lr-choices">
      {matches.map(tag => <button type="button" key={tag} lang={tag} aria-pressed={chosen === tag} onClick={() => setChosen(tag)}>{localeNames[tag] ?? tag}</button>)}
      {!matches.length && <p role="status">{t("localization.noLanguages")}</p>}
    </div>
    <div className="dialog-actions">
      <button type="button" className="text-button" onClick={onClose}>{t("localization.cancel")}</button>
      <button type="button" className="text-button" disabled={chosen === value || !options.includes(chosen)} onClick={() => onChoose(chosen)}>{t("localization.save")}</button>
    </div>
  </Modal>;
}

export function FormatRegion({ value, disabled, onChange }: { value: string; disabled: boolean; onChange: (value: string) => void }) {
  const t = useT();
  const locale = useLocale();
  const [custom, setCustom] = useState(false);
  const names = new Intl.DisplayNames(locale, { type: "language" });
  const manual = custom || !interfaceLanguages.some(language => language.tag === value);
  return <>
    <SelectControl id="formatLocale" value={manual ? "" : value} disabled={disabled} onChange={event => {
      const tag = event.target.value;
      setCustom(!tag);
      if (tag) onChange(tag);
    }}>
      {interfaceLanguages.map(({ tag }) => <option key={tag} value={tag}>{names.of(tag)}</option>)}
      <option value="">{t("localization.otherFormatRegion")}</option>
    </SelectControl>
    {manual && <input className="lr-custom-region" aria-label={t("localization.customFormatRegion")} placeholder={t("localization.customFormatRegion")} maxLength={64} required value={value} disabled={disabled} onChange={event => onChange(event.target.value)}/>}
  </>;
}
