import { UniverBasesExchangeClientPlugin } from "@univerjs-pro/bases-exchange-client";
import "@univerjs-pro/bases-exchange-client/facade";
import { ExchangeFormat } from "@univerjs-pro/exchange-client";
import { getBasesEmptySnapshot } from "@univerjs/core";
import { UniverBasesPlugin } from "@univerjs-pro/bases";
import { UniverBaseDashboardPlugin } from "@univerjs-pro/bases-dashboard";
import { UniverBaseDashboardUIPlugin } from "@univerjs-pro/bases-dashboard-ui";
import { UniverBasesThreadCommentUIPlugin } from "@univerjs-pro/bases-thread-comment-ui";
import { IBaseUIStateService, UniverBasesUIPlugin } from "@univerjs-pro/bases-ui";
import { WORKER_INIT_LICENSE } from "@univerjs-pro/license";
import { IAttachmentIoService } from "@univerjs-pro/resources";
import { UniverProFormulaEnginePlugin } from "@univerjs-pro/engine-formula";
import { UniverRPCMainThreadPlugin } from "@univerjs/rpc";
import { UniverUIPlugin } from "@univerjs/ui";
import { UniverWatermarkPlugin } from "@univerjs/watermark";
import "@univerjs/thread-comment-ui/lib/index.css";
import "@univerjs-pro/chart-ui/lib/index.css";
import "@univerjs-pro/shape-editor-ui/lib/index.css";
import "@univerjs-pro/bases-ui/lib/index.css";
import "@univerjs-pro/bases-thread-comment-ui/lib/index.css";
import "@univerjs/watermark/facade";
import "@univerjs-pro/bases/facade";
import "@univerjs-pro/bases-dashboard/facade";
import "@univerjs-pro/bases-ui/facade";
import "@univerjs-pro/chart-ui/facade";
import "@univerjs-pro/engine-chart/facade";
import baseWorkerUrl from "./base.worker.ts?worker&url";
import { dressComments } from "./comment-look";
import { commandBridge, packLanguage, watermarkControl } from "./commands";
import { watchPermissionAlerts } from "./permission-alerts";
import { createProUniver } from "./pro";
import { syncEditorTheme } from "./theme";
import type { EditorContext, EditorSession, MountEditor } from "./session";
import { commandEntry, exportEntry, fileMenu, fullScreen, helpMenu, undoRedo, watermarkMenu } from "./shared";
import { session as readAccountSession } from "@open-workspace/client-core/account";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { translate } from "@open-workspace/client-core/i18n";
import { recentPeople, searchPeople } from "@open-workspace/client-core/people/directory";
import {
  hasDecisionEvidencePicker,
  openDecisionEvidencePicker,
} from "@open-workspace/client-core/decision-evidence-menu";
import { DEFAULT_WORKSPACE } from "@open-workspace/core/context";
import { contentRevision } from "@open-workspace/core/files";
import { ClipboardList } from "@open-workspace/client-core/ui/icons";
import type { MenuGroup } from "@open-workspace/client-core/ui/menu";
import type { ToolEntry } from "@open-workspace/client-core/ui/Toolbar";
import { buildBaseRecordEvidenceTarget, formatBaseRecordSummary } from "./evidence-anchor";
import { basePeopleProvider } from "./base-people";
import { phoneFor } from "./phone";
import { rebindSnapshotUnitId } from "./snapshot-unit";

const localePacks = {
  "en-US": () => Promise.all([
    import("@univerjs/design/locale/en-US"), import("@univerjs/ui/locale/en-US"), import("@univerjs/engine-formula/locale/en-US"),
    import("@univerjs-pro/bases/locale/en-US"), import("@univerjs-pro/bases-ui/locale/en-US"),
    import("@univerjs-pro/bases-dashboard/locale/en-US"), import("@univerjs-pro/bases-dashboard-ui/locale/en-US"),
    import("@univerjs-pro/chart-ui/locale/en-US"), import("@univerjs-pro/engine-chart/locale/en-US"),
    import("@univerjs-pro/shape-editor-ui/locale/en-US"),
    import("@univerjs/thread-comment-ui/locale/en-US"), import("@univerjs-pro/bases-thread-comment-ui/locale/en-US"),
  ]),
  "zh-CN": () => Promise.all([
    import("@univerjs/design/locale/zh-CN"), import("@univerjs/ui/locale/zh-CN"), import("@univerjs/engine-formula/locale/zh-CN"),
    import("@univerjs-pro/bases/locale/zh-CN"), import("@univerjs-pro/bases-ui/locale/zh-CN"),
    import("@univerjs-pro/bases-dashboard/locale/zh-CN"), import("@univerjs-pro/bases-dashboard-ui/locale/zh-CN"),
    import("@univerjs-pro/chart-ui/locale/zh-CN"), import("@univerjs-pro/engine-chart/locale/zh-CN"),
    import("@univerjs-pro/shape-editor-ui/locale/zh-CN"),
    import("@univerjs/thread-comment-ui/locale/zh-CN"), import("@univerjs-pro/bases-thread-comment-ui/locale/zh-CN"),
  ]),
  "ja-JP": () => Promise.all([
    import("@univerjs/design/locale/ja-JP"), import("@univerjs/ui/locale/ja-JP"), import("@univerjs/engine-formula/locale/ja-JP"),
    import("@univerjs-pro/bases/locale/ja-JP"), import("@univerjs-pro/bases-ui/locale/ja-JP"),
    import("@univerjs-pro/bases-dashboard/locale/ja-JP"), import("@univerjs-pro/bases-dashboard-ui/locale/ja-JP"),
    import("@univerjs-pro/chart-ui/locale/ja-JP"), import("@univerjs-pro/engine-chart/locale/ja-JP"),
    import("@univerjs-pro/shape-editor-ui/locale/ja-JP"),
    import("@univerjs/thread-comment-ui/locale/ja-JP"), import("@univerjs-pro/bases-thread-comment-ui/locale/ja-JP"),
  ]),
  "zh-TW": () => Promise.all([
    import("@univerjs/design/locale/zh-TW"), import("@univerjs/ui/locale/zh-TW"), import("@univerjs/engine-formula/locale/zh-TW"),
    import("@univerjs-pro/bases/locale/zh-TW"), import("@univerjs-pro/bases-ui/locale/zh-TW"),
    import("@univerjs-pro/bases-dashboard/locale/zh-TW"), import("@univerjs-pro/bases-dashboard-ui/locale/zh-TW"),
    import("@univerjs-pro/chart-ui/locale/zh-TW"), import("@univerjs-pro/engine-chart/locale/zh-TW"),
    import("@univerjs-pro/shape-editor-ui/locale/zh-TW"),
    import("@univerjs/thread-comment-ui/locale/zh-TW"), import("@univerjs-pro/bases-thread-comment-ui/locale/zh-TW"),
  ]),
  "ko-KR": () => Promise.all([
    import("@univerjs/design/locale/ko-KR"), import("@univerjs/ui/locale/ko-KR"), import("@univerjs/engine-formula/locale/ko-KR"),
    import("@univerjs-pro/bases/locale/ko-KR"), import("@univerjs-pro/bases-ui/locale/ko-KR"),
    import("@univerjs-pro/bases-dashboard/locale/ko-KR"), import("@univerjs-pro/bases-dashboard-ui/locale/ko-KR"),
    import("@univerjs-pro/chart-ui/locale/ko-KR"), import("@univerjs-pro/engine-chart/locale/ko-KR"),
    import("@univerjs-pro/shape-editor-ui/locale/ko-KR"),
    import("@univerjs/thread-comment-ui/locale/ko-KR"), import("@univerjs-pro/bases-thread-comment-ui/locale/ko-KR"),
  ]),
  "fr-FR": () => Promise.all([
    import("@univerjs/design/locale/fr-FR"), import("@univerjs/ui/locale/fr-FR"), import("@univerjs/engine-formula/locale/fr-FR"),
    import("@univerjs-pro/bases/locale/fr-FR"), import("@univerjs-pro/bases-ui/locale/fr-FR"),
    import("@univerjs-pro/bases-dashboard/locale/fr-FR"), import("@univerjs-pro/bases-dashboard-ui/locale/fr-FR"),
    import("@univerjs-pro/chart-ui/locale/fr-FR"), import("@univerjs-pro/engine-chart/locale/fr-FR"),
    import("@univerjs-pro/shape-editor-ui/locale/fr-FR"),
    import("@univerjs/thread-comment-ui/locale/fr-FR"), import("@univerjs-pro/bases-thread-comment-ui/locale/fr-FR"),
  ]),
  "es-ES": () => Promise.all([
    import("@univerjs/design/locale/es-ES"), import("@univerjs/ui/locale/es-ES"), import("@univerjs/engine-formula/locale/es-ES"),
    import("@univerjs-pro/bases/locale/es-ES"), import("@univerjs-pro/bases-ui/locale/es-ES"),
    import("@univerjs-pro/bases-dashboard/locale/es-ES"), import("@univerjs-pro/bases-dashboard-ui/locale/es-ES"),
    import("@univerjs-pro/chart-ui/locale/es-ES"), import("@univerjs-pro/engine-chart/locale/es-ES"),
    import("@univerjs-pro/shape-editor-ui/locale/es-ES"),
    import("@univerjs/thread-comment-ui/locale/es-ES"), import("@univerjs-pro/bases-thread-comment-ui/locale/es-ES"),
  ]),
  "de-DE": () => Promise.all([
    import("@univerjs/design/locale/de-DE"), import("@univerjs/ui/locale/de-DE"), import("@univerjs/engine-formula/locale/de-DE"),
    import("@univerjs-pro/bases/locale/de-DE"), import("@univerjs-pro/bases-ui/locale/de-DE"),
    import("@univerjs-pro/bases-dashboard/locale/de-DE"), import("@univerjs-pro/bases-dashboard-ui/locale/de-DE"),
    import("@univerjs-pro/chart-ui/locale/de-DE"), import("@univerjs-pro/engine-chart/locale/de-DE"),
    import("@univerjs-pro/shape-editor-ui/locale/de-DE"),
    import("@univerjs/thread-comment-ui/locale/de-DE"), import("@univerjs-pro/bases-thread-comment-ui/locale/de-DE"),
  ]),
  "pt-BR": () => Promise.all([
    import("@univerjs/design/locale/pt-BR"), import("@univerjs/ui/locale/pt-BR"), import("@univerjs/engine-formula/locale/pt-BR"),
    import("@univerjs-pro/bases/locale/pt-BR"), import("@univerjs-pro/bases-ui/locale/pt-BR"),
    import("@univerjs-pro/bases-dashboard/locale/pt-BR"), import("@univerjs-pro/bases-dashboard-ui/locale/pt-BR"),
    import("@univerjs-pro/chart-ui/locale/pt-BR"), import("@univerjs-pro/engine-chart/locale/pt-BR"),
    import("@univerjs-pro/shape-editor-ui/locale/pt-BR"),
    import("@univerjs/thread-comment-ui/locale/pt-BR"), import("@univerjs-pro/bases-thread-comment-ui/locale/pt-BR"),
  ]),
  "ar-SA": () => Promise.all([
    import("@univerjs/design/locale/ar-SA"), import("@univerjs/ui/locale/ar-SA"), import("@univerjs/engine-formula/locale/ar-SA"),
    import("@univerjs-pro/bases/locale/ar-SA"), import("@univerjs-pro/bases-ui/locale/ar-SA"),
    import("@univerjs-pro/bases-dashboard/locale/ar-SA"), import("@univerjs-pro/bases-dashboard-ui/locale/ar-SA"),
    import("@univerjs-pro/chart-ui/locale/ar-SA"), import("@univerjs-pro/engine-chart/locale/ar-SA"),
    import("@univerjs-pro/shape-editor-ui/locale/ar-SA"),
    import("@univerjs/thread-comment-ui/locale/ar-SA"), import("@univerjs-pro/bases-thread-comment-ui/locale/ar-SA"),
  ]),
};

export interface ActiveBaseRecord {
  tableId: string;
  tableName: string;
  recordId: string;
  summary: string;
}

export interface BaseSession extends EditorSession {
  activeRecord: () => ActiveBaseRecord | undefined;
  /** Bound Forms id when this smart table backs a form, if Forms is installed and visible. */
  linkedFormId: () => string | undefined;
  /** Opens the bound form or creates a new form bound 1:1 to this smart table. */
  openOrCreateForm: (fileName: string) => Promise<void>;
}

/** On a phone the SDK's mobile interface draws the controls (phone.ts). */
export const phone = true;

export const mount: MountEditor<BaseSession> = async (container, file, data, options) => {
  const { locale, formFactor } = options;
  // A document collaborated on through the workspace server (W8) is loaded from it instead of made here.
  const together = options.collaboration ? await import("./collaboration") : undefined;
  const joined = together && await together.collaborationPlugins("base", container, false, file.protected, file.id, options.view);
  const phone = await phoneFor(formFactor, () => import("./phone.base"));
  const linkedFormPromise = callCapability<{ forms?: { id: string; baseFileId?: string }[] }>("forms.form.list", {})
    .then((res) => (res?.forms ?? []).find((f) => f.baseFileId === file.id)?.id)
    .catch(() => undefined);
  const { univer, license: editorLicense, newAPI } = await createProUniver(locale, localePacks[packLanguage(locale)](), phone, Boolean(together));
  let stopTheme: (() => void) | undefined;
  try {
    // The Base keeps its own layout: tables, views and field tools are the SDK's interface.
    univer.registerPlugin(UniverUIPlugin, { container, ribbonType: "grid", toolbar: false, footer: false });
    univer.registerPlugin(UniverProFormulaEnginePlugin, { notExecuteFormula: true });
    const workerUrl = new URL(baseWorkerUrl, window.location.href);
    if (editorLicense) workerUrl.searchParams.set(WORKER_INIT_LICENSE, editorLicense);
    univer.registerPlugin(UniverRPCMainThreadPlugin, {
      workerURL: new Worker(workerUrl, { type: "module" }),
    });
    univer.registerPlugin(UniverBasesPlugin);
    // A collaborated Base has one save status, the shell's (collaboration.css), and keeps attachments on the server,
    // through the collaboration client.
    const account = together ? await readAccountSession().catch(() => undefined) : undefined;
    univer.registerPlugin(UniverBasesUIPlugin, {
      workbench: { footer: false, collaborationStatus: !together },
      ...(together ? {
        override: [[IAttachmentIoService, null]],
        peopleProvider: basePeopleProvider(searchPeople, recentPeople, translate("workspace.people.guest", locale),
          account ? account.defaultAvatarStyle : "initials"),
      } : {}),
    });
    univer.registerPlugin(UniverBaseDashboardPlugin);
    univer.registerPlugin(UniverBaseDashboardUIPlugin);
    univer.registerPlugin(UniverBasesThreadCommentUIPlugin);
    univer.registerPlugin(UniverWatermarkPlugin);
    univer.registerPlugin(UniverBasesExchangeClientPlugin);
    if (joined) together!.register(univer, joined.plugins);

    const api = newAPI();
    stopTheme = syncEditorTheme(api);
    const isCommentEditor = dressComments(univer, api, container, locale);
    type Snapshot = NonNullable<Parameters<typeof api.createBase>[0]>;
    watchPermissionAlerts(univer, file, options, joined?.worktree);
    if (together) await together.prepare(univer, api, "base", options, file, container);
    const loaded = together && await together.loadUnit(univer, "base", file.id, !options.view) ? api.getBase(file.id) : null;
    if (together && !loaded) throw new Error("The workspace server could not give this smart table.");
    const initial = data ? rebindSnapshotUnitId(data as Snapshot, file.id) : getBasesEmptySnapshot(file.id);
    const base = loaded || api.createBase({ ...initial, id: file.id, name: file.name });
    let boundFormId = await linkedFormPromise;
    return {
      api,
      commands: commandBridge(univer),
      linkedFormId: () => boundFormId,
      openOrCreateForm: async (fileName: string) => {
        if (boundFormId) {
          window.location.hash = `#/forms/${encodeURIComponent(boundFormId)}`;
          return;
        }
        const cleanTitle = fileName.replace(/\s*\(Responses\)\s*$/i, "").trim() || "Untitled form";
        const created = await callCapability<{ id: string }>("forms.form.create", {
          title: cleanTitle,
          baseFileId: file.id,
        });
        boundFormId = created.id;
        window.location.hash = `#/forms/${encodeURIComponent(created.id)}`;
      },
      ...(together ? { collaboration: together.collaborationState(univer, api, file.id, joined!.openHistory) } : {}),
      // @ in a comment, on a smart table shared through the workspace server (MN3).
      ...(together && !options.view ? { mentionHost: { kind: "base" as const, isCommentEditor, injector: univer.__getInjector() } } : {}),
      async focusPassage({ anchor }) {
        if (anchor.kind !== "baseRecord" || !base.getTableById(anchor.tableId)?.getRecordById(anchor.recordId)) return false;
        const ui = api.getBaseUI();
        await ui.activateTable(anchor.tableId);
        ui.scrollToRecord(anchor.recordId);
        ui.openRecordDetail(anchor.recordId);
        return true;
      },
      save: () => base.save(),
      exchange: {
        imports: ["xlsx", "xls", "csv", "tsv"],
        importFile: (source) => api.importBaseToSnapshotAsync(source),
        exports: { xlsx: () => api.exportBaseBySnapshotAsync(base.save(), ExchangeFormat.XLSX) },
      },
      dispose: () => {
        stopTheme?.();
        univer.dispose();
        // The Base interface records the open table and view in the query string; drop it when leaving.
        if (window.location.search) window.history.replaceState(null, "", window.location.pathname + window.location.hash);
      },
      preview: () => base.getTables().map((table) => table.getName()).join("\n").slice(0, 300),
      activeRecord: () => {
        const ui = api.getBaseUI();
        const selection = ui.getSelection();
        let detailRecordId: string | undefined;
        let detailTableId: string | undefined;
        try {
          const uiState = univer.__getInjector().get(IBaseUIStateService).getState();
          const detail = uiState.openPanels.recordDetail;
          if (detail && detail.mode === "existing") {
            detailRecordId = detail.recordId;
            detailTableId = detail.tableId;
          }
        } catch {
          // Optional detail panel state unavailable.
        }
        const selectionRecordId = selection && "recordId" in selection && selection.recordId
          ? selection.recordId
          : selection?.type === "grid-cell"
            ? selection.selectedRecordIds?.[0]
            : undefined;
        const tableId = detailTableId
          ?? selection?.tableId
          ?? ui.getActiveTableId()
          ?? base.getTables()[0]?.getId();
        if (!tableId) return undefined;
        const table = base.getTableById(tableId);
        if (!table) return undefined;
        const recordId = detailRecordId ?? selectionRecordId ?? table.getRecords()[0]?.getId();
        if (!recordId) return undefined;
        const record = table.getRecordById(recordId);
        if (!record) return undefined;
        const fields = table.getFields().map((f) => ({ id: f.getId(), name: f.getName() }));
        const values = record.getValues() as Record<string, unknown>;
        const summary = formatBaseRecordSummary(fields, values, table.getPrimaryFieldId());
        return {
          tableId,
          tableName: table.getName(),
          recordId,
          summary,
        };
      },
      zoom: () => undefined,
      watermark: watermarkControl(api),
    };
  } catch (error) {
    stopTheme?.();
    univer.dispose();
    throw error;
  }
};

type Context = EditorContext<BaseSession>;

export function menus(session: BaseSession): MenuGroup<Context>[] {
  return [
    fileMenu<BaseSession>({ downloads: [exportEntry("Microsoft Excel (.xlsx)", "xlsx")] }),
    { id: "edit", label: "Edit", entries: undoRedo<BaseSession>() },
    { id: "view", label: "View", entries: [
      commandEntry(session, "view.comments", "Comments", "base.operation.open-comment-panel"),
      watermarkMenu(session),
      "separator",
      fullScreen<BaseSession>(),
    ] },
    {
      id: "tools",
      label: "Tools",
      entries: [
        session.linkedFormId()
          ? {
              id: "tools.form.open",
              label: "Open linked form",
              phone: true,
              run: ({ session: currentSession, file }: Context) => currentSession.openOrCreateForm(file.name),
            }
          : {
              id: "tools.form.create",
              label: "Create form from table",
              phone: true,
              run: ({ session: currentSession, file }: Context) => currentSession.openOrCreateForm(file.name),
            },
        ...(hasDecisionEvidencePicker() ? [{
          id: "tools.use-as-evidence.record",
          label: "Use record as evidence…",
          phone: true,
          blocked: ({ session: currentSession }: Context) => currentSession.agent ? "agent" as const : false,
          run: async ({ session: currentSession, file }: Context) => {
            const active = currentSession.activeRecord();
            if (!active) return false;
            const account = await readAccountSession().catch(() => undefined);
            const workspace = account?.principal?.workspace?.id ?? DEFAULT_WORKSPACE;
            return openDecisionEvidencePicker(
              buildBaseRecordEvidenceTarget({
                workspace,
                fileId: file.id,
                fileName: file.name,
                tableId: active.tableId,
                tableName: active.tableName,
                recordId: active.recordId,
                summary: active.summary,
                revision: String(contentRevision(file)),
              }),
            );
          },
        }] : []),
      ],
    },
    helpMenu(session),
  ];
}

export function actions(session: BaseSession): ToolEntry<Context>[] {
  return [
    session.linkedFormId()
      ? {
          type: "button",
          id: "action.form.open",
          label: "Open form",
          icon: ClipboardList,
          run: ({ session: currentSession, file }) => currentSession.openOrCreateForm(file.name),
        }
      : {
          type: "button",
          id: "action.form.create",
          label: "Create form",
          icon: ClipboardList,
          run: ({ session: currentSession, file }) => currentSession.openOrCreateForm(file.name),
        },
  ];
}

export const toolbar = () => [];
