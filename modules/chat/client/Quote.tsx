import { chatRoute, type MessageQuote } from "@open-workspace/chat-contracts";
import { useT } from "@open-workspace/client-core/i18n";

export function Quote({ quote, conversation, me, link }: { quote: MessageQuote; conversation: string; me: string; link?: boolean }) {
  const t = useT();
  if (quote.state === "unavailable") return <blockquote className="ch-quote">{t("chat.quote.unavailable")}</blockquote>;
  const author = quote.sender.kind === "person" && quote.sender.id === me ? t("chat.you") : quote.sender.name;
  const excerpt = quote.text || (quote.kind === "voice" ? t("chat.voice.message") : quote.kind === "meeting" ? t("chat.meeting") : t("chat.files"));
  const content = <><b>{author}</b><span dir="auto">{excerpt}</span></>;
  return <blockquote className="ch-quote">{link
    ? <a href={`#${chatRoute({ conversation, thread: quote.thread, message: quote.message })}`}>{content}</a>
    : content}</blockquote>;
}
