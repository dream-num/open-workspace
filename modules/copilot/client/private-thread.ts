import { copilotRunStarted, copilotSessionRemoved } from "@open-workspace/copilot-contracts";
import { sessionScope, useSession } from "@open-workspace/client-core/account";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { useEffect, useMemo } from "react";
import { createConversationStore } from "./store";

function thread(scope: string | undefined, session: string) {
  const store = createConversationStore("private");
  let pending: Promise<void> | undefined;
  const load = () => {
    if (scope && session && !pending) pending = store.open(session).finally(() => { pending = undefined; });
    return pending;
  };
  return { scope, session, store, load };
}

// Only the current person's thread is shared by Chat and the call controls.
let current: ReturnType<typeof thread> | undefined;

export function usePrivateThread(session: string) {
  const scope = sessionScope(useSession());
  const target = useMemo(() => {
    if (!scope || !session) return thread(undefined, "");
    if (current?.scope !== scope || current.session !== session) current = thread(scope, session);
    return current;
  }, [scope, session]);
  const state = target.store.useConversation();
  useEffect(() => { void target.load(); }, [target]);
  useLiveEvents(scope && session ? [copilotRunStarted, copilotSessionRemoved] : [], event => {
    if (event.subject !== session) return;
    if (event.type === copilotSessionRemoved) { target.store.startOver(); return; }
    if (!state.turns.some(t => t.run.id === (event.data as { run?: string }).run)) void target.load();
  }, () => void target.load());
  return { scope: target.scope, store: target.store, hasTurns: state.turns.length > 0, hasSources: state.turns.some(turn => turn.run.sourceSelection?.length), ready: Boolean(scope && state.session === session), load: target.load, error: state.error };
}
