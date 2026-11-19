import { getBasesEmptySnapshot } from "@univerjs/core";
import { UniverBasesPlugin } from "@univerjs-pro/bases";
import { UniverBaseDashboardUIPlugin } from "@univerjs-pro/bases-dashboard-ui";
import { UniverBasesUIPlugin } from "@univerjs-pro/bases-ui";
import { UniverProFormulaEnginePlugin } from "@univerjs-pro/engine-formula";
import { UniverRPCMainThreadPlugin } from "@univerjs/rpc";
import { UniverUIPlugin } from "@univerjs/ui";
import "@univerjs-pro/bases-ui/lib/index.css";
import "@univerjs-pro/bases/facade";
import "@univerjs-pro/bases-dashboard/facade";
import "@univerjs-pro/bases-ui/facade";
import { commandBridge } from "./commands";
import { createProUniver } from "./pro";
import type { EditorContext, EditorSession, MountEditor } from "./session";
import { fileMenu, fullScreen, helpMenu, undoRedo } from "./shared";
import type { MenuGroup } from "../ui/menu";

const localePacks = {
  "en-US": () => Promise.all([
    import("@univerjs/design/locale/en-US"), import("@univerjs/ui/locale/en-US"), import("@univerjs/engine-formula/locale/en-US"),
    import("@univerjs-pro/bases/locale/en-US"), import("@univerjs-pro/bases-ui/locale/en-US"), import("@univerjs-pro/bases-dashboard-ui/locale/en-US"),
  ]),
  "zh-CN": () => Promise.all([
    import("@univerjs/design/locale/zh-CN"), import("@univerjs/ui/locale/zh-CN"), import("@univerjs/engine-formula/locale/zh-CN"),
    import("@univerjs-pro/bases/locale/zh-CN"), import("@univerjs-pro/bases-ui/locale/zh-CN"), import("@univerjs-pro/bases-dashboard-ui/locale/zh-CN"),
  ]),
};

export type BaseSession = EditorSession;

export const mount: MountEditor<BaseSession> = async (container, file, data, { locale }) => {
  const { univer, newAPI } = await createProUniver(locale, localePacks[locale]());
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

    const api = newAPI();
    type Snapshot = NonNullable<Parameters<typeof api.createBase>[0]>;
    const base = api.createBase({ ...(data as Snapshot | undefined ?? getBasesEmptySnapshot(file.id)), id: file.id, name: file.name });
    return {
      api, commands: commandBridge(univer),
      save: () => base.save(),
      dispose: () => {
        univer.dispose();
        // The Base interface records the open table and view in the query string; drop it when leaving.
        if (window.location.search) window.history.replaceState(null, "", window.location.pathname + window.location.hash);
      },
      preview: () => base.getTables().map((table) => table.getName()).join("\n").slice(0, 300),
      zoom: () => undefined,
    };
  } catch (error) {
    univer.dispose();
    throw error;
  }
};

type Context = EditorContext<BaseSession>;

export function menus(): MenuGroup<Context>[] {
  return [
    fileMenu<BaseSession>(),
    { id: "edit", label: "Edit", entries: undoRedo<BaseSession>() },
    { id: "view", label: "View", entries: [fullScreen<BaseSession>()] },
    helpMenu<BaseSession>(),
  ];
}

export const toolbar = () => [];
