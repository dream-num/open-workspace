import { useEffect, useState } from "react";
import { isSuiteEnabled, useSession } from "./account";
import { apps, turnedOff, type AppManifest } from "./apps";

/**
 * Shared resolution and grouping of personal account pages (`AppManifest.account`) used by both the top-right
 * Account popover (`AccountPanel`) and the persistent left navigation inside personal settings pages (`AccountShell`).
 */

export type AccountSectionId = "account" | "agents" | "more";

const ACCOUNT_ORDER: readonly string[] = ["settings", "security", "notifications"];
const AGENT_ORDER: readonly string[] = ["agent", "agents", "connect", "connections", "my-learning"];

const ACCOUNT_SET = new Set(ACCOUNT_ORDER);
const AGENT_SET = new Set(AGENT_ORDER);

export function accountSectionOf(app: AppManifest): AccountSectionId {
  if (ACCOUNT_SET.has(app.id)) return "account";
  if (AGENT_SET.has(app.id)) return "agents";
  return "more";
}

function orderWithin(list: readonly AppManifest[], preferred: readonly string[]): AppManifest[] {
  const rank = new Map(preferred.map((id, index) => [id, index]));
  return [...list].sort((a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999));
}

export interface AccountAppGroup {
  id: AccountSectionId;
  apps: AppManifest[];
}

/**
 * Resolves all visible personal account apps for the current session, including apps that declare an async
 * `offered()` gate (such as the personal proactive Workspace Agent page).
 */
export function useAccountApps(): AppManifest[] {
  const who = useSession();
  const current = who?.principal?.workspace;
  const workspaceId = current?.id;
  const [offered, setOffered] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    if (!workspaceId) return;
    let live = true;
    const candidates = apps().filter((app) => Boolean(app.account) && Boolean(app.offered));
    for (const app of candidates) {
      void app.offered!().then((yes) => {
        if (!live) return;
        setOffered((prev) => {
          const next = new Set(prev);
          if (yes) next.add(app.id);
          else next.delete(app.id);
          return next;
        });
      }, () => {});
    }
    return () => { live = false; };
  }, [workspaceId]);

  if (!current) return [];
  return apps().filter(
    (app) =>
      Boolean(app.account?.(current))
      && !turnedOff(app, who?.servicesOff)
      && (!app.requiresModel || Boolean(who?.modelsConfigured))
      && (!app.requiresSuite || isSuiteEnabled(who, app.requiresSuite))
      && (!app.offered || offered.has(app.id)),
  );
}

/** Groups visible account apps into ordered sections, optionally omitting ids placed elsewhere (e.g. quick actions). */
export function groupAccountApps(visible: readonly AppManifest[], exclude?: ReadonlySet<string>): AccountAppGroup[] {
  const filtered = exclude ? visible.filter((app) => !exclude.has(app.id)) : [...visible];
  const account = orderWithin(filtered.filter((app) => accountSectionOf(app) === "account"), ACCOUNT_ORDER);
  const agents = orderWithin(filtered.filter((app) => accountSectionOf(app) === "agents"), AGENT_ORDER);
  const more = filtered.filter((app) => accountSectionOf(app) === "more");
  const groups: AccountAppGroup[] = [];
  if (agents.length) groups.push({ id: "agents", apps: agents });
  if (account.length) groups.push({ id: "account", apps: account });
  if (more.length) groups.push({ id: "more", apps: more });
  return groups;
}
