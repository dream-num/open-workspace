import type { ChatMessage, ConversationView } from "@open-workspace/chat-contracts";
import { errorText } from "@open-workspace/client-core/shell";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { chatApi } from "./api";

const pageSize = 100;
const batchSize = 3;

function deadline(root: ChatMessage) {
  const reply = root.replies?.latestReply;
  return Math.min(root.expiresAt ?? Infinity, reply?.state === "available" ? reply.expiresAt ?? Infinity : Infinity);
}

// A feed delta replaces just the affected conversation. Keep only pages authorized for the same view.
export function useHomeThreads(conversations: ConversationView[] | undefined) {
  const requests = useRef(new WeakMap<ConversationView, Map<number | undefined, Promise<ChatMessage[]>>>());
  const [results, setResults] = useState<Map<ConversationView, ChatMessage[]>>();
  const [error, setError] = useState("");
  const more = useRef<HTMLButtonElement>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [depth, setDepth] = useState(1);
  const [cutoff, setCutoff] = useState(0);

  // A history-off message can expire without a live event. Drop the stale page before fetching its replacement.
  useLayoutEffect(() => {
    let next = Infinity;
    for (const view of conversations ?? []) {
      const last = view.last?.expiresAt;
      if (last !== undefined && last > cutoff) next = Math.min(next, last);
      for (const root of results?.get(view) ?? []) next = Math.min(next, deadline(root));
    }
    if (!Number.isFinite(next)) return;
    let timer: number;
    function check() {
      window.clearTimeout(timer);
      const now = Date.now();
      if (now < next) {
        timer = window.setTimeout(check, Math.min(next - now, 2_147_483_000));
        return;
      }
      const kept = new Map(results);
      for (const [view, threads] of kept) {
        if (!threads.some(root => deadline(root) <= now)) continue;
        requests.current.delete(view);
        kept.set(view, threads.filter(root => deadline(root) > now));
      }
      setResults(kept);
      setCutoff(now);
    }
    check();
    document.addEventListener("visibilitychange", check);
    window.addEventListener("online", check);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("online", check);
    };
  }, [conversations, results, cutoff]);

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
          for (const root of page) if (deadline(root) > cutoff) roots.set(root.id, root);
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
  }, [conversations, depth, cutoff]);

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
