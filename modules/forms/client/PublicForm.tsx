import { useEffect, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import type { RespondentFormView } from "@open-workspace/forms-contracts";
import { formsApi, type PublicApiError } from "./api";
import { FormRunner } from "./FormRunner";
import "./forms.css";

export default function PublicForm({ route }: { route: string }) {
  const t = useT();
  const [pathPart, queryPart = ""] = route.split("?");
  const token = decodeURIComponent(pathPart.replace(/^\/public-forms\//, "").split("/")[0] ?? "");
  const [form, setForm] = useState<RespondentFormView | null>(null);
  const [error, setError] = useState<PublicApiError | null>(null);

  useEffect(() => {
    if (!token) return;
    let alive = true;
    void formsApi.getPublicForm(token).then((res) => {
      if (!alive) return;
      if (res.ok) setForm(res.data);
      else setError(res.error);
    });
    return () => { alive = false; };
  }, [token]);

  if (error) {
    const signInRequired = error.detail?.reason === "sign_in_required";
    const message = signInRequired ? t("forms.public.signInRequired")
      : error.code === "not_found" ? t("forms.public.unavailable") : error.message;
    return (
      <div className="fm-shell">
        <div className="fm-canvas">
          <div className="fm-card fm-card-header fm-col">
            <h1 style={{ margin: 0 }}>{signInRequired ? t("forms.public.signInRequiredTitle") : t("forms.public.unavailableTitle")}</h1>
            <div className="fm-banner fm-banner-error" role="alert">{message}</div>
            {signInRequired && (
              <a className="fm-btn fm-btn-primary" href="#/forms" style={{ width: "fit-content" }}>
                {t("forms.public.signInAction")}
              </a>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (!form) {
    return (
      <div className="fm-shell">
        <div className="fm-canvas">
          <div className="fm-card" role="status">{t("forms.loading")}</div>
        </div>
      </div>
    );
  }

  return <FormRunner form={form} publicToken={token} initialQuery={queryPart} />;
}
