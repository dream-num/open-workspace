import { createRoot } from "react-dom/client";
import { driveAccessCheck, FileAccessDialog, needsAccessDialog } from "@open-workspace/client-core/files/FileAccessDialog";
import { useT } from "@open-workspace/client-core/i18n";
import type { FileAccessCheck } from "@open-workspace/core/file-sending";

/** Check the selected person before editing the text. Closing the editor cancels a pending choice. */
export function mentionAccess(container: HTMLElement, file: string) {
  let cancel: (() => void) | undefined;

  async function choose(person: { id: string; name: string }, beforeDialog: () => void, stillAsking: () => boolean): Promise<"notify" | "quiet" | "cancel"> {
    cancel?.();
    const controller = new AbortController();
    cancel = () => controller.abort();
    const check = () => driveAccessCheck([file], [{ kind: "user", ...person }]);
    let checked: FileAccessCheck | undefined;
    try { checked = await check(); } catch { /* The dialog retries the check and displays its error if it still fails. */ }
    if (controller.signal.aborted || !stillAsking()) return "cancel";
    if (checked && !needsAccessDialog(checked)) { cancel = undefined; return "notify"; }

    beforeDialog();
    const holder = document.createElement("div");
    container.append(holder);
    const root = createRoot(holder);
    return new Promise((resolve) => {
      let settled = false;
      function finish(choice: "notify" | "quiet" | "cancel") {
        if (settled) return;
        settled = true;
        cancel = undefined;
        root.unmount();
        holder.remove();
        resolve(choice);
      }
      cancel = () => finish("cancel");
      function Choice() {
        const t = useT();
        const quiet = t("office.mention.withoutNotifying");
        return <FileAccessDialog check={checked ?? check} shareLabel={t("office.mention.share")} proceedLabel={quiet}
          texts={{ dontShare: quiet }} onDone={({ shared }) => finish(shared ? "notify" : "quiet")} onCancel={() => finish("cancel")}/>;
      }
      root.render(<Choice/>);
    });
  }

  return { choose, stop: () => cancel?.() };
}
