import type { ComponentProps } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";

/** Keep native calendar and keyboard behavior, but show the workspace hint when the field is empty. */
export function DateField(props: ComponentProps<"input">) {
  const locale = useLocale();
  const t = useT();
  return (
    <span className="ap-date">
      <input {...props} type="date" lang={locale} />
      {!props.value && <span aria-hidden="true">{t("approvals.form.dateHint")}</span>}
    </span>
  );
}
