import { useT } from "@open-workspace/client-core/i18n";
import { UserText } from "@open-workspace/client-core/text";
import { meetingHighlightsPreview, personalReplyPreview, type WorkspaceRequest } from "@open-workspace/core/request";

export { meetingHighlightsPreview, personalReplyPreview };

export function ReplyBody({ request }: { request: WorkspaceRequest }) {
  const t = useT();
  const highlights = meetingHighlightsPreview(request);
  if (highlights !== undefined) return <section className="rq-prose"><h3>{t("identity.request.meeting.highlights")}</h3>
    {highlights === null ? <p role="alert">{t("identity.request.meeting.unavailable")}</p> : <p><UserText>{highlights}</UserText></p>}</section>;
  const text = personalReplyPreview(request);
  if (text === undefined) return null;
  return <section className="rq-prose"><h3>{t("identity.request.reply.body")}</h3>
    {text === null ? <p role="alert"><a href="#/chat/agent">{t("identity.request.reply.revise")}</a></p>
      : <p><UserText>{text}</UserText></p>}
  </section>;
}
