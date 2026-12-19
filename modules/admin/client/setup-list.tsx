import { useCallback, useEffect, useState } from "react";
import { ChevronDown } from "@open-workspace/client-core/ui/icons";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { translateText, useT } from "@open-workspace/client-core/i18n";
import { setupCapabilities, type SetupStepView, type SetupView } from "@open-workspace/core/setup";

/*
 * What is left of the first set-up, at the top of Admin's home (FR1, SET-003, SET-053): one line per step neither done
 * nor dismissed, with its state and what it keeps absent, as Google Admin's set-up lists show what is left. It is gone
 * once every step is done or dismissed. "Continue" opens the step on the set-up pages.
 */

const named = (step: SetupStepView, field: "title" | "description") => translateText(`${step.module}.setup.${step.id.split(".")[1]}.${field}`, step[field]);

export function SetupList() {
  const t = useT();
  const [expanded, setExpanded] = useState(true);
  const [view, setView] = useState<SetupView | null>();
  const load = useCallback(() => void callCapability<SetupView>(setupCapabilities.get.id, {}).then(setView, () => setView(null)), []);
  useEffect(load, [load]);
  if (!view || !view.left) return null;
  const left = view.steps.filter((step) => step.state !== "done" && step.state !== "dismissed");
  const dismiss = (step: SetupStepView) => void callCapability(setupCapabilities.dismiss.id, { step: step.id }).then(load, load);
  const state = (step: SetupStepView) => step.waitingFor.length
    ? t("admin.setup.waitingFor", { steps: step.waitingFor.map((id) => named(view.steps.find((entry) => entry.id === id) ?? { ...step, id, title: id }, "title")).join(", ") })
    : step.state === "later" ? t("admin.setup.later") : t("admin.setup.todo");
  return <section className="ad-setup" aria-labelledby="ad-setup-title">
    <div className="ad-setup-header">
      <div>
        <h2 id="ad-setup-title">{t("admin.setup.title")}</h2>
        <p className="ad-lead">{t("admin.setup.lead", { count: left.length })}</p>
      </div>
      <button type="button" className="ad-text-button" aria-labelledby="ad-setup-title" aria-expanded={expanded}
        aria-controls="ad-setup-steps" onClick={() => setExpanded(!expanded)}><ChevronDown size={20}/></button>
    </div>
    <ul id="ad-setup-steps" hidden={!expanded}>
      {left.map((step) => <li key={step.id} data-state={step.state}>
        <div>
          <strong>{named(step, "title")}</strong>
          <span>{state(step)}</span>
          {step.state === "later" && step.meanwhile && <small>{step.meanwhile}</small>}
        </div>
        <div className="ad-setup-actions">
          {!step.required && <button type="button" className="ad-text-button" onClick={() => dismiss(step)}>{t("admin.setup.dismiss")}</button>}
          <a className="ad-button" href={`#/setup?step=${encodeURIComponent(step.id)}`}>{t("admin.setup.continue")}</a>
        </div>
      </li>)}
    </ul>
  </section>;
}
