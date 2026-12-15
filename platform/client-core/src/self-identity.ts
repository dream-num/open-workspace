import { useEffect, useState } from "react";
import { OWN_ACCOUNTS } from "@open-workspace/core/accounts";
import type { Session, User } from "@open-workspace/core/api";
import type { WorkspaceRole } from "@open-workspace/core/organization";

export interface SelfIdentityDetails {
  departmentPath?: string;
  title?: string;
}

const CACHE_TTL_MS = 60_000;

interface CacheEntry {
  at: number;
  value: SelfIdentityDetails | null;
  pending?: Promise<SelfIdentityDetails | null>;
}

const cache = new Map<string, CacheEntry>();
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

/** Whether a session belongs to a deployment with real accounts (OAuth/OIDC/SAML or built-in password/passkey). */
export function hasWorkspaceAccounts(session: Session | null | undefined): boolean {
  return Boolean(session?.methods.some((method) => method.start || method.id === OWN_ACCOUNTS));
}

/**
 * The personal display name shown inside the top-right account pill: present only when a real signed-in person
 * has a non-empty display name distinct from their email address. Otherwise the trigger falls back to a bare avatar.
 */
export function accountPillName(session: Session | null | undefined): string {
  if (!hasWorkspaceAccounts(session)) return "";
  const user = session?.principal?.user;
  if (!user) return "";
  const name = user.name.trim();
  if (!name) return "";
  const email = user.email?.trim();
  if (email && name.toLocaleLowerCase() === email.toLocaleLowerCase()) return "";
  return name;
}

/** Best display name for the signed-in person, falling back cleanly when name is unset. */
export function accountDisplayName(user: User, withAccounts: boolean, translate: (key: string) => string): string {
  if (!withAccounts && user.id === "local-user" && user.name === "Local user") return translate("workspace.localUser");
  const trimmed = user.name.trim();
  if (trimmed) return trimmed;
  return user.email?.trim() || translate("workspace.account");
}

/** Message key for an organization membership role (`owner`, `admin`, `member`, `guest`). */
export function workspaceRoleMessage(role: WorkspaceRole | undefined): string | undefined {
  return role ? `workspace.account.role.${role}` : undefined;
}

/** Turns a slash-delimited department path such as `/Engineering/Core` into `Engineering / Core`. */
export function formatDepartmentPath(path: string | undefined): string {
  if (!path) return "";
  return path.split("/").map((segment) => segment.trim()).filter(Boolean).join(" / ");
}

/** Formats optional department path and job title into one compact identity line. */
export function formatIdentityDetails(details: SelfIdentityDetails | null | undefined): string {
  if (!details) return "";
  return [formatDepartmentPath(details.departmentPath), details.title?.trim()].filter(Boolean).join(" · ");
}

function cacheKey(session: Session | null | undefined): string | undefined {
  if (!hasWorkspaceAccounts(session)) return undefined;
  const user = session?.principal?.user;
  const workspace = session?.principal?.workspace;
  if (!user || !workspace?.id || workspace.role === "guest") return undefined;
  return `${workspace.id}:${user.id}`;
}

function prefetchSelfIdentity(key: string, userId: string): void {
  const existing = cache.get(key);
  if (existing && (existing.pending || Date.now() - existing.at < CACHE_TTL_MS)) return;
  const entry: CacheEntry = { at: Date.now(), value: existing?.value ?? null };
  // Load directory helpers dynamically so the initial script stays lean while still prefetching silently after sign-in.
  entry.pending = import("./people/directory")
    .then(({ readCard }) => readCard(userId))
    .then((card) => {
      const details: SelfIdentityDetails | null = card && card.kind === "person"
        ? {
            departmentPath: card.departmentPath?.trim() || undefined,
            title: card.title?.trim() || undefined,
          }
        : null;
      const value = details && (details.departmentPath || details.title) ? details : null;
      if (cache.get(key) === entry) {
        entry.at = Date.now();
        entry.value = value;
        entry.pending = undefined;
        notify();
      }
      return value;
    })
    .catch(() => {
      if (cache.get(key) === entry) {
        entry.at = Date.now();
        entry.pending = undefined;
      }
      return null;
    });
  cache.set(key, entry);
}

/** Clears cached self-identity metadata (e.g. after profile edits or workspace switches) so the next render re-fetches. */
export function refreshSelfIdentity(): void {
  cache.clear();
  notify();
}

/**
 * Silently prefetches and subscribes to the signed-in person's organization directory metadata (department path and
 * job title) so the top-right hover tooltip and expanded account panel render them with zero delay.
 */
export function useSelfIdentity(session: Session | null | undefined): SelfIdentityDetails | null {
  const key = cacheKey(session);
  const userId = session?.principal?.user.id;
  const [, setVersion] = useState(0);

  useEffect(() => {
    const update = () => setVersion((n) => n + 1);
    listeners.add(update);
    return () => { listeners.delete(update); };
  }, []);

  useEffect(() => {
    if (!key || !userId) return;
    prefetchSelfIdentity(key, userId);
  }, [key, userId]);

  if (!key) return null;
  return cache.get(key)?.value ?? null;
}
