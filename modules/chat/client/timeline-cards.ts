import type { ChatMessage } from "@open-workspace/chat-contracts";
import { errorText } from "@open-workspace/client-core/shell";
import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { chatApi } from "./api";

// One observer for the timeline. A batch finishing triggers another visibility check, including
// cards newly in range because the reader scrolled or a restricted card took less room.
export function useTimelineCards(
  conversation: string, scroller: RefObject<HTMLDivElement | null>, messages: ChatMessage[],
  setMessages: Dispatch<SetStateAction<ChatMessage[]>>, preservePosition: () => void,
) {
  const request = useRef<AbortController>(undefined);
  const [failure, setFailure] = useState("");
  useEffect(() => () => {
    request.current?.abort();
    request.current = undefined;
  }, [conversation]);

  useEffect(() => {
    const root = scroller.current;
    if (!root || failure || request.current || !messages.some(row => row.pendingCards)) return;
    const slots = root.querySelectorAll<HTMLElement>("[data-pending-cards]");
    if (!slots.length) return;
    let active = true;
    async function load(ids: string[]) {
      if (!active || request.current || !ids.length) return;
      const controller = new AbortController();
      request.current = controller;
      try {
        const cards = await chatApi.messageCards(conversation, ids, controller.signal);
        if (controller.signal.aborted) return;
        const resolved = new Map(cards.map(card => [card.id, card]));
        preservePosition();
        setMessages(current => current.map(row => {
          // Live edits, removals and cleared history take precedence over a late batch.
          if (!row.pendingCards || row.removed || !ids.includes(row.id)) return row;
          return { ...row, pendingCards: undefined, ...resolved.get(row.id) };
        }));
      } catch (error) {
        if (!controller.signal.aborted) setFailure(errorText(error));
      } finally {
        if (request.current === controller) request.current = undefined;
      }
    }
    if (typeof IntersectionObserver === "undefined") {
      void load(Array.from(slots, slot => slot.dataset.pendingCards!).slice(0, 50));
      return;
    }
    const observer = new IntersectionObserver(entries => {
      const visible = entries.filter(entry => entry.isIntersecting && entry.target.isConnected);
      void load(visible.slice(0, 50).map(entry => (entry.target as HTMLElement).dataset.pendingCards!));
    }, { root, rootMargin: "280px 0px" });
    for (const slot of slots) observer.observe(slot);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [conversation, scroller, messages, setMessages, preservePosition, failure]);
  return { failure, retry: () => setFailure("") };
}
