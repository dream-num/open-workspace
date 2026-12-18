import { useMemo, useRef, useState, type CSSProperties } from "react";
import { translateText, useLocale, useT } from "@open-workspace/client-core/i18n";
import { NewMark } from "@open-workspace/client-core/shell";
import { CircleChevronDown } from "@open-workspace/client-core/ui/icons";
import { formTemplates, localizeStarter, type FormQuestion, type FormTemplateDefinition, type FormTheme } from "@open-workspace/forms-contracts";

// Resolve a stored key only against bundled assets. The browser loads an image when it is displayed.
const images = import.meta.glob<string>("./headers/*.webp", { eager: true, query: "?url&no-inline", import: "default" });

function artwork(theme: FormTheme) {
  if (theme.headerImageUrl || !theme.headerArtwork) return;
  return images[`./headers/${theme.headerArtwork}.webp`];
}

function templateName(template: FormTemplateDefinition) {
  return translateText(`forms.template.form.${template.id}.name`, template.name);
}

export function FormArtwork({ theme }: { theme: FormTheme }) {
  const src = artwork(theme);
  return src ? <img className="fm-header-art" src={src} alt="" /> : null;
}

export function ArtworkPicker({ theme, onChange }: { theme: FormTheme; onChange: (theme: FormTheme) => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const current = artwork(theme);
  const trigger = useRef<HTMLButtonElement>(null);
  const choose = (headerArtwork: FormTheme["headerArtwork"]) => {
    onChange({ ...theme, headerImageUrl: "", headerArtwork });
    setOpen(false);
    trigger.current?.focus();
  };
  return (
    <div className="fm-col">
      <div className="fm-row">
        <button ref={trigger} type="button" className="fm-btn fm-btn-pill" aria-expanded={open} onClick={() => setOpen(!open)}>
          {current ? t("forms.builder.changeArt") : t("forms.builder.chooseArt")}
        </button>
        {current && (
          <button type="button" className="fm-btn" onClick={() => choose(null)}>
            {t("forms.builder.removeArt")}
          </button>
        )}
      </div>
      {open && (
        <div className="fm-art-picker">
          {formTemplates.map((template) => (
            <button
              type="button"
              key={template.id}
              title={templateName(template)}
              aria-pressed={current === artwork(template.theme)}
              onClick={() => choose(template.id)}
            >
              <img src={artwork(template.theme)} alt={templateName(template)} loading="lazy" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function PreviewAnswer({ question }: { question: FormQuestion }) {
  if (question.type === "rating" || question.type === "linear_scale") {
    const stars = question.type === "rating";
    const count = stars ? question.ratingMax ?? 5 : (question.scaleMax ?? 5) - (question.scaleMin ?? 1) + 1;
    return (
      <span className="fm-mini-scale">
        {Array.from({ length: count }, (_, i) => stars
          ? <span key={i}>★</span>
          : <span className="fm-mini-radio" key={i} />)}
      </span>
    );
  }
  if (question.type === "dropdown") {
    return (
      <span className="fm-mini-options fm-mini-select">
        <span>{question.options?.[0]?.label}</span>
        <CircleChevronDown size={14} />
      </span>
    );
  }
  if (question.options?.length) {
    return (
      <span className="fm-mini-options">
        {question.options.slice(0, 2).map((option) => (
          <span key={option.id}>
            <span className={question.type === "checkboxes" ? "fm-mini-checkbox" : "fm-mini-radio"} />
            {option.label}
          </span>
        ))}
      </span>
    );
  }
  return <span className="fm-mini-line" />;
}

function TemplatePreview({ template, name }: { template: FormTemplateDefinition; name: string }) {
  // Match the saved form cover: title and first two questions in the first section.
  const questions = template.questions.filter((question) => question.sectionId === template.sections[0].id).slice(0, 2);
  return (
    <div className="fm-template-preview" aria-hidden="true">
      <div className="fm-mini-page">
        <img src={artwork(template.theme)} alt="" loading="lazy" />
        <div className="fm-mini-title">{name}</div>
        {questions.map((question) => (
          <div className="fm-mini-question" key={question.id}>
            <div>
              <span>{question.title}</span>
              {question.required && <span className="fm-mini-required">*</span>}
            </div>
            <PreviewAnswer question={question} />
          </div>
        ))}
      </div>
    </div>
  );
}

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
              <TemplatePreview template={tpl} name={name} />
              <span className="fm-template-title">{name}</span>
              <span className="fm-template-sub">{t("forms.gallery.summary", { category, count: tpl.questions.length })}</span>
            </button>
          );
        })}
      </div>
    </>
  );
}
