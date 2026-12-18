// Adapted for Open Workspace to use the installed Material Symbols.
import { RefreshCw as LoaderCircle } from "@open-workspace/client-core/ui/icons";
import type { ReactElement } from "react";
import { cn } from "./cn.js";
import { useT } from "@open-workspace/client-core/i18n";

export function Spinner({ className }: { readonly className?: string }): ReactElement {
  const t = useT();
  return (
    <output aria-label={t("office.comparison.loading")} className={cn("inline-flex size-7", className)}>
      <LoaderCircle aria-hidden="true" className="size-full animate-spin text-foreground/60" />
    </output>
  );
}
