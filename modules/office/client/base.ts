import { UniverBasesExchangeClientPlugin } from "@univerjs-pro/bases-exchange-client";
import "@univerjs-pro/bases-exchange-client/facade";
import { ExchangeFormat } from "@univerjs-pro/exchange-client";
import { getBasesEmptySnapshot } from "@univerjs/core";
import { UniverBasesPlugin } from "@univerjs-pro/bases";
import { UniverBaseDashboardUIPlugin } from "@univerjs-pro/bases-dashboard-ui";
import { UniverBasesThreadCommentUIPlugin } from "@univerjs-pro/bases-thread-comment-ui";
import { UniverBasesUIPlugin } from "@univerjs-pro/bases-ui";
import { UniverProFormulaEnginePlugin } from "@univerjs-pro/engine-formula";
import { UniverRPCMainThreadPlugin } from "@univerjs/rpc";
import { UniverUIPlugin } from "@univerjs/ui";
import { UniverWatermarkPlugin } from "@univerjs/watermark";
import "@univerjs/thread-comment-ui/lib/index.css";
import "@univerjs-pro/bases-ui/lib/index.css";
import "@univerjs-pro/bases-thread-comment-ui/lib/index.css";
import "@univerjs/watermark/facade";
import "@univerjs-pro/bases/facade";
import "@univerjs-pro/bases-dashboard/facade";
import "@univerjs-pro/bases-ui/facade";
import { commandBridge, packLanguage, watermarkControl } from "./commands";
import { createProUniver } from "./pro";
import type { EditorContext, EditorSession, MountEditor } from "./session";
import { commandEntry, exportEntry, fileMenu, fullScreen, helpMenu, undoRedo, watermarkMenu } from "./shared";
import type { MenuGroup } from "@open-workspace/client-core/ui/menu";
import { phoneFor } from "./phone";

const localePacks = {
  "en-US": () => Promise.all([
    import("@univerjs/design/locale/en-US"), import("@univerjs/ui/locale/en-US"), import("@univerjs/engine-formula/locale/en-US"),
    import("@univerjs-pro/bases/locale/en-US"), import("@univerjs-pro/bases-ui/locale/en-US"), import("@univerjs-pro/bases-dashboard-ui/locale/en-US"),
    import("@univerjs/thread-comment-ui/locale/en-US"), import("@univerjs-pro/bases-thread-comment-ui/locale/en-US"),
  ]),
  "zh-CN": () => Promise.all([
    import("@univerjs/design/locale/zh-CN"), import("@univerjs/ui/locale/zh-CN"), import("@univerjs/engine-formula/locale/zh-CN"),
    import("@univerjs-pro/bases/locale/zh-CN"), import("@univerjs-pro/bases-ui/locale/zh-CN"), import("@univerjs-pro/bases-dashboard-ui/locale/zh-CN"),
    import("@univerjs/thread-comment-ui/locale/zh-CN"), import("@univerjs-pro/bases-thread-comment-ui/locale/zh-CN"),
  ]),
};

export type BaseSession = EditorSession;

/** On a phone the SDK's mobile interface draws the controls (phone.ts). */
export const phone = true;

export const mount: MountEditor<BaseSession> = async (container, file, data, { locale, formFactor }) => {
  const phone = await phoneFor(formFactor, () => import("./phone.base"));
  const { univer, newAPI } = await createProUniver(locale, localePacks[packLanguage(locale)](), phone);
  try {
    // The Base keeps its own layout: tables, views and field tools are the SDK's interface.
    univer.registerPlugin(UniverUIPlugin, { container, ribbonType: "grid", toolbar: false, footer: false });
    univer.registerPlugin(UniverProFormulaEnginePlugin, { notExecuteFormula: true });
    univer.registerPlugin(UniverRPCMainThreadPlugin, {
      workerURL: new Worker(new URL("./base.worker.ts", import.meta.url), { type: "module" }),
    });
    univer.registerPlugin(UniverBasesPlugin);
    univer.registerPlugin(UniverBasesUIPlugin, { workbench: { footer: false } });
    univer.registerPlugin(UniverBaseDashboardUIPlugin);
    univer.registerPlugin(UniverBasesThreadCommentUIPlugin);
    univer.registerPlugin(UniverWatermarkPlugin);
    univer.registerPlugin(UniverBasesExchangeClientPlugin);

    const api = newAPI();
    type Snapshot = NonNullable<Parameters<typeof api.createBase>[0]>;
    const base = api.createBase({ ...(data as Snapshot | undefined ?? getBasesEmptySnapshot(file.id)), id: file.id, name: file.name });
    return {
      api, commands: commandBridge(univer),
      save: () => base.save(),
      exchange: {
        imports: ["xlsx", "xls", "csv", "tsv"],
        importFile: (source) => api.importBaseToSnapshotAsync(source),
        exports: { xlsx: () => api.exportBaseBySnapshotAsync(base.save(), ExchangeFormat.XLSX) },
      },
      dispose: () => {
        univer.dispose();
        // The Base interface records the open table and view in the query string; drop it when leaving.
        if (window.location.search) window.history.replaceState(null, "", window.location.pathname + window.location.hash);
      },
      preview: () => base.getTables().map((table) => table.getName()).join("\n").slice(0, 300),
      zoom: () => undefined,
      watermark: watermarkControl(api),
    };
  } catch (error) {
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
    helpMenu(session),
  ];
}

export const toolbar = () => [];
