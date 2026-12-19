import { useEffect, useRef, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { appById, turnedOff } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { FolderKanban } from "@open-workspace/client-core/ui/icons";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { PROJECT_CAPABILITIES, PROJECT_EVENTS, type ProjectSuggestion } from "@open-workspace/core/projects";

const changes = ["authorization.access.changed", PROJECT_EVENTS.goalCreated, PROJECT_EVENTS.goalUpdated, PROJECT_EVENTS.goalArchived,
  PROJECT_EVENTS.goalReopened, PROJECT_EVENTS.goalRemoved];

/** Use the same inline object in the editable draft and its permission-checked history. */
export function ProjectChip({ mention, href }: { mention: string; href?: string }) {
  const name = mention.slice(1);
  const content = <><FolderKanban size={16} aria-hidden/><span>{name}</span></>;
  return href ? <a className="cp-inline-project" title={name} href={href}>{content}</a>
    : <span className="cp-inline-project" title={name}>{content}</span>;
}

interface Page {
  suggestions: ProjectSuggestion[];
  nextCursor?: { updatedAt: number; id: string };
}

interface Matches {
  key: string;
  rows: ProjectSuggestion[];
  loading?: boolean;
  failed?: boolean;
  more?: boolean;
}

// Keep only ids in this tab. Every open, including recent picks, goes through the
// server so another workspace, an archived title or a revoked grant cannot leak.
function recent(scope: string): string[] {
  try {
    const ids: unknown = JSON.parse(sessionStorage.getItem("ows.projectMentions." + scope) ?? "[]");
    if (Array.isArray(ids)) return ids.filter(id => typeof id === "string").slice(0, 6);
  } catch { /* Tab storage is optional. */ }
  return [];
}

export function rememberProject(scope: string | undefined, id: string) {
  if (!scope) return;
  const ids = [id, ...recent(scope).filter(other => other !== id)].slice(0, 6);
  try { sessionStorage.setItem("ows.projectMentions." + scope, JSON.stringify(ids)); } catch { /* Storage disabled. */ }
}

export function useMatchingProjects(query: string | undefined, scope: string | undefined, preview = false) {
  const session = useSession(), app = appById("projects");
  const available = Boolean(scope && app && session && !turnedOff(app, session.servicesOff));
  const enabled = available && query !== undefined;
  const [version, setVersion] = useState(0);
  const [data, setData] = useState<Matches>();
  const load = useRef<() => void>(undefined);
  const refresh = () => setVersion(v => v + 1);
  useLiveEvents(enabled ? changes : [], refresh, reason => { if (reason !== "subscribed") refresh(); });
  const term = query?.trim();
  const key = JSON.stringify([scope, term, version, preview]);
  useEffect(() => {
    if (!enabled || !scope) { setData(undefined); return; }
    const controller = new AbortController();
    const recentIds = term ? [] : recent(scope);
    const limit = preview ? 2 : 20;
    let cursor: Page["nextCursor"];
    let pending = false;
    const matches = new Map<string, ProjectSuggestion>();
    const fetchPage = async () => {
      if (pending || controller.signal.aborted) return;
      pending = true;
      setData({ key, rows: [...matches.values()], loading: true });
      try {
        const page = await callCapability<Page>(PROJECT_CAPABILITIES.goalList,
          { suggest: true, query: term, limit, recentIds, suggestionCursor: cursor }, { signal: controller.signal });
        if (controller.signal.aborted) return;
        for (const project of page.suggestions) matches.set(project.id, project);
        cursor = page.nextCursor;
        if (!cursor) load.current = undefined;
        setData({ key, rows: [...matches.values()], more: Boolean(cursor) });
      } catch {
        if (!controller.signal.aborted) setData({ key, rows: [...matches.values()], failed: true });
      } finally { pending = false; }
    };
    const timer = window.setTimeout(() => {
      load.current = fetchPage;
      void fetchPage();
    }, term ? 140 : 0);
    return () => { clearTimeout(timer); controller.abort(); load.current = undefined; };
  }, [enabled, key, scope, term, preview]);
  const page = enabled && data?.key === key ? data : undefined;
  const next = () => load.current?.();
  return {
    available, preview, key, rows: page?.rows ?? [], loading: enabled && (!page || page.loading),
    more: page?.more, failed: page?.failed, next,
    scroll: (list: HTMLElement) => {
      if (!preview && page?.more && list.scrollHeight - list.scrollTop - list.clientHeight < 90) next();
    },
  };
}
