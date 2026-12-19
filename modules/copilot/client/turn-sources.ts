import type { PromptToken } from "./project-references";
import type { conversationStore } from "./store";
import { useCallback, useEffect, useRef, useState } from "react";
import { appById, appName, apps } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { PROJECT_EVENTS } from "@open-workspace/core/projects";
import { CONTEXT_MAX_RESOURCES } from "@open-workspace/core/surface";
import { meetingPreviewSourceChanges, secretarySourceChanges, type RunSourceSelection } from "@open-workspace/copilot-contracts";

export interface SourceOption { selection: RunSourceSelection; name: string; detail: string; app?: string }
export const sourceKey = (item: RunSourceSelection) => JSON.stringify(item.kind === "project" ? [item.kind, item.projectId] : item.kind === "workspace" ? [item.kind, item.type] : [item.kind, item.connector, item.connection]);
export const sourceName = (option: SourceOption) => [option.name, option.detail].filter(Boolean).join(" · ");
const sourceChanges = ["authorization.access.changed", "knowledge.indexing.changed", "automation.connector.changed", "automation.connection.connected", "automation.connection.disconnected", "automation.connection.changed"];

const sourceEvents = [...meetingPreviewSourceChanges, "minutes.summary.edited", "recording.recording.deleted", "authorization.access.changed", "todos.item.changed", "todos.item.assigned", "todos.item.completed", "todos.item.deleted", "todos.item.dismissed", "todos.list.deleted", ...secretarySourceChanges];

const answerEvents = [...new Set([...sourceEvents, ...sourceChanges, ...Object.values(PROJECT_EVENTS)])];

/** Recheck visible answers and notices after a permission change or a return to this tab. */
export function useSourceRefresh(answers?: typeof conversationStore.checkedAnswers, load?: () => Promise<void>) {
  const refreshSources = useCallback((invalidate: boolean) => {
    if (load && !document.hidden) void load();
    void answers?.refresh(document.hidden ? "hidden" : invalidate ? "invalidate" : "check");
  }, [answers, load]);
  useLiveEvents(answers ? answerEvents : load ? sourceEvents : [], () => refreshSources(true), () => refreshSources(true));
  useEffect(() => {
    if (!load && !answers) return;
    const focus = () => refreshSources(true);
    const timer = window.setInterval(() => { if (!document.hidden) refreshSources(false); }, 30_000);
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", focus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", focus);
      document.removeEventListener("visibilitychange", focus);
    };
  }, [load, answers, refreshSources]);
}

interface Offered { id: string; enabled: boolean; connection?: { id: string; account?: string; state: string }; organization: { id: string; name: string }[] }
interface ReadOperation { connector: string; connectorName: string; connection: string; authorization?: string; kind: "personal" | "organization"; reads: boolean }
const workspaceLabels: Record<string, Record<string, string>> = {
  automation: { externalRef: "copilot.source.externalRecords" },
  projects: { decision: "copilot.source.decisions", project: "copilot.source.projects", policy: "copilot.source.policies" },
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
    const app = appById(module) ?? apps().find(item => item.service === module);
    const label = workspaceLabels[module]?.[type.slice(module.length + 1)];
    add({ selection: { kind: "workspace", type }, name: label ? t(label) : app ? appName(app) : type, detail: "", app: app?.id });
  }
  if (operations.status === "fulfilled") {
    const connectors = new Map(outside.status === "fulfilled" ? outside.value.connectors.map(c => [c.id, c] as const) : []);
    for (const op of operations.value) {
      if (!op.reads) continue;
      const offered = connectors.get(op.connector);
      if (!offered && !op.connector.startsWith("api:")) continue;
      const own = offered?.connection?.id === op.connection ? offered.connection : undefined;
      const shared = offered?.organization.find(c => c.id === op.connection);
      if (offered && (!offered.enabled || (own && own.state !== "connected") || (!own && !shared && op.connection !== op.connector))) continue;
      const detail = own?.account || shared?.name || (op.connection === op.connector ? t("copilot.source.noAccount")
        : t(op.kind === "personal" ? "copilot.source.personalAccount" : "copilot.source.organizationAccount"));
      add({ selection: { kind: "connection", connector: op.connector, connection: op.connection, ...(op.authorization && { authorization: op.authorization }) }, name: op.connectorName, detail });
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
    const id = option.selection.kind === "connection" ? option.selection.connection : option.selection.kind === "project" ? option.selection.projectId : option.selection.type;
    option.detail = [option.detail, id].filter(Boolean).join(" · ");
  }
  const error = [outside, operations, workspace].some(result => result.status === "rejected" && result.reason?.code !== "not_found");
  return { entries, error, manage: outside.status === "fulfilled" };
}

export function useTurnSources(identity: string | undefined, requested: boolean) {
  const t = useT(), locale = useLocale();
  const translate = useRef(t);
  translate.current = t;
  const [catalog, setCatalog] = useState<Awaited<ReturnType<typeof options>>>();
  const [selected, setSelected] = useState<RunSourceSelection[]>([]);
  const scope = requested || selected.length ? identity : undefined;
  const version = useRef(0), loading = useRef(false), mounted = useRef(false);
  const refresh = useCallback(() => {
    if (!scope || !mounted.current) return;
    ++version.current;
    setCatalog(undefined);
    if (document.hidden || loading.current) return;
    loading.current = true;
    void (async () => {
      try {
        while (mounted.current && !document.hidden) {
          const current = version.current;
          const result = await options(translate.current);
          if (current === version.current) { if (mounted.current) setCatalog(result); break; }
        }
      } finally { loading.current = false; }
    })();
  }, [scope, locale]);
  useEffect(() => {
    if (!scope) return;
    mounted.current = true;
    refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => { mounted.current = false; ++version.current; window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, [refresh, scope]);
  useLiveEvents(scope ? sourceChanges : [], refresh, refresh);
  const available = new Map(catalog?.entries.map(option => [sourceKey(option.selection), option]));
  function current(item: RunSourceSelection) {
    const option = available.get(sourceKey(item));
    if (item.kind === "connection" && option?.selection.kind === "connection" && option.selection.authorization !== item.authorization) return;
    return option;
  }
  const chosen = new Set(selected.filter(current).map(sourceKey));
  const ready = chosen.size === selected.length;
  const canAdd = (option: SourceOption) => selected.length < CONTEXT_MAX_RESOURCES || selected.some(item => sourceKey(item) === sourceKey(option.selection));
  function add(option: SourceOption) {
    const key = sourceKey(option.selection);
    setSelected(previous => {
      const same = previous.find(item => sourceKey(item) === key);
      if (same) return previous.map(item => item === same ? option.selection : item);
      return previous.length >= CONTEXT_MAX_RESOURCES ? previous : [...previous, option.selection];
    });
  }
  function remove(item: RunSourceSelection) {
    setSelected(previous => previous.filter(s => sourceKey(s) !== sourceKey(item)));
  }
  return { catalog, available, current, chosen, selected, ready, canAdd, add, remove, setSelected, refresh };
}

const draftKey = "ows.privateSecretary.sourceAuthorization";
interface PendingDraft { scope: string; session?: string; text: string; tokens?: PromptToken[]; dictated: boolean; selected: RunSourceSelection[] }

/** Kept in this tab only, for a sign-in that leaves the workspace. Never restore another person's or an earlier secretary's conversation. */
export function saveSourceDraft(draft: PendingDraft) { sessionStorage.setItem(draftKey, JSON.stringify(draft)); }
export function takeSourceDraft(scope: string): PendingDraft | undefined {
  try {
    const raw = sessionStorage.getItem(draftKey);
    if (!raw) return;
    const draft: PendingDraft = JSON.parse(raw);
    if (draft.scope !== scope) return;
    sessionStorage.removeItem(draftKey);
    if ((draft.session !== undefined && typeof draft.session !== "string") || typeof draft.text !== "string" || typeof draft.dictated !== "boolean" ||
        !Array.isArray(draft.selected) || draft.selected.length > CONTEXT_MAX_RESOURCES) return;
    if (!Array.isArray(draft.tokens) || !draft.tokens.every((token, i, tokens) => token && Number.isInteger(token.start) &&
      Number.isInteger(token.end) && token.start >= (tokens[i - 1]?.end ?? 0) && token.end > token.start + 2 &&
      (token.kind === "skill" || token.kind === "project" && typeof token.projectId === "string" && !!token.projectId &&
        (token.linkedSince === undefined || Number.isFinite(token.linkedSince))) &&
      (draft.text[token.start] === "@" || draft.text.startsWith(" @", token.start)) && draft.text[token.end - 1] === " ")) delete draft.tokens;
    if (draft.selected.every(s => s && ((s.kind === "workspace" && typeof s.type === "string") ||
      (s.kind === "connection" && typeof s.connection === "string" && typeof s.connector === "string" && (s.authorization === undefined || typeof s.authorization === "string"))))) return draft;
  } catch { /* The browser may have discarded its tab storage. */ }
}
