import type { CSSProperties } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { textSizes, type FormSection, type FormTheme, type TextRole } from "@open-workspace/forms-contracts";

export function showSection(section: FormSection, count: number) {
  return count > 1 || Boolean(section.description || section.attachments?.length ||
    (section.title && section.title !== "Section 1") || section.titleFormat);
}

const roles: TextRole[] = ["header", "question", "body"];
const defaults = { header: 28, question: 15, body: 14 };

export function typography(theme: FormTheme) {
  const style: Record<string, string> = {};
  for (const role of roles) {
    const settings = theme.typography?.[role];
    if (settings?.size) style[`--fm-${role}-size`] = `${settings.size}px`;
    if (settings?.font) {
      style[`--fm-${role}-font`] = settings.font === "formal" ? 'Georgia, "Times New Roman", serif'
        : settings.font === "playful" ? '"Comic Sans MS", "Chalkboard SE", var(--ow-font-family-display), sans-serif'
          : "var(--ow-font-family-body, sans-serif)";
    }
  }
  return style as CSSProperties;
}

export function TextStyles({ theme, onChange }: { theme: FormTheme; onChange: (next: FormTheme) => void }) {
  const t = useT();
  const labels = { header: t("forms.style.header"), question: t("forms.style.question"), body: t("forms.style.body") };
  return (
    <div className="fm-col">
      <strong>{t("forms.builder.fontStyle")}</strong>
      {roles.map((role) => {
        const settings = theme.typography?.[role];
        const update = (patch: { font?: FormTheme["fontStyle"]; size?: number }) =>
          onChange({ ...theme, typography: { ...theme.typography, [role]: { ...settings, ...patch } } });
        return (
          <div key={role} className="fm-field">
            <label htmlFor={`fm-font-${role}`}>{labels[role]}</label>
            <div className="fm-text-style">
              <SelectControl id={`fm-font-${role}`} className="fm-select"
                value={settings?.font ?? theme.fontStyle ?? "default"}
                onChange={(e) => update({ font: e.target.value as FormTheme["fontStyle"] })}>
                <option value="default">{t("forms.builder.fontDefault")}</option>
                <option value="formal">{t("forms.builder.fontFormal")}</option>
                <option value="playful">{t("forms.builder.fontPlayful")}</option>
              </SelectControl>
              <SelectControl className="fm-select" aria-label={t("forms.style.size", { role: labels[role] })}
                value={settings?.size ?? defaults[role]} onChange={(e) => update({ size: Number(e.target.value) })}>
                {textSizes.map((size) => <option key={size} value={size}>{size}</option>)}
              </SelectControl>
            </div>
          </div>
        );
      })}
    </div>
  );
}
