import { Suspense, useEffect, useState } from "react";
import { currentSession, sessionScope, useSession } from "@open-workspace/client-core/account";
import { appById, turnedOff } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useCover } from "@open-workspace/client-core/covers";
import { openFileDraft } from "@open-workspace/client-core/files/draft";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { Miniature } from "@open-workspace/client-core/Miniature";
import { can, contentRevision, type WorkspaceFile } from "@open-workspace/client-core/model";
import { download } from "@open-workspace/client-core/shell";
import { fileAsNow, readContent } from "@open-workspace/client-core/storage";
import { UserText } from "@open-workspace/client-core/text";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { Download, ExternalLink, Mail, ProgressActivity, Reply } from "@open-workspace/client-core/ui/icons";
import { coverTargetFor } from "@open-workspace/core/api";
import type { FileLabelSummary } from "@open-workspace/core/document-management";
import { portableSnapshot } from "@open-workspace/core/files";
import { conversationRoute, documentRoute } from "@open-workspace/core/navigation";
import { AttachmentIcon, attachmentMeta } from "./AttachmentCards";

function Preview({ file }: { file: WorkspaceFile }) {
  const cover = useCover(file);
  const preview = file.preview;
  const target = coverTargetFor(file);
  return <span className="cp-output-preview" data-whole={target?.whole} aria-hidden>
    {cover && cover.revision === contentRevision(file) ? <img src={cover.url} alt="" style={target?.ownBackground ? { background: cover.edge } : undefined}/>
      : preview && !preview.startsWith("data:") ? <Miniature kind={file.kind} preview={preview}/>
      : <AttachmentIcon file={file} size={48}/>}
  </span>;
}

const changes = ["files.file.saved", "files.file.changed", "files.file.deleted", "authorization.access.*", "authorization.protection.*", "drive.label.*", "drive.file.label.*"];

// The single-file read omits labels. Check them before mounting a cached cover or
// using a saved excerpt. The draft only needs the reference when a preview is denied.
async function resolveOutput(id: string, scope: string) {
  const file = await fileAsNow(id);
  if (!file || file.trashedAt) return null;
  if (!file.protected && can(file, "canDownload")) {
    const labels = await callCapability<FileLabelSummary[]>("drive.file.label.list", { id }).catch(() => undefined);
    if (labels && !labels.some(({ rules }) => rules?.noDownload || (rules && "noPreview" in rules && rules.noPreview))) {
      return { scope, file, downloadable: true };
    }
  }
  return { scope, file: { ...file, preview: undefined }, downloadable: false };
}

/** Only successful file-producing steps supply IDs. Resolve titles and covers under today's access. */
export function OutputFile({ id }: { id: string }) {
  const t = useT();
  const session = useSession();
  const scope = sessionScope(session);
  const [resolved, setResolved] = useState<Awaited<ReturnType<typeof resolveOutput>>>();
  const [version, update] = useState(0);
  const [choosing, choose] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState("");
  function refresh() {
    setResolved(undefined);
    setFailure("");
    choose(false);
    update(n => n + 1);
  }
  useLiveEvents(changes, event => {
    if (event.subject === id || !event.type.startsWith("files.")) refresh();
  }, refresh);
  useEffect(() => {
    if (!scope) return;
    let active = true;
    void resolveOutput(id, scope).then(result => {
      if (active) setResolved(result);
    }, () => { if (active) setResolved(null); });
    return () => { active = false; };
  }, [id, scope, version]);
  if (resolved === null) return <span role="status">{t("copilot.output.unavailable")}</span>;
  if (!resolved || resolved.scope !== scope || resolved.file.id !== id) return <LoadingBar label={t("copilot.loading")}/>;
  const { file } = resolved;
  async function save() {
    if (saving || !scope || scope !== sessionScope(currentSession())) return;
    setSaving(true);
    setFailure("");
    try {
      // Drive can change while the card is visible. Recheck before reading any bytes.
      const latest = await resolveOutput(id, scope);
      if (scope !== sessionScope(currentSession())) return;
      if (!latest?.downloadable) {
        refresh();
        setFailure(t("copilot.output.denied"));
        return;
      }
      const content = await readContent(id);
      if (scope !== sessionScope(currentSession())) return;
      const { name, kind, importName } = latest.file;
      if (content instanceof Blob) download(content, importName ?? name);
      else if (content == null) setFailure(t("copilot.output.empty"));
      else download(new Blob([portableSnapshot(kind, name, content)], { type: "application/json" }), name + ".univer.json");
    } catch {
      setFailure(t("copilot.output.failed"));
    } finally {
      setSaving(false);
    }
  }
  const mail = appById("mail");
  const chat = appById("chat");
  const email = mail && mail.state !== "planned" && !turnedOff(mail, session?.servicesOff);
  const Picker = chat && chat.state !== "planned" && !turnedOff(chat, session?.servicesOff) ? chat.conversationPicker : undefined;
  return <div className="cp-output" data-kind={file.kind}>
    <a className="cp-output-open" href={"#" + documentRoute(id)} target="_blank" rel="noopener noreferrer"
      aria-label={t("copilot.attachments.openFile", { name: file.name })}>
      <span className="cp-output-heading">
        <AttachmentIcon file={file} size={24}/>
        <span className="cp-output-title"><strong><UserText>{file.name}</UserText></strong>
          <small>{attachmentMeta(file, t("copilot.attachments.file"))}</small></span>
        <ExternalLink size={18} aria-hidden/>
      </span>
      {resolved.downloadable && <Preview file={file}/>}
    </a>
    {(resolved.downloadable || email || Picker) && <div className="cp-output-actions">
      {resolved.downloadable && <IconButton icon={saving ? ProgressActivity : Download} disabled={saving}
        label={t(saving ? "copilot.output.downloading" : "copilot.output.download")}
        aria-description={file.importName ?? (file.kind === "upload" ? file.name : file.name + ".univer.json")} onClick={() => void save()}/>}
      {email && <IconButton icon={Mail} label={t("copilot.output.email")} onClick={() => openFileDraft("/mail", file, resolved.scope)}/>}
      {Picker && <IconButton icon={Reply} className="cp-output-forward" label={t("copilot.output.chat")} onClick={() => choose(true)}/>}
    </div>}
    {failure && <div role="alert" className="cp-output-error">{failure}</div>}
    {choosing && Picker && <Suspense fallback={<LoadingBar placement="dialog"/>}>
      <Picker onClose={() => choose(false)} onFound={conversation => {
        choose(false);
        openFileDraft(conversationRoute(conversation), file, resolved.scope);
      }}/>
    </Suspense>}
  </div>;
}
