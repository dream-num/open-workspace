import { Suspense, useEffect, useState } from "react";
import { sessionScope, useSession } from "@open-workspace/client-core/account";
import { appById, turnedOff } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useCover } from "@open-workspace/client-core/covers";
import { openFileDraft } from "@open-workspace/client-core/files/draft";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { Miniature } from "@open-workspace/client-core/Miniature";
import { can, contentRevision, type WorkspaceFile } from "@open-workspace/client-core/model";
import { fileAsNow } from "@open-workspace/client-core/storage";
import { UserText } from "@open-workspace/client-core/text";
import { Button } from "@open-workspace/client-core/ui/Button";
import { ExternalLink, Mail, MessagesSquare, ProgressActivity } from "@open-workspace/client-core/ui/icons";
import type { FileLabelSummary } from "@open-workspace/core/document-management";
import { conversationRoute, documentRoute } from "@open-workspace/core/navigation";
import { AttachmentIcon, attachmentMeta } from "./AttachmentCards";

function Preview({ file }: { file: WorkspaceFile }) {
  const cover = useCover(file);
  const preview = file.preview;
  return <span className="cp-output-preview" aria-hidden>
    {cover && cover.revision === contentRevision(file) ? <img src={cover.url} alt=""/>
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
      return { scope, file, preview: true };
    }
  }
  return { scope, file: { ...file, preview: undefined }, preview: false };
}

/** Only successful file-producing steps supply IDs. Resolve titles and covers under today's access. */
export function OutputFile({ id }: { id: string }) {
  const t = useT();
  const session = useSession();
  const scope = sessionScope(session);
  const [resolved, setResolved] = useState<Awaited<ReturnType<typeof resolveOutput>>>();
  const [version, update] = useState(0);
  const [choosing, choose] = useState(false);
  function refresh() {
    setResolved(undefined);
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
  if (!resolved || resolved.scope !== scope || resolved.file.id !== id) return <ProgressActivity className="cp-spin" size={18}/>;
  const { file } = resolved;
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
      {resolved.preview && <Preview file={file}/>}
    </a>
    {(email || Picker) && <div className="cp-output-actions">
      {email && <Button icon={Mail} variant="text" onClick={() => openFileDraft("/mail", file, resolved.scope)}>{t("copilot.output.email")}</Button>}
      {Picker && <Button icon={MessagesSquare} variant="text" onClick={() => choose(true)}>{t("copilot.output.chat")}</Button>}
    </div>}
    {choosing && Picker && <Suspense fallback={<ProgressActivity className="cp-spin" size={18}/>}>
      <Picker onClose={() => choose(false)} onFound={conversation => {
        choose(false);
        openFileDraft(conversationRoute(conversation), file, resolved.scope);
      }}/>
    </Suspense>}
  </div>;
}
