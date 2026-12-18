import { useId, useMemo, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Card } from "@open-workspace/client-core/ui/Card";
import { TextArea } from "@open-workspace/client-core/ui/TextArea";
import { documentRoute } from "@open-workspace/core/navigation";
import { capability, useOffered } from "./availability";
import { CodeBlock } from "./Answer";
import { previewDocument } from "./preview-document";

export default function PagePreview({ html }: { html: string }) {
  const t = useT();
  const label = useId();
  const offered = useOffered(capability("sites.project.create"));
  const [expanded, expand] = useState(false);
  const [source, setSource] = useState(html);
  const [editing, edit] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [failed, fail] = useState(false);
  const [site, setSite] = useState<string>();
  const page = useMemo(() => previewDocument(source), [source]);
  const title = page?.title || t("copilot.visual.page");
  async function save() {
    if (!page || saving || site || offered !== true) return;
    setSaving(true);
    fail(false);
    try {
      const result = await callCapability<{ id: string }>(capability("sites.project.create"), {
        name: title, files: [{ path: "index.html", content: page.html }],
      });
      setSite(result.id);
    } catch { fail(true); }
    finally { setSaving(false); }
  }
  if (!page) return <CodeBlock language="html" source={source} complete/>;
  const content = <>
    <div className="cp-view-head">
      <strong id={label}>{title}</strong>
      <Button size="sm" onClick={() => expand(!expanded)}>{t(expanded ? "copilot.visual.close" : "copilot.visual.expand")}</Button>
    </div>
    {editing === undefined
      ? <iframe sandbox="" referrerPolicy="no-referrer" title={title} srcDoc={page.html}/>
      : <TextArea label={t("copilot.visual.source")} rows={13} spellCheck={false} value={editing} maxLength={48000} onChange={e => edit(e.target.value)}/>}
    <small>{t(page.filtered ? "copilot.visual.filtered" : "copilot.visual.sandbox")}</small>
    <div className="cp-card-actions">
      {editing === undefined ? <>
        <Button size="sm" variant="outlined" disabled={saving} onClick={() => edit(source)}>{t("copilot.visual.edit")}</Button>
        {site ? <Button size="sm" href={"#" + documentRoute(site)}>{t("copilot.visual.open")}</Button>
          : offered !== null && <Button size="sm" variant="filled" title={typeof offered === "string" ? offered : undefined}
            disabled={saving || offered !== true} onClick={() => void save()}>{t("copilot.visual.save")}</Button>}
      </> : <>
        <Button size="sm" onClick={() => { edit(undefined); fail(false); }}>{t("copilot.visual.cancel")}</Button>
        <Button size="sm" variant="filled" onClick={() => {
          if (!previewDocument(editing)) { fail(true); return; }
          if (editing !== source) setSite(undefined);
          setSource(editing);
          fail(false);
          edit(undefined);
        }}>{t("copilot.visual.apply")}</Button>
      </>}
    </div>
    {failed && <p className="cp-error" role="status">{t(editing === undefined ? "copilot.visual.saveFailed" : "copilot.visual.invalid")}</p>}
  </>;
  return expanded
    ? <Modal className="cp-preview-dialog" labelledBy={label} onClose={() => expand(false)}><div className="cp-visual cp-page-preview">{content}</div></Modal>
    : <Card className="cp-visual cp-page-preview" data-compact={source.length < 420 && editing === undefined}>{content}</Card>;
}
