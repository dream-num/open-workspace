import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { imageEmojiUrl, type ChatPerson } from "@open-workspace/chat-contracts";
import { blocks, textColors, type Inline, type Mention } from "@open-workspace/chat-contracts/text";
import type { ReactNode } from "react";
import { animatedEmoji, emojiText } from "./AnimatedEmoji";

/*
 * A message's text, drawn from the fixed set of marks (CHAT-015): elements of the page's own, never HTML from the
 * sender. A link shows where it goes and opens apart; a mention shows the person's name as the workspace knows it.
 */

function inline(nodes: Inline[], people: Map<string, ChatPerson>, me: string, key = ""): ReactNode[] {
  return nodes.map((node, index): ReactNode => {
    const id = `${key}${index}`;
    switch (node.type) {
      case "text": return emojiText(node.text);
      case "bold": return <strong key={id}>{inline(node.children, people, me, `${id}.`)}</strong>;
      case "italic": return <em key={id}>{inline(node.children, people, me, `${id}.`)}</em>;
      case "underline": return <u key={id}>{inline(node.children, people, me, `${id}.`)}</u>;
      case "color": return <span key={id} data-chat-color={textColors[node.mark]}>{inline(node.children, people, me, `${id}.`)}</span>;
      case "strike": return <s key={id}>{inline(node.children, people, me, `${id}.`)}</s>;
      case "code": return <code key={id}>{node.text}</code>;
      case "link": return <a key={id} href={node.href} target="_blank" rel="noopener noreferrer nofollow" title={node.href}>{node.text}</a>;
      case "mention": {
        const user = node.ref.kind === "person" ? node.ref.id : undefined;
        const person = user ? people.get(user) : undefined;
        return <span key={id} className={`ch-mention ${user === me ? "me" : ""}`} data-user={user}>{user && <PersonChip id={user} name={person?.name} picture={person?.picture} size={16} avatarOnly defer/>}@{person?.name ?? node.text.replace(/^@/, "")}</span>;
      }
      case "everyone": return <span key={id} className="ch-mention all">{node.text}</span>;
    }
  });
}

export function MessageText({ text, mentions, everyone, people, me }: { text: string; mentions: Mention[]; everyone: boolean; people: Map<string, ChatPerson>; me: string }) {
  return <div className={animatedEmoji.includes(text.trim()) || imageEmojiUrl(text.trim()) ? "ch-text ch-solo-emoji" : "ch-text"}>
    {blocks(text, mentions, everyone).map((block, index) => block.type === "code" ? <pre key={index}><code>{block.text}</code></pre>
      : block.type === "list" ? (block.ordered
        ? <ol key={index}>{block.items.map((item, at) => <li key={at}>{inline(item, people, me, `${index}.${at}.`)}</li>)}</ol>
        : <ul key={index}>{block.items.map((item, at) => <li key={at}>{inline(item, people, me, `${index}.${at}.`)}</li>)}</ul>)
      : block.quote ? <blockquote key={index}>{inline(block.children, people, me, `${index}.`)}</blockquote>
      : <p key={index}>{inline(block.children, people, me, `${index}.`)}</p>)}
  </div>;
}
