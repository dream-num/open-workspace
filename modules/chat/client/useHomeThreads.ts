import type { ChatMessage, ConversationView } from "@open-workspace/chat-contracts";
import { errorText } from "@open-workspace/client-core/shell";
import { useEffect, useRef, useState } from "react";
import { chatApi } from "./api";

const pageSize = 100;
const batchSize = 3;

// A feed delta replaces just the affected conversation. Keep only pages authorized for the same view.
export function useHomeThreads(conversations: ConversationView[] | undefined) {
  const requests = useRef(new WeakMap<ConversationView, Map<number | undefined, Promise<ChatMessage[]>>>());
  const [results, setResults] = useState<Map<ConversationView, ChatMessage[]>>();
  const [error, setError] = useState("");
  const more = useRef<HTMLButtonElement>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [depth, setDepth] = useState(1);

  useEffect(() => {
    const rooms = conversations?.filter(view => view.hasThreads) ?? [];
    let live = true;
    let problem = "";
    let remaining = false;
    const results = new Map<ConversationView, ChatMessage[]>();
    async function loadRoom(view: ConversationView) {
      const pages = requests.current.get(view) ?? new Map<number | undefined, Promise<ChatMessage[]>>();
      requests.current.set(view, pages);
      const roots = new Map<string, ChatMessage>();
      let before: number | undefined;
      // Keep the same depth when opening an older topic advances this room's read marker.
      for (let index = 0; live && index < depth; index++) {
        const pending = pages.get(before) ?? chatApi.threads({
          conversation: view.id, followedOnly: view.muted, includeLatestReply: true, before, limit: pageSize,
        });
        pages.set(before, pending);
        try {
          const page = await pending;
          for (const root of page) roots.set(root.id, root);
          const next = page.at(-1)?.replies?.lastPosition;
          if (page.length < pageSize || !next || (before !== undefined && next >= before)) break;
          before = next;
          if (index === depth - 1) remaining = true;
        } catch (failure) {
          pages.delete(before);
          problem = errorText(failure);
          break;
        }
      }
      results.set(view, [...roots.values()]);
    }
    async function load() {
      setLoading(true);
      for (let index = 0; live && index < rooms.length; index += batchSize) {
        await Promise.all(rooms.slice(index, index + batchSize).map(loadRoom));
      }
      if (live) {
        setResults(results);
        setHasMore(remaining);
        setError(problem);
        setLoading(false);
      }
    }
    void load();
    return () => { live = false; };
  }, [conversations, depth]);

  useEffect(() => {
    const target = more.current;
    if (!target || !hasMore || loading || error || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setDepth(value => value + 1);
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [hasMore, loading, results, error]);
  return { results, error, loading, more, hasMore, loadMore: () => setDepth(value => value + 1) };
}
