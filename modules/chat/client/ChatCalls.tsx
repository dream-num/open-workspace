import { Suspense, useState } from "react";
import { appById } from "@open-workspace/client-core/apps";
import { formFactor } from "@open-workspace/client-core/form-factor";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { chatApi } from "./api";

const base = "/meet/call";
const routeOf = (call: string) => `${base}/${encodeURIComponent(call)}`;

/** The list, header and cards open one placement. Only a click can open it, never a shared Chat URL. */
export function useChatCalls(scope: string) {
  const meet = appById("meet");
  const ready = Boolean(meet && meet.state !== "planned");
  const CallWindow = meet?.embeddedPages?.call;
  const [request, setRequest] = useState<{ scope: string; route: string; key: number }>();
  // Leaving the placement puts a live room in the dock. Going Back must not start another join.
  if (request && request.scope !== scope) setRequest(undefined);
  function open(call: string) {
    const route = routeOf(call);
    if (!CallWindow || formFactor() === "mobile") location.hash = "#" + route;
    else setRequest(previous => ({ scope, route, key: (previous?.key ?? 0) + 1 }));
  }
  async function start(conversation: string, huddle: boolean) {
    // Request picture-in-picture while the click still has activation, before the server answers.
    const opening = CallWindow && formFactor() !== "mobile"
      ? { scope, route: base + "?starting", key: (request?.key ?? 0) + 1 } : undefined;
    if (opening) setRequest(opening);
    try {
      const started = await chatApi.startCall(conversation, huddle);
      const route = routeOf(started.call.id);
      if (opening) setRequest(current => current === opening ? { ...opening, route } : current);
      else location.hash = "#" + route;
    } catch (error) {
      if (opening) setRequest(current => current === opening ? undefined : current);
      throw error;
    }
  }
  const placement = ready && CallWindow && <Suspense fallback={request ? <LoadingBar placement="dialog"/> : null}>
    <CallWindow key={request?.key} base={base} route={request?.route ?? base}/>
  </Suspense>;
  return { ready, open, start, placement };
}
