import { useEffect, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { appById, turnedOff } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { ConversionPath, Plus, X } from "@open-workspace/client-core/ui/icons";
import type { SkillFlow } from "@open-workspace/copilot-contracts";

interface ManualFlow {
  id: string;
  name: string;
  activeRevision: number;
  definition: { input?: { schema?: { document?: { properties?: Record<string, unknown> } } } };
}

/** The composer and skill editor must offer the same manual flows. Only read them on demand. */
export function useManualFlows(requested: boolean) {
  const session = useSession();
  const app = appById("flows");
  const enabled = app && app.state !== "planned" && !turnedOff(app, session?.servicesOff);
  const [choices, setChoices] = useState<ManualFlow[]>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const load = Boolean(enabled && requested);
  useEffect(() => {
    setFailed(false);
    setChoices(undefined);
    if (!load) return;
    let cancelled = false;
    void callCapability<ManualFlow[]>("automation.flow.list", { format: "document", starter: "manual", activeAsCaller: true })
      .then((flows) => { if (!cancelled) setChoices(flows); }, () => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [load, attempt, session?.principal?.user.id, session?.principal?.workspace?.id]);
  return { enabled, choices: load ? choices : undefined, failed: load && failed, retry: () => setAttempt(value => value + 1) };
}

export function SkillFlows({ selected, disabled, onChange }: {
  selected: SkillFlow[];
  disabled?: boolean;
  onChange(flows: SkillFlow[]): void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const { enabled, choices, failed, retry } = useManualFlows(open || selected.length > 0);
  if ((!enabled || disabled) && !selected.length) return null;
  const available = choices?.filter(flow => !selected.some(link => link.id === flow.id && link.revision === flow.activeRevision));
  const add = (flow: ManualFlow) => {
    const link = { id: flow.id, name: flow.name, revision: flow.activeRevision };
    onChange([...selected.filter(item => item.id !== link.id), link]);
    setOpen(false);
  };
  const inputs = (flow: ManualFlow) => {
    const fields = Object.keys(flow.definition.input?.schema?.document?.properties ?? {});
    return fields.length ? <small>{t("copilot.skills.flowInputs", { names: fields.join(", ") })}</small> : null;
  };
  return <div className="cp-skill-flows" role="group" aria-label={t("copilot.skills.flows")}>
    {selected.map(link => {
      const flow = choices?.find(item => item.id === link.id);
      return <div key={link.id} className="cp-skill-flow">
        <ConversionPath size={20}/>
        <span>{flow?.name ?? link.name}
          {flow && flow.activeRevision === link.revision ? inputs(flow)
            : (!enabled || choices) && <small>{t(flow ? "copilot.skills.flowChanged" : "copilot.skills.flowMissing")}</small>}
        </span>
        {!disabled && <button type="button" className="cp-link" aria-label={t("copilot.skills.removeFlow", { name: flow?.name ?? link.name })}
          onClick={() => onChange(selected.filter(item => item.id !== link.id))}><X size={18}/></button>}
      </div>;
    })}
    {enabled && !disabled && <button type="button" className="cp-link" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? t("copilot.skills.cancel") : <><Plus size={18}/>{t("copilot.skills.addFlow")}</>}
    </button>}
    {(open || selected.length > 0) && <p className="cp-help">{t("copilot.skills.flowHelp")}</p>}
    {failed && <p role="alert" className="cp-error">{t("copilot.skills.flowFailed")} <button type="button" className="cp-link" onClick={retry}>{t("copilot.skills.retryFlows")}</button></p>}
    {open && !failed && (!available ? <LoadingBar label={t("copilot.loading")}/>
      : !available.length ? <p role="status">{t("copilot.skills.flowEmpty")}</p>
      : <div className="cp-skill-flow-options">{available.map(flow => <button type="button" className="cp-skill-flow" key={flow.id} onClick={() => add(flow)}>
        <ConversionPath size={20}/><span>{flow.name}{inputs(flow)}</span><Plus size={18}/>
      </button>)}</div>)}
  </div>;
}
