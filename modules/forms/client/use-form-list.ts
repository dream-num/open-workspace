import { useEffect, useState } from "react";
import { sessionScope, useSession } from "@open-workspace/client-core/account";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { formsApi, type FormListItem } from "./api";

export function useFormList() {
  const scope = sessionScope(useSession());
  const [revision, setRevision] = useState("");
  const [result, setResult] = useState<{ scope: string; forms: FormListItem[]; error?: string }>();
  const refresh = () => setRevision(current => current + ".");
  useLiveEvents(["forms.form.*", "authorization.access.*", "authorization.protection.*", "drive.label.*", "drive.file.label.*"], event => setRevision(event.id), refresh);
  useEffect(() => {
    if (!scope) return;
    let active = true;
    void formsApi.list().then(({ forms }) => {
      if (active) setResult({ scope, forms });
    }, error => {
      if (active) setResult({ scope, forms: [], error: String(error.message ?? error) });
    });
    return () => { active = false; };
  }, [scope, revision]);
  const current = scope && result?.scope === scope ? result : undefined;
  return { forms: current?.forms ?? [], error: current?.error, refresh };
}
