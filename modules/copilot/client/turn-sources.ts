import { useCallback, useEffect, useRef, useState } from "react";
import { appById, appName } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { CONTEXT_MAX_RESOURCES } from "@open-workspace/core/surface";
import type { RunSourceSelection } from "@open-workspace/copilot-contracts";

export interface SourceOption { selection: RunSourceSelection; name: string; detail: string }
export const sourceKey = (item: RunSourceSelection) => JSON.stringify(item.kind === "workspace" ? [item.kind, item.type] : [item.kind, item.connector, item.connection]);
export const sourceName = (option: SourceOption) => [option.name, option.detail].filter(Boolean).join(" · ");
export const sourceChanges = ["authorization.access.changed", "knowledge.indexing.changed", "automation.connector.changed", "automation.connection.connected", "automation.connection.disconnected", "automation.connection.changed"];

interface Offered { id: string; enabled: boolean; connection?: { id: string; account?: string; state: string }; organization: { id: string; name: string }[] }
interface ReadOperation { connector: string; connectorName: string; connection: string; kind: "personal" | "organization"; reads: boolean }
const workspaceLabels: Record<string, Record<string, string>> = {
  minutes: { summary: "copilot.source.minutes" }, chat: { message: "copilot.source.chat" }, drive: { file: "copilot.source.files" },
  mail: { message: "copilot.source.mail" }, calendar: { event: "copilot.source.calendar" }, contacts: { contact: "copilot.source.contacts" },
  transcription: { transcript: "copilot.source.transcripts" }, todos: { item: "copilot.source.tasks" },
};

async function options(t: ReturnType<typeof useT>) {
  const [outside, operations, workspace] = await Promise.allSettled([
    callCapability<{ connectors: Offered[] }>("automation.connector.list"),
    callCapability<ReadOperation[]>("automation.connection.operations", { forQuestion: true }),
    callCapability<{ sources: { type: string; module: string }[] }>("knowledge.source.list"),
  ]);
  const found = new Map<string, SourceOption>();
  const add = (option: SourceOption) => found.set(sourceKey(option.selection), option);
  if (workspace.status === "fulfilled") for (const { type, module } of workspace.value.sources) {
    const app = appById(module);
    const label = workspaceLabels[module]?.[type.slice(module.length + 1)];
    add({ selection: { kind: "workspace", type }, name: label ? t(label) : app ? appName(app) : type, detail: "" });
  }
  if (operations.status === "fulfilled" && outside.status === "fulfilled") {
    const connectors = new Map(outside.value.connectors.map(c => [c.id, c]));
    for (const op of operations.value) {
      if (!op.reads) continue;
      const offered = connectors.get(op.connector);
      if (!offered && !op.connector.startsWith("api:")) continue;
      const own = offered?.connection?.id === op.connection ? offered.connection : undefined;
      const shared = offered?.organization.find(c => c.id === op.connection);
      if (offered && (!offered.enabled || (own && own.state !== "connected") || (!own && !shared && op.connection !== op.connector))) continue;
      const detail = own?.account || shared?.name || (op.connection === op.connector ? t("copilot.source.noAccount")
        : t(op.kind === "personal" ? "copilot.source.personalAccount" : "copilot.source.organizationAccount"));
      add({ selection: { kind: "connection", connector: op.connector, connection: op.connection }, name: op.connectorName, detail });
    }
  }
  const entries = [...found.values()];
  const labels = new Set<string>(), repeated = new Set<string>();
  for (const option of entries) {
    const label = sourceName(option);
    if (labels.has(label)) repeated.add(label);
    labels.add(label);
  }
  for (const option of entries) if (repeated.has(sourceName(option))) {
    const id = option.selection.kind === "connection" ? option.selection.connection : option.selection.type;
    option.detail = [option.detail, id].filter(Boolean).join(" · ");
  }
  const error = [outside, operations, workspace].some(result => result.status === "rejected" && result.reason?.code !== "not_found");
  return { entries, error };
}

export function useTurnSources(scope?: string) {
  const t = useT(), locale = useLocale();
  const translate = useRef(t);
  translate.current = t;
  const [catalog, setCatalog] = useState<Awaited<ReturnType<typeof options>>>();
  const [selected, setSelected] = useState<RunSourceSelection[]>([]);
  const version = useRef(0);
  const refresh = useCallback(() => {
    if (!scope) return;
    const current = ++version.current;
    setCatalog(undefined);
    void options(translate.current).then(result => { if (current === version.current) setCatalog(result); });
  }, [scope, locale]);
  useEffect(() => {
    refresh();
    if (!scope) return;
    window.addEventListener("focus", refresh);
    return () => { ++version.current; window.removeEventListener("focus", refresh); };
  }, [refresh, scope]);
  useLiveEvents(scope ? sourceChanges : [], refresh, refresh);
  const available = new Map(catalog?.entries.map(option => [sourceKey(option.selection), option]));
  const chosen = new Set(selected.map(sourceKey));
  const ready = selected.every(item => available.has(sourceKey(item)));
  function add(option: SourceOption) {
    const key = sourceKey(option.selection);
    setSelected(previous => previous.length >= CONTEXT_MAX_RESOURCES || previous.some(s => sourceKey(s) === key) ? previous : [...previous, option.selection]);
  }
  function remove(item: RunSourceSelection) {
    setSelected(previous => previous.filter(s => sourceKey(s) !== sourceKey(item)));
  }
  return { catalog, available, chosen, selected, ready, add, remove, setSelected, refresh };
}

const draftKey = "ows.privateSecretary.sourceAuthorization";
interface PendingDraft { scope: string; text: string; dictated: boolean; selected: RunSourceSelection[] }

/** Kept in this tab only, for a sign-in that leaves the workspace. Never restore another person's or an earlier secretary's conversation. */
export function saveSourceDraft(draft: PendingDraft) { sessionStorage.setItem(draftKey, JSON.stringify(draft)); }
export function takeSourceDraft(scope: string): PendingDraft | undefined {
  try {
    const raw = sessionStorage.getItem(draftKey);
    sessionStorage.removeItem(draftKey);
    if (!raw) return;
    const draft: PendingDraft = JSON.parse(raw);
    if (draft.scope !== scope || typeof draft.text !== "string" || typeof draft.dictated !== "boolean" ||
        !Array.isArray(draft.selected) || draft.selected.length > CONTEXT_MAX_RESOURCES) return;
    if (draft.selected.every(s => s && ((s.kind === "workspace" && typeof s.type === "string") ||
      (s.kind === "connection" && typeof s.connection === "string" && typeof s.connector === "string")))) return draft;
  } catch { /* The browser may have discarded its tab storage. */ }
}
