import { useState } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import type { AccessReviewByPersonResult, DepartmentAssignment } from "@open-workspace/core/access-review";
import type { ConfigValue, EffectiveSetting } from "@open-workspace/core/configuration";
import { capability, Failure, useAnswer, useRefusal } from "./shared";

interface Policy {
  key: string;
  label: string;
  translations?: Record<string, { label?: string }>;
  floor?: boolean;
  effective: EffectiveSetting;
  next?: EffectiveSetting;
  trace: {
    layer: string;
    value?: ConfigValue;
    departmentId?: string;
    groups?: string[];
    lock?: string;
    candidates?: { id: string; value?: ConfigValue; rank?: number; lock?: string }[];
  }[];
}

interface Report {
  settings: Policy[];
  names: Record<string, string>;
  groups: string[];
  nextGroups?: string[];
}

function usePolicyLabels() {
  const t = useT();
  const locale = useLocale();
  const label = (policy: Policy) => policy.translations?.[locale]?.label ?? policy.label ?? policy.key;
  const value = (item?: ConfigValue) => typeof item === "boolean" ? t(item ? "organization.groups.yes" : "organization.groups.no")
    : Array.isArray(item) ? item.join(", ") : String(item ?? "—");
  const source = (names: Report["names"], layer: string, department?: string, groups?: string[]) =>
    department ? names[department] ?? department : groups?.length ? groups.map(id => names[id] ?? id).join(", ") : t(`organization.groups.${layer}`);
  return { label, value, source };
}

export function MemberPolicies({ userId }: { userId: string }) {
  const t = useT();
  const { label, value, source } = usePolicyLabels();
  const { answer, failure } = useAnswer<Report>("admin.setting.member", { userId });
  const [search, setSearch] = useState("");
  if (!answer) return failure ? <Failure text={failure}/> : <p role="status">{t("organization.groups.pending")}</p>;
  const { names, groups, settings } = answer;
  const rows = settings.filter(p => [p.key, label(p), source(names, p.effective.source, p.effective.sourceDepartment, p.effective.sourceGroups)]
    .join(" ").toLowerCase().includes(search.trim().toLowerCase()))
    .sort((a, b) => Number(b.trace.length > 1) - Number(a.trace.length > 1));
  return <section className="og-card og-section og-policy-list">
    <h2>{t("organization.groups.policies")}</h2>
    {groups.length > 0 && <p className="og-chip-list">{groups.map(id => <a key={id} className="og-dept-badge" href={`#/admin/p/organization.groups/${encodeURIComponent(id)}`}>{names[id] ?? id}</a>)}</p>}
    <input type="search" className="ad-input" aria-label={t("organization.groups.findPolicy")} placeholder={t("organization.groups.findPolicy")}
      value={search} onChange={event => setSearch(event.target.value)}/>
    <details open={Boolean(search) || undefined}>
      <summary>{t("organization.groups.policies")} ({rows.length})</summary>
      {rows.map(policy => {
        const result = policy.effective;
        return <details className="og-card" key={policy.key}>
          <summary>{label(policy)} · <strong>{value(result.value)}</strong> · {source(names, result.source, result.sourceDepartment, result.sourceGroups)}
            {result.sourceGroupRank && <> · {t("organization.groups.rank", { rank: result.sourceGroupRank })}</>}
            {policy.floor && <> · {t("organization.groups.floor")}</>}
            {result.locked && <> · {result.locked.reason}</>}
          </summary>
          <small>{policy.key}</small>
          <ol>{policy.trace.map((step, index) => <li key={index}>
            {source(names, step.layer, step.departmentId, step.groups)} · {value(step.value)} {step.lock}
            {step.candidates && step.candidates.length > 1 && <ul>{step.candidates.map(candidate => <li key={candidate.id}>
              {names[candidate.id] ?? candidate.id} · {value(candidate.value)} {candidate.lock}
              {candidate.rank && <> · {t("organization.groups.rank", { rank: candidate.rank })}</>}
            </li>)}</ul>}
          </li>)}</ol>
        </details>;
      })}
    </details>
  </section>;
}

function rolesOf(result: AccessReviewByPersonResult) {
  return new Map(result.entries.map(({ resource, role }) => [`${resource.type} · ${resource.id}`, role]));
}

export function TransferPreview({ userId, assignment }: { userId: string; assignment: DepartmentAssignment }) {
  const t = useT();
  const refusal = useRefusal();
  const { label, value } = usePolicyLabels();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [report, setReport] = useState<{ summary: string; changes: string[]; partial: boolean }>();
  async function preview() {
    setBusy(true);
    setFailure("");
    try {
      const { settings, groups, nextGroups = [], names } = await capability<Report>("admin.setting.member", { userId, assignment });
      const before = await capability<AccessReviewByPersonResult>("authorization.review.byPerson", { userId });
      const after = await capability<AccessReviewByPersonResult>("authorization.review.byPerson", { userId, assignment });
      const memberships = [
        ...groups.filter(id => !nextGroups.includes(id)).map(id => "− " + (names[id] ?? id)),
        ...nextGroups.filter(id => !groups.includes(id)).map(id => "+ " + (names[id] ?? id)),
      ];
      const policies = settings.filter(p => p.next && JSON.stringify([p.effective.value, p.effective.locked]) !== JSON.stringify([p.next.value, p.next.locked]))
        .map(p => `${label(p)} · ${value(p.effective.value)} ${p.effective.locked?.reason ?? ""} → ${value(p.next?.value)} ${p.next?.locked?.reason ?? ""}`);
      const from = rolesOf(before);
      const to = rolesOf(after);
      const partial = before.entries.length < before.totalResources || after.entries.length < after.totalResources;
      const resources = partial ? [] : [...new Set([...from.keys(), ...to.keys()])].filter(id => from.get(id) !== to.get(id))
        .map(id => `${id} · ${from.get(id) ?? "—"} → ${to.get(id) ?? "—"}`);
      setReport({
        summary: t(partial ? "organization.groups.transferShort" : "organization.groups.transferSummary", { groups: memberships.length, settings: policies.length, resources: resources.length }),
        changes: [...memberships, ...policies, ...resources],
        partial,
      });
    } catch (error) { setFailure(refusal(error)); } finally { setBusy(false); }
  }
  return <div>
    <button type="button" className="ad-button" disabled={busy} onClick={() => void preview()}>
      {t(busy ? "organization.groups.pending" : "organization.groups.transfer")}
    </button>
    <Failure text={failure}/>
    {report && <div role="status">
      <strong>{report.summary}</strong>
      <ul>{report.changes.map((change, index) => <li key={index}>{change}</li>)}</ul>
      <p className="og-hint">{t("organization.groups.transferNote")}</p>
      {report.partial && <p>{t("organization.groups.transferPartial")}</p>}
    </div>}
  </div>;
}
