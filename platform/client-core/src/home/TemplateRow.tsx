import { useState } from "react";
import { TEMPLATE_SCOPES, type OrgTemplateSummary } from "@open-workspace/core/document-management";
import { describe, templateText, type FileKind } from "../apps";
import { nounParams, useLocale, useT } from "../i18n";
import { TemplatePicture } from "../covers";
import { Miniature } from "../Miniature";
import { nameFilter } from "../names";
import { NewMark } from "../shell";
import { UserText } from "../text";
import { Button } from "../ui/Button";
import { Eye } from "../ui/icons";
import { SelectControl } from "../ui/Select";
import { TextField } from "../ui/TextField";
import { Dialog } from "./dialogs";

interface Choice {
  id: string;
  title: string;
  detail: string;
  template?: OrgTemplateSummary;
}

export function TemplateRow({ made, published, expanded, disabledReason, create, usePublished }: {
  made: FileKind;
  published?: OrgTemplateSummary[];
  expanded: boolean;
  disabledReason?: string;
  create: (templateId?: string) => void;
  usePublished: (template: OrgTemplateSummary) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const kind = made.id;
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState("");
  const [type, setType] = useState("");
  const [preview, setPreview] = useState<string>();
  const matches = nameFilter(query, locale);
  const scopeName = (entry: OrgTemplateSummary) => entry.departmentName ?? t(`workspace.templates.scope.${entry.scope ?? "organization"}`);
  const typeId = (entry: OrgTemplateSummary) => entry.typeId ?? `category:${entry.category}`;
  const scoped = published?.filter(entry => !scope || scope === (entry.scope ?? "organization"));
  const types = new Map(scoped?.map(entry => [typeId(entry), `${entry.category} · ${scopeName(entry)}`]));
  const choices: Choice[] = scoped
    ? scoped.filter(entry => !type || typeId(entry) === type)
      .map(template => ({ id: template.id, title: template.title, detail: types.get(typeId(template))!, template }))
    : (made.templates ?? []).map(entry => ({
      id: entry.id, title: templateText(kind, entry, "name", locale), detail: templateText(kind, entry, "subtitle", locale),
    }));
  const shown = choices.filter(choice => matches([choice.title, choice.detail, choice.template?.description].join(" ")));
  const selected = shown.find(entry => entry.id === preview);
  const choose = (choice: Choice) => choice.template ? usePublished(choice.template) : create(choice.id);
  const picture = (choice: Choice) => choice.template
    ? <TemplatePicture key={choice.id} template={choice.template}/>
    : <Miniature kind={kind} templateId={choice.id}/>;

  return <>
    {expanded && (published?.length ?? choices.length) > 0 && <div className="ph-template-filters">
      <TextField type="search" aria-label={t("workspace.templates.search")} placeholder={t("workspace.templates.search")}
        value={query} onChange={event => setQuery(event.target.value)}/>
      {published && <>
        <SelectControl aria-label={t("workspace.templates.audience")} value={scope}
          onChange={event => { setScope(event.target.value); setType(""); }}>
          <option value="">{t("workspace.templates.allScopes")}</option>
          {TEMPLATE_SCOPES.filter(value => published.some(entry => (entry.scope ?? "organization") === value))
            .map(value => <option key={value} value={value}>{t(`workspace.templates.scope.${value}`)}</option>)}
        </SelectControl>
        <SelectControl aria-label={t("workspace.templates.type")} value={type} onChange={event => setType(event.target.value)}>
          <option value="">{t("workspace.templates.allTypes")}</option>
          {[...types].map(([id, label]) => <option dir="auto" key={id} value={id}>{label}</option>)}
        </SelectControl>
      </>}
    </div>}
    <div className={`ph-template-row ${expanded ? "expanded" : ""}`} role="tabpanel">
      {!published && !query.trim() && <button type="button" className="ph-template" disabled={!!disabledReason} title={disabledReason} onClick={() => create()}>
        <span className="ph-template-preview ph-template-blank"><NewMark size={56}/></span>
        <span className="ph-template-caption"><strong>{t("workspace.blankKind", nounParams(describe(kind, locale).label))}</strong></span>
      </button>}
      {!shown.length && (published || query.trim()) && <p className="ph-template-empty" role="status">
        {t(published?.length === 0 ? "workspace.templates.organizationEmpty" : "workspace.templates.noMatches")}
      </p>}
      {shown.map(choice => <div key={choice.id} className="ph-template-choice">
        <button type="button" className="ph-template" disabled={!!disabledReason}
          title={disabledReason || choice.template?.description || choice.title} onClick={() => choose(choice)}>
          <span className="ph-template-preview">{picture(choice)}</span>
          <span className="ph-template-caption"><strong><UserText>{choice.title}</UserText></strong><small><UserText>{choice.detail}</UserText></small></span>
        </button>
        {expanded && <button type="button" className="ph-template-peek" aria-label={t("workspace.templates.preview", { name: choice.title })}
          onClick={() => setPreview(choice.id)}><Eye size={18}/></button>}
      </div>)}
    </div>
    {selected && <Dialog title={selected.title} className="ph-template-dialog" onClose={() => setPreview(undefined)}>
      <p><UserText>{selected.detail}</UserText></p>
      <div className="ph-template-picture" data-frame={made.frame ?? "page"}>{picture(selected)}</div>
      {selected.template?.preview && <p><UserText>{selected.template.preview}</UserText></p>}
      {selected.template?.description && <p><UserText>{selected.template.description}</UserText></p>}
      <div className="dialog-actions">
        <Button variant="text" onClick={() => setPreview(undefined)}>{t("workspace.close")}</Button>
        <Button disabled={!!disabledReason} title={disabledReason} onClick={() => { setPreview(undefined); choose(selected); }}>{t("workspace.templates.use")}</Button>
      </div>
    </Dialog>}
  </>;
}
