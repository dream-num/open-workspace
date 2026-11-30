import { useT } from "@open-workspace/client-core/i18n";
import { UserText } from "@open-workspace/client-core/text";
import { personalReplyPreview, type WorkspaceRequest } from "@open-workspace/core/request";

export { personalReplyPreview };

export function ReplyBody({ request }: { request: WorkspaceRequest }) {
  const t = useT();
  const text = personalReplyPreview(request);
  if (text === undefined) return null;
  return <><h2>{t("identity.request.reply.body")}</h2>
    {text === null ? <p role="alert"><a href="#/chat/agent">{t("identity.request.reply.revise")}</a></p>
      : <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}><UserText>{text}</UserText></p>}
  </>;
}
