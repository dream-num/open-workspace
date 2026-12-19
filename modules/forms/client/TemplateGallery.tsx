import { useMemo, useState, type CSSProperties } from "react";
import { translateText, useLocale, useT } from "@open-workspace/client-core/i18n";
import { NewMark } from "@open-workspace/client-core/shell";
import { formTemplates, localizeStarter, type FormTemplateDefinition } from "@open-workspace/forms-contracts";
import { templateName } from "./artwork";
import { TemplatePreview } from "./TemplatePreview";

const featured = ["event-registration", "customer-feedback", "expense-request", "knowledge-quiz", "employee-pulse"];

type Filter = "featured" | "all" | FormTemplateDefinition["category"];

export function TemplateGallery({ busy, onBlank, onCreate }: {
  busy: boolean;
  onBlank: () => void;
  onCreate: (id: string, title: string) => void;
}) {
  const t = useT();
  const [filter, setFilter] = useState<Filter>("featured");
  const filters: Record<Filter, string> = {
    featured: t("forms.gallery.featured"),
    all: t("forms.gallery.all", { count: formTemplates.length }),
    events: t("forms.gallery.events"),
    orders: t("forms.gallery.orders"),
    education: t("forms.gallery.education"),
    feedback: t("forms.gallery.feedback"),
    operations: t("forms.gallery.operations"),
    hr: t("forms.gallery.hr"),
  };
  const locale = useLocale();
  const starters = useMemo(() => locale === "zh-CN"
    ? formTemplates.map((tpl) => localizeStarter(tpl, locale))
    : formTemplates, [locale]);
  const templates = starters.filter((tpl) => {
    if (filter === "featured") return featured.includes(tpl.id);
    return filter === "all" || tpl.category === filter;
  });
  return (
    <>
      <div className="fm-gallery-filters" role="group" aria-label={t("forms.gallery.categories")}>
        {(Object.keys(filters) as Filter[]).map((key) => (
          <button type="button" key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>
            {filters[key]}
          </button>
        ))}
      </div>
      <div key={filter} className={filter === "featured" ? "fm-templates fm-featured" : "fm-templates"}>
        {filter === "featured" && (
          <button type="button" className="fm-template-card" disabled={busy} onClick={onBlank}>
            <div className="fm-template-preview"><NewMark size={56} /></div>
            <span className="fm-template-title">{t("forms.home.blankForm")}</span>
            <span className="fm-template-sub">{t("forms.home.blankSubtitle")}</span>
          </button>
        )}
        {templates.map((tpl) => {
          const name = templateName(tpl);
          const category = translateText(`forms.template.form.${tpl.id}.subtitle`, filters[tpl.category]);
          return (
            <button
              key={tpl.id}
              type="button"
              className="fm-template-card"
              style={{ "--fm-tpl-bg": tpl.theme.backgroundColor, "--fm-tpl-accent": tpl.theme.accentColor } as CSSProperties}
              disabled={busy}
              onClick={() => onCreate(tpl.id, name)}
            >
              <div className="fm-template-preview"><TemplatePreview template={tpl} /></div>
              <span className="fm-template-title">{name}</span>
              <span className="fm-template-sub">{t("forms.gallery.summary", { category, count: tpl.questions.length })}</span>
            </button>
          );
        })}
      </div>
    </>
  );
}
