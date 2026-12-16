import { CommandType } from "@univerjs/core";
import { DISABLE_AUTO_FOCUS_KEY } from "@univerjs/ui";
import type { EditorEvents, EditorModule } from "@open-workspace/client-core/editor/session";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { subscribeDecisionEvidencePicker } from "@open-workspace/client-core/decision-evidence-menu";
import { isPresentableKind } from "@open-workspace/core/call-presentation";
import { contentRevision } from "@open-workspace/core/files";
import { officeReviewCapabilities, type DocumentReviewSetting } from "@open-workspace/core/office-review";
import type { OfficeKind } from "./kinds";
import { registerMessages } from "@open-workspace/client-core/i18n";
import type { EditorSession, OfficeMountOptions, ProductModule } from "./session";
import { watchPassage } from "./knowledge-navigation";
import { watchCommentStances } from "./comment-stances";
import { watchOfficeLinkTarget } from "./link-target";
import { resolvePinnedFileRevision } from "./historical-snapshot";
import { comparisonOf } from "./compare";
import { agentApp } from "./agent-page";

// The menus and toolbars of every editor keep their English beside their entries; their translations come here.
registerMessages("office.menu", { "zh-CN": () => import("./menus.zh-CN") });

/**
 * One entry per product. Each module is its own chunk and loads when a file of that kind opens,
 * so the workspace home never pays for an editor it does not show.
 */
// Each module is typed against its own session; the shell only uses the shared `EditorSession` surface.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const products: Record<OfficeKind, () => Promise<ProductModule<any>>> = {
  doc: () => import("./doc"),
  smartdoc: () => import("./smartdoc"),
  sheet: () => import("./sheet"),
  slide: () => import("./slide"),
  base: () => import("./base"),
  board: () => import("./board"),
  pdf: () => import("./pdf"),
};

/** Tells the shell what a Univer editor does, in the shell's terms. Every command runs through the SDK's event. */
function watch({ api }: EditorSession, unitId: string, events: EditorEvents, grown: Set<() => void>) {
  const commands = api.addEvent(api.Event.CommandExecuted, (event) => {
    // A mutation is a change to a document. Other units, such as a cell editor's own document, are not the file.
    if (event.type === CommandType.MUTATION && (!event.params?.unitId || event.params.unitId === unitId)) events.edited();
    if (event.type === CommandType.MUTATION && event.params?.unitId === unitId && !event.options?.onlyLocal && !event.options?.fromCollab) {
      events.mutation?.({ id: event.id, params: { ...event.params, unitId } });
    }
    events.acted();
  });
  // Feature plugins register many commands only once the editor has rendered or settled.
  const lifecycle = api.addEvent(api.Event.LifeCycleChanged, () => events.grew());
  // What the editor learns from the server after it opened, such as the document's review setting.
  const told = () => events.grew();
  grown.add(told);
  const stopEvidencePicker = subscribeDecisionEvidencePicker(() => events.grew());
  return () => { stopEvidencePicker(); commands.dispose(); lifecycle.dispose(); grown.delete(told); };
}

/**
 * The document's "Agent changes need review" (AP5), read once the editor is open, so that File › Agent changes can be
 * disabled with the reason where the organization does not offer worktrees: a menu decides from what the editor holds,
 * and the organization's setting is the server's. Opening the document does not wait for it.
 */
async function readReview(session: EditorSession, id: string, grown: Set<() => void>) {
  try {
    const { enabled, limit } = await callCapability<DocumentReviewSetting>(officeReviewCapabilities.get, { id });
    session.review = { enabled, ...(limit ? { limit } : {}) };
    for (const tell of grown) tell();
  } catch {
    // A server without the setting, or a document one can no longer read: the entry stays, and its dialog says why.
  }
}

/**
 * The editor of one Office kind, as the platform's editor shell takes it (platform/client-core/src/editor/session.ts).
 * This file imports the SDK, so the manifest reaches it through `import()` and it stays out of the first page.
 */
export async function load(kind: OfficeKind): Promise<EditorModule> {
  const product = await products[kind]();
  return {
    ...product,
    // Every Office editor can be mounted on the workspace server's collaboration (collaboration.ts).
    collaborates: true,
    // A draft kept on a conflict is compared with the file cell by cell or paragraph by paragraph (ENT-001).
    ...(comparisonOf(kind) ? { compare: comparisonOf(kind) } : {}),
    async mount(container, file, data, options) {
      const session: EditorSession = await product.mount(container, file, data, options);
      // In development the Facade is reachable from the console, so a result can be read back from the model.
      if (import.meta.env.DEV) Object.assign(window, { univerAPI: session.api, univerCommands: session.commands });
      const grown = new Set<() => void>();
      const presenting = Boolean(options.presentation);
      const viewer = Boolean((options as OfficeMountOptions).view || options.readOnly);
      // A browser agent's page works as its app, which the editor learnt while it opened.
      const app = viewer || presenting ? undefined : agentApp(file.id);
      if (app !== undefined) session.agent = { app };
      // An editor that only shows a document, as a merge preview, call presentation or read-only preview, skips review lookup.
      else if (options.collaboration && !viewer && !presenting) void readReview(session, file.id, grown);
      if (presenting && isPresentableKind(file.kind)) {
        const { takePresentationTarget } = await import("./collaboration");
        const target = takePresentationTarget(container);
        if (target) {
          const { createPresentationBridge } = await import("./presentation");
          session.presentation = await createPresentationBridge(target.univer, target.kind, target.fileId, container, options.presentation!.role);
        }
      }
      return Object.assign(session, {
        watch(events: EditorEvents) {
          const stop = watch(session, file.id, events, grown);
          // Temporary import/template editors and merge/snapshot previews skip live navigation hooks,
          // while read-only viewers opening a live file MUST still resolve evidence anchors and historical snapshots (ADR 0117).
          const isViewOverlay = Boolean((options as OfficeMountOptions).view);
          const isLiveCanvas = app === undefined && !isViewOverlay && !presenting;
          const isInteractive = app === undefined && !viewer && !presenting;
          let latestPinnedRevision = String(contentRevision(file));
          if (isLiveCanvas && options.collaboration) {
            void resolvePinnedFileRevision(file.id, latestPinnedRevision).then((resolved) => {
              latestPinnedRevision = resolved;
            });
          }
          const stopPassage = !file.protected && isLiveCanvas
            ? watchPassage(container, session, file.id, file.kind, options.locale) : undefined;
          const stopCommentStances = !file.protected && isInteractive
            ? watchCommentStances(
                session,
                file.id,
                Boolean(file.capabilities?.canComment || file.capabilities?.canEdit),
                file.name,
                () => latestPinnedRevision,
              )
            : undefined;
          const stopTarget = isLiveCanvas ? watchOfficeLinkTarget(session, file.id) : undefined;
          // @ in the text, for whoever may write in it (MN2), and in comments, for whoever may comment (MN3). Loaded with its editor's SDK packages, apart from the shell.
          let stopMentions: (() => void) | undefined, stopped = false;
          if (isInteractive && session.mentionHost && (file.capabilities?.canEdit !== false || file.capabilities.canComment)) {
            void import("./mentions").then(({ watchMentions }) => { if (!stopped) stopMentions = watchMentions(container, session.mentionHost!, file, session.api); });
          } else if (!app && !presenting && session.mentionHost) {
            void import("./mention-cards").then(({ watchMentionCards }) => { if (!stopped) stopMentions = watchMentionCards(session.mentionHost!.injector, file.id); });
          }
          return () => { stopped = true; stopMentions?.(); stopTarget?.(); stopCommentStances?.(); stopPassage?.(); stop(); };
        },
        // The SDK's own switch for "do not reach for the keyboard". An editor that is still opening claims the
        // focus once, and a claim that fails against the shell's open menu is never made again: it then takes
        // no typing until the page is loaded again. Held, the SDK waits and claims it when it is let go.
        holdFocus: (held: boolean) => session.commands.setContext(DISABLE_AUTO_FOCUS_KEY, held),
      });
    },
  };
}
