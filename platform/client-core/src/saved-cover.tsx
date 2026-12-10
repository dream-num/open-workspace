import { useEffect, useState, type ReactNode } from "react";
import { routes } from "@open-workspace/core/api";
import { sessionScope, useSession } from "./account";
import { useLiveEvents } from "./live";

/** Resolve module-owned file revisions on the server for the current viewer. */
export function SavedFileCover({ id, module, protectedFile, children }: {
  id: string; module: "sites" | "forms"; protectedFile?: boolean; children: ReactNode;
}) {
  const scope = sessionScope(useSession());
  const [change, refresh] = useState(0);
  const update = () => refresh(n => n + 1);
  const types = module === "sites" ? ["sites.project.*", "sites.release.*"] : ["forms.form.*"];
  useLiveEvents([...types, "authorization.access.*", "authorization.protection.*", "drive.label.*", "drive.file.label.*", "files.file.changed", "files.file.deleted"], event => {
    const data = event.data as { fileId?: string; fields?: string[] };
    if (event.type === "files.file.changed" && !data?.fields?.some(field => field === "parentId" || field === "trashedAt" || field === "protected")) return;
    if (event.subject === id || data?.fileId === id || !event.type.startsWith(module + ".")) update();
  }, update);
  if (!scope || protectedFile) return <>{children}</>;
  return <CoverImage key={JSON.stringify([scope, id, change])} id={id} change={change}>{children}</CoverImage>;
}

function CoverImage({ id, change, children }: { id: string; change: number; children: ReactNode }) {
  const [attempt, retry] = useState(0);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  useEffect(() => {
    if (state !== "failed" || attempt >= 3) return;
    const timer = window.setTimeout(() => { setState("loading"); retry(n => n + 1); }, 5000 * (attempt + 1));
    return () => window.clearTimeout(timer);
  }, [state, attempt]);
  return <>
    {state !== "ready" && children}
    <img className="file-cover" alt="" draggable={false} loading="lazy" style={state === "ready" ? undefined : { position: "absolute", opacity: 0, pointerEvents: "none" }}
      src={routes.fileCover(encodeURIComponent(id)) + "?v=" + change + "&retry=" + attempt}
      onLoad={() => setState("ready")} onError={() => setState("failed")}/>
  </>;
}
