import type { MessageQuote } from "@open-workspace/chat-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import { conversationHref, useHomePane } from "./home-pane";

export function Quote({ quote, me, conversation }: { quote: MessageQuote; me: string; conversation?: string }) {
  const t = useT();
  const inHome = useHomePane();
  if (quote.state === "unavailable") return <blockquote className="ch-quote">{t("chat.quote.unavailable")}</blockquote>;
  const author = quote.sender.kind === "person" && quote.sender.id === me ? t("chat.you") : quote.sender.name;
  const excerpt = quote.text || (quote.kind === "voice" ? t("chat.voice.message") : quote.kind === "meeting" ? t("chat.meeting") : t("chat.files"));
  const content = <><b>{author}</b><span dir="auto">{excerpt}</span></>;
  return <blockquote className="ch-quote">{conversation
    ? <a href={conversationHref({ conversation, thread: quote.thread, message: quote.message }, inHome)}>{content}</a>
    : content}</blockquote>;
}
