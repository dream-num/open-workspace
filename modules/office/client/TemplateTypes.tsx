import { useState } from "react";
import { ORG_TEMPLATE_KINDS, type LibraryManagement, type LibraryType, type OrgTemplateKind } from "@open-workspace/core/document-management";
import { describe, kindById } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { UserText } from "@open-workspace/client-core/text";
import { SelectControl } from "@open-workspace/client-core/ui/Select";

export function useDestinations(library: LibraryManagement) {
  const t = useT();
  return [
    ...(library.organization ? [{ id: "organization", name: t("office.admin.library.organization") }] : []),
    ...(library.deployment ? [{ id: "deployment", name: t("office.admin.library.deployment") }] : []),
    ...library.departments.map(department => ({ id: `department/${department.id}`, name: department.name })),
  ];
}

export function TemplateTypes({ library, refresh }: { library: LibraryManagement; refresh: (created?: LibraryType) => Promise<void> }) {
  const t = useT();
  const locale = useLocale();
  const [editing, setEditing] = useState<LibraryType>();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<OrgTemplateKind>("doc");
  const [rank, setRank] = useState(100);
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const destinations = useDestinations(library);
  const selected = target || destinations[0]?.id;
  function choose(type?: LibraryType) {
    setEditing(type);
    setName(type?.name ?? "");
    setKind(type?.kind ?? "doc");
    setRank(type?.position ?? 100);
    setTarget(type?.departmentId ? `department/${type.departmentId}` : type?.scope ?? "");
    setError("");
    setNotice("");
  }
  async function change(toggle?: LibraryType) {
    setError("");
    setNotice("");
    setBusy(true);
    try {
      const type = toggle ?? editing;
      const details = { name: name.trim(), position: rank };
      const result = type
        ? await callCapability<LibraryType>("office.template.type.update", {
          id: type.id, expectedVersion: type.version, ...(toggle ? { archived: !toggle.archived } : details),
        })
        : await callCapability<LibraryType>("office.template.type.create", {
          ...details, kind, ...(selected.startsWith("department/")
            ? { scope: "department", departmentId: selected.slice("department/".length) }
            : { scope: selected }),
        });
      await refresh(!type ? result : undefined);
      choose();
      setNotice(t("office.admin.library.success"));
    } catch (err) {
      setError(t(errorText(err)));
    } finally {
      setBusy(false);
    }
  }

  return <section className="odm-section odm-types">
    <h2>{t("office.admin.library.manage")}</h2>
    <p className="odm-muted">{t("office.admin.library.help")}</p>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {notice && <p className="ad-message" role="status">{notice}</p>}
    <form className="odm-card" onSubmit={event => { event.preventDefault(); void change(); }}>
      <div className="odm-row">
        <label htmlFor="odm-type-name">{t("office.admin.library.typeName")}</label>
        <input id="odm-type-name" className="ad-input" maxLength={60} value={name} onChange={e => setName(e.target.value)} required/>
      </div>
      <div className="odm-row">
        <label htmlFor="odm-type-audience">{t("office.admin.library.audience")}</label>
        <SelectControl id="odm-type-audience" className="ad-input" disabled={!!editing} value={selected} onChange={e => setTarget(e.target.value)}>
          {destinations.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </SelectControl>
      </div>
      <div className="odm-row">
        <label htmlFor="odm-type-editor">{t("office.admin.library.kind")}</label>
        <SelectControl id="odm-type-editor" className="ad-input" disabled={!!editing} value={kind} onChange={e => setKind(e.target.value as OrgTemplateKind)}>
          {ORG_TEMPLATE_KINDS.filter(kindById).map(id => <option key={id} value={id}>{describe(id, locale).label}</option>)}
        </SelectControl>
      </div>
      <div className="odm-row">
        <label htmlFor="odm-type-rank">{t("office.admin.library.rank")}</label>
        <input type="number" id="odm-type-rank" className="ad-input" min={0} max={9999} value={rank} onChange={e => setRank(Number(e.target.value))}/>
      </div>
      <div className="odm-inline">
        <button type="submit" className="ad-button primary" disabled={!selected || busy || !name.trim()}>
          {t(editing ? "office.admin.library.save" : "office.admin.library.create")}
        </button>
        {editing && <button type="button" className="ad-button" onClick={() => choose()}>{t("office.admin.library.cancel")}</button>}
      </div>
    </form>
    {library.types.map(type => <div className="odm-type-item" key={type.id}>
      <div>
        <strong><UserText>{type.name}</UserText></strong>
        <div className="odm-muted">{describe(type.kind, locale).label} · <UserText>{type.departmentId
          ? library.departments.find(dept => dept.id === type.departmentId)?.name : t(`office.admin.library.${type.scope}`)}</UserText>
          {type.archived && <> · {t("office.admin.library.retired")}</>}
        </div>
      </div>
      <div className="odm-inline">
        <button type="button" disabled={busy} className="ad-button" onClick={() => choose(type)}>{t("office.admin.library.edit")}</button>
        <button type="button" disabled={busy} className="ad-button" onClick={() => void change(type)}>
          {t(type.archived ? "office.admin.library.restore" : "office.admin.library.retire")}
        </button>
      </div>
    </div>)}
  </section>;
}
