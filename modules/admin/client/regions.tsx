import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { displayDate } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { translateText, useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import "./regions.css";

/*
 * Account › Data regions (G9; GLB-055 to GLB-058): where the organization's data lives, the regions the deployment
 * has, and moving the organization to another one. It takes the place the console kept for it (console.tsx) and
 * calls the region module's capabilities (modules/region/server). The residency policy itself is three of the
 * module's settings, which the console draws under this page as it draws any module's, each with what is in effect,
 * where it comes from and its own Change.
 */

interface Region { id: string; name: string; place?: string; storage: string[]; processing: string[]; home: boolean; registered: boolean; version: number; organizations: number }
interface Line { limited: boolean; permitted: string[]; source: string }
interface Assignment {
  workspace: string; region: Region; since?: string; version: number; policy: { store: Line; process: Line; send: Line }; unknown: string[];
  migration?: { id: string; state: string; target: string };
}
interface Finding { check: string; state: "passed" | "warning" | "blocked"; message: string }
interface Move {
  id: string; source: string; target: string; state: string; version: number; ready: boolean; findings: Finding[]; inventory: { kind: string; items: number }[]; oldCopiesDays: number; note?: string;
  requestedAt: string; requestedBy: { name: string }; authorizedBy?: { name: string }; copied?: Record<string, number>; error?: { code: string; message: string };
  oldCopies?: { state: "kept" | "removed"; until: string }; history: { at: string; state: string; by?: { name: string }; note?: string }[];
}
interface ComplianceProvider { module: string; id: string; name: string; kind: string; region?: string; stores: boolean; processes: boolean; compliant: boolean }
interface ComplianceService { service: string; label: string; covered: boolean; status: "compliant" | "non_compliant" | "not_installed"; providers: ComplianceProvider[] }
interface DepartmentRegion { departmentId: string; name: string; displayPath: string; parentId: string | null; assignedRegionId: string | null; effectiveRegionId: string; inherited: boolean; compliant: boolean; assignedAt?: string; note?: string }
interface ComplianceReport {
  workspace: string; generatedAt: string;
  summary: { totalServices: number; coveredServices: number; compliantServices: number; nonCompliantServices: number; departmentOverrides: number; status: "compliant" | "attention_needed" | "non_compliant" };
  services: ComplianceService[];
  departments: DepartmentRegion[];
}
interface ResidencyDecision { allowed: boolean; action: string; organizationRegion: string; region?: string; destination?: string; reason?: string }

const ended = (state: string) => state === "completed" || state === "failed" || state === "cancelled";
/** While a move can still be stopped: before nothing of the organization may be written. */
const stoppable = (state: string) => ["planned", "queued", "checking", "copying"].includes(state);
const list = (text: string) => text.split(",").map((item) => item.trim()).filter(Boolean);

/** Account › Data regions. */
export default function Regions() {
  const t = useT();
  const locale = useLocale();
  const when = (instant: string) => displayDate(instant, locale, { dateStyle: "medium", timeStyle: "short" });
  const deployment = Boolean(useSession()?.principal?.scopes.includes("admin"));
  const [assignment, setAssignment] = useState<Assignment>();
  const [regions, setRegions] = useState<Region[]>();
  const [moves, setMoves] = useState<Move[]>();
  const [compliance, setCompliance] = useState<ComplianceReport>();
  const [failure, setFailure] = useState("");
  // What an action was refused with stays until the next action; reading again does not take it away.
  const [refusal, setRefusal] = useState("");
  const [busy, setBusy] = useState(false);
  const [target, setTarget] = useState("");
  const [note, setNote] = useState("");
  const [draft, setDraft] = useState({ id: "", name: "", place: "", storage: "database, objects", processing: "api, worker" });
  const [deptId, setDeptId] = useState("");
  const [deptRegion, setDeptRegion] = useState("");
  const [deptNote, setDeptNote] = useState("");
  const [checkAction, setCheckAction] = useState<"store" | "process" | "send">("store");
  const [checkRegion, setCheckRegion] = useState("");
  const [checkDestination, setCheckDestination] = useState("");
  const [checkDept, setCheckDept] = useState("");
  const [checkResult, setCheckResult] = useState<ResidencyDecision>();

  const load = useCallback(() => Promise.all([
    capability<Assignment>("region.assignment.get").then(setAssignment),
    capability<{ regions: Region[] }>("region.region.list").then((answer) => setRegions(answer.regions)),
    capability<Move[]>("region.migration.list", { limit: 5 }).then(setMoves),
    capability<ComplianceReport>("region.compliance.report").then(setCompliance).catch(() => undefined),
  ]).then(() => setFailure(""), (error: unknown) => setFailure(errorText(error))), []);
  // The newest move is the one shown: the one under way, or the last that ended.
  const move = moves?.[0];
  const moving = Boolean(move && !ended(move.state));
  const running = moving && move?.state !== "planned";
  useEffect(() => {
    void load();
    // What a move does changes while one looks at it, and the policy is changed in the rows under this page: it is
    // read again every five seconds, as the tasks are, and every two while a move runs.
    const timer = window.setInterval(() => void load(), running ? 2000 : 5000);
    return () => window.clearInterval(timer);
  }, [load, running]);

  async function act(work: () => Promise<unknown>) {
    setBusy(true);
    setRefusal("");
    try { await work(); await load(); } catch (error) { setRefusal(errorText(error)); } finally { setBusy(false); }
  }
  const register = (event: FormEvent) => {
    event.preventDefault();
    void act(async () => {
      await capability("region.region.register", {
        id: draft.id.trim(), name: draft.name.trim(), ...(draft.place.trim() ? { place: draft.place.trim() } : {}), storage: list(draft.storage), processing: list(draft.processing), expectedVersion: 0,
      });
      setDraft({ id: "", name: "", place: "", storage: "database, objects", processing: "api, worker" });
    });
  };
  const plan = (event: FormEvent) => {
    event.preventDefault();
    void act(() => capability("region.migration.plan", { target, ...(note.trim() ? { note: note.trim() } : {}) }).then(() => { setTarget(""); setNote(""); }));
  };
  const assignDepartment = (event: FormEvent) => {
    event.preventDefault();
    void act(() => capability("region.department.set", {
      departmentId: deptId,
      region: deptRegion,
      ...(deptNote.trim() ? { note: deptNote.trim() } : {}),
    }).then(() => { setDeptId(""); setDeptRegion(""); setDeptNote(""); }));
  };
  const testResidency = (event: FormEvent) => {
    event.preventDefault();
    void act(async () => {
      const decision = await capability<ResidencyDecision>("region.residency.check", {
        action: checkAction,
        ...(checkRegion.trim() ? { region: checkRegion.trim() } : {}),
        ...(checkAction === "send" && checkDestination.trim() ? { destination: checkDestination.trim() } : {}),
        ...(checkDept ? { departmentId: checkDept } : {}),
      });
      setCheckResult(decision);
    });
  };

  const allowed = (line: Line, own: string) => !line.limited ? t("admin.regions.noLimit")
    : line.permitted.filter((entry) => entry !== own).length ? t("admin.regions.ownAnd", { regions: line.permitted.filter((entry) => entry !== own).join(", ") }) : t("admin.regions.ownOnly");
  const sent = (line: Line) => !line.limited ? t("admin.regions.noLimit") : line.permitted.length ? line.permitted.join(", ") : t("admin.regions.nowhere");
  const others = (regions ?? []).filter((region) => region.id !== assignment?.region.id);

  return <>
    <h1>{t("admin.regions.title")}</h1>
    <p className="ad-lead">{t("admin.regions.lead")}</p>
    {(refusal || failure) && <p className="ad-error" role="alert">{refusal || failure}</p>}
    {!assignment && !failure && <LoadingBar label={t("admin.loading")}/>}

    {assignment && <section className="ad-section" aria-labelledby="rg-home">
      <h2 id="rg-home">{t("admin.regions.yours")}</h2>
      <table className="ad-table rg-facts" aria-labelledby="rg-home">
        <tbody>
          <tr><th scope="row">{t("admin.regions.region")}</th><td>
            <div className="rg-region-cell">
              <strong>{assignment.region.name}</strong><code className="ad-code">{assignment.region.id}</code>
              {assignment.region.home && <span className="ad-status">{t("admin.regions.thisDeployment")}</span>}
              {!assignment.region.registered && !assignment.region.home && <span className="ad-status refused">{t("admin.regions.notRegistered")}</span>}
            </div>
            {assignment.region.place && <div className="ad-hint">{assignment.region.place}</div>}
          </td></tr>
          <tr><th scope="row">{t("admin.regions.since")}</th><td>{assignment.since ? when(assignment.since) : t("admin.regions.always")}</td></tr>
          <tr><th scope="row">{t("admin.regions.stored")}</th><td>{allowed(assignment.policy.store, assignment.region.id)}</td></tr>
          <tr><th scope="row">{t("admin.regions.processed")}</th><td>{allowed(assignment.policy.process, assignment.region.id)}</td></tr>
          <tr><th scope="row">{t("admin.regions.sent")}</th><td>{sent(assignment.policy.send)}</td></tr>
        </tbody>
      </table>
      {assignment.unknown.length > 0 && <p className="rg-caution" role="status">{t("admin.regions.unknown", { regions: assignment.unknown.join(", ") })}</p>}
      <p className="ad-hint rg-note">{t("admin.regions.notLaw")}</p>
    </section>}

    {compliance && <section className="ad-section" aria-labelledby="rg-compliance">
      <h2 id="rg-compliance">{t("admin.regions.compliance.title")}</h2>
      <p className="ad-lead">{t("admin.regions.compliance.lead")}</p>
      <div className="rg-compliance-bar" role="status">
        <span className={`ad-status ${compliance.summary.status === "compliant" ? "rg-ok" : compliance.summary.status === "non_compliant" ? "rg-failed" : "rg-warning"}`}>
          {t(`admin.regions.compliance.status.${compliance.summary.status}`)}
        </span>
        <span>{t("admin.regions.compliance.summary", {
          compliant: compliance.summary.compliantServices,
          total: compliance.summary.totalServices,
          overrides: compliance.summary.departmentOverrides,
        })}</span>
      </div>
      <div className="ad-scroll"><table className="ad-table ad-records" aria-labelledby="rg-compliance">
        <thead><tr>
          <th>{t("admin.regions.compliance.service")}</th>
          <th>{t("admin.regions.compliance.providers")}</th>
          <th>{t("admin.regions.compliance.region")}</th>
          <th>{t("admin.regions.result")}</th>
        </tr></thead>
        <tbody>{compliance.services.map((svc) => (
          <tr key={svc.service}>
            <td className="ad-record-title"><strong>{svc.label}</strong></td>
            <td data-label={t("admin.regions.compliance.providers")}>{svc.providers.length ? svc.providers.map((p) => p.name).join(", ") : t("admin.regions.compliance.none")}</td>
            <td data-label={t("admin.regions.compliance.region")}>{svc.providers.length ? [...new Set(svc.providers.map((p) => p.region ?? t("admin.regions.compliance.undeclared")))].join(", ") : "—"}</td>
            <td className="ad-record-status"><span className={`ad-status ${svc.status === "compliant" ? "rg-ok" : svc.status === "non_compliant" ? "rg-failed" : "rg-warning"}`}>
              {t(`admin.regions.compliance.serviceStatus.${svc.status}`)}
            </span></td>
          </tr>
        ))}</tbody>
      </table></div>
    </section>}

    {compliance && <section className="ad-section" aria-labelledby="rg-departments">
      <h2 id="rg-departments">{t("admin.regions.departments.title")}</h2>
      <p className="ad-lead">{t("admin.regions.departments.lead")}</p>
      {compliance.departments.length === 0
        ? <p className="ad-message">{t("admin.regions.departments.empty")}</p>
        : <>
          <div className="ad-scroll"><table className="ad-table ad-records" aria-labelledby="rg-departments">
            <thead><tr>
              <th>{t("admin.regions.departments.department")}</th>
              <th>{t("admin.regions.departments.effective")}</th>
              <th>{t("admin.regions.departments.source")}</th>
              <th><span className="ad-hidden">{t("admin.tasks.actions")}</span></th>
            </tr></thead>
            <tbody>{compliance.departments.map((dept) => (
              <tr key={dept.departmentId}>
                <td className="ad-record-title"><strong>{dept.displayPath}</strong>{dept.note && <div className="ad-hint">{dept.note}</div>}</td>
                <td data-label={t("admin.regions.departments.effective")}><code className="ad-code">{dept.effectiveRegionId}</code></td>
                <td className="ad-record-status"><span className={`ad-status ${dept.inherited ? "rg-cancelled" : "rg-ok"}`}>
                  {dept.inherited ? t("admin.regions.departments.inherited") : t("admin.regions.departments.override")}
                </span></td>
                <td className="ad-row-actions">
                  {!dept.inherited && <button type="button" className="ad-button" disabled={busy}
                    onClick={() => void act(() => capability("region.department.clear", { departmentId: dept.departmentId }))}>
                    {t("admin.regions.departments.clear")}
                  </button>}
                </td>
              </tr>
            ))}</tbody>
          </table></div>
          <form className="rg-form" aria-label={t("admin.regions.departments.assign")} onSubmit={assignDepartment}>
            <h3>{t("admin.regions.departments.assign")}</h3>
            <div className="rg-fields">
              <label>{t("admin.regions.departments.department")}
                <SelectControl className="ad-input" required value={deptId} onChange={(event) => setDeptId(event.target.value)}>
                  <option value="">{t("admin.regions.departments.chooseDept")}</option>
                  {compliance.departments.map((dept) => <option key={dept.departmentId} value={dept.departmentId}>{dept.displayPath}</option>)}
                </SelectControl></label>
              <label>{t("admin.regions.region")}
                <SelectControl className="ad-input" required value={deptRegion} onChange={(event) => setDeptRegion(event.target.value)}>
                  <option value="">{t("admin.regions.choose")}</option>
                  {(regions ?? []).map((region) => <option key={region.id} value={region.id}>{region.name} ({region.id})</option>)}
                </SelectControl></label>
              <label>{t("admin.regions.note")}
                <input className="ad-input" maxLength={500} value={deptNote} onChange={(event) => setDeptNote(event.target.value)}/></label>
            </div>
            <div className="ad-actions">
              <button type="submit" className="ad-button primary" disabled={busy || !deptId || !deptRegion}>{t("admin.regions.departments.save")}</button>
            </div>
          </form>
        </>}
    </section>}

    {assignment && <section className="ad-section" aria-labelledby="rg-tester">
      <h2 id="rg-tester">{t("admin.regions.tester.title")}</h2>
      <form className="rg-form" aria-labelledby="rg-tester" onSubmit={testResidency}>
        <div className="rg-fields">
          <label>{t("admin.regions.tester.action")}
            <SelectControl className="ad-input" value={checkAction} onChange={(event) => setCheckAction(event.target.value as "store" | "process" | "send")}>
              <option value="store">{t("admin.regions.tester.action.store")}</option>
              <option value="process">{t("admin.regions.tester.action.process")}</option>
              <option value="send">{t("admin.regions.tester.action.send")}</option>
            </SelectControl></label>
          <label>{t("admin.regions.tester.region")}
            <input className="ad-input" value={checkRegion} placeholder={assignment.region.id} onChange={(event) => setCheckRegion(event.target.value)}/></label>
          {checkAction === "send" && <label>{t("admin.regions.tester.destination")}
            <input className="ad-input" value={checkDestination} placeholder={t("admin.regions.tester.destinationHint")} onChange={(event) => setCheckDestination(event.target.value)}/></label>}
          {compliance && compliance.departments.length > 0 && <label>{t("admin.regions.departments.department")}
            <SelectControl className="ad-input" value={checkDept} onChange={(event) => setCheckDept(event.target.value)}>
              <option value="">{t("admin.regions.tester.orgWide")}</option>
              {compliance.departments.map((dept) => <option key={dept.departmentId} value={dept.departmentId}>{dept.displayPath}</option>)}
            </SelectControl></label>}
        </div>
        <div className="ad-actions">
          <button type="submit" className="ad-button" disabled={busy}>{t("admin.regions.tester.run")}</button>
        </div>
        {checkResult && <p className={checkResult.allowed ? "rg-relay-summary" : "ad-error"} role="status">
          <span className={`ad-status ${checkResult.allowed ? "rg-ok" : "rg-failed"}`}>
            {checkResult.allowed ? t("admin.regions.tester.allowed") : t("admin.regions.tester.refused")}
          </span>
          <span>{checkResult.reason ?? t("admin.regions.tester.allowedDetail", { region: checkResult.region ?? checkResult.organizationRegion })}</span>
        </p>}
      </form>
    </section>}

    {regions && <section className="ad-section" aria-labelledby="rg-regions">
      <h2 id="rg-regions">{t("admin.regions.all")}</h2>
      <div className="ad-scroll"><table className="ad-table ad-records" aria-labelledby="rg-regions">
        <thead><tr><th>{t("admin.regions.region")}</th><th>{t("admin.regions.where")}</th><th>{t("admin.regions.keeps")}</th><th>{t("admin.regions.computes")}</th>
          <th>{t("admin.regions.organizations")}</th><th><span className="ad-hidden">{t("admin.tasks.actions")}</span></th></tr></thead>
        <tbody>{regions.map((region) => <tr key={region.id}>
          <td>{region.name} <code className="ad-code">{region.id}</code>{region.home && <span className="ad-status">{t("admin.regions.thisDeployment")}</span>}</td>
          <td data-label={t("admin.regions.where")}>{region.place ?? ""}</td>
          <td data-label={t("admin.regions.keeps")}>{region.storage.join(", ")}</td>
          <td data-label={t("admin.regions.computes")}>{region.processing.join(", ")}</td>
          <td data-label={t("admin.regions.organizations")}>{region.organizations}</td>
          <td className="ad-row-actions">{deployment && region.registered && !region.home && region.organizations === 0
            && <button type="button" className="ad-button" disabled={busy} aria-label={t("admin.regions.removeNamed", { region: region.name })}
              onClick={() => void act(() => capability("region.region.remove", { id: region.id, expectedVersion: region.version }))}>{t("admin.regions.remove")}</button>}</td>
        </tr>)}</tbody>
      </table></div>
      {deployment ? <form className="rg-form" aria-label={t("admin.regions.register")} onSubmit={register}>
        <h3>{t("admin.regions.register")}</h3>
        <p className="ad-hint">{t("admin.regions.registerHint")}</p>
        <div className="rg-fields">
          <label>{t("admin.regions.id")}<input className="ad-input" required pattern="[A-Za-z0-9][A-Za-z0-9-]*" maxLength={63} value={draft.id} onChange={(event) => setDraft({ ...draft, id: event.target.value })}/></label>
          <label>{t("admin.regions.name")}<input className="ad-input" required maxLength={120} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })}/></label>
          <label>{t("admin.regions.where")}<input className="ad-input" maxLength={200} value={draft.place} onChange={(event) => setDraft({ ...draft, place: event.target.value })}/></label>
          <label>{t("admin.regions.keeps")}<input className="ad-input" value={draft.storage} onChange={(event) => setDraft({ ...draft, storage: event.target.value })}/></label>
          <label>{t("admin.regions.computes")}<input className="ad-input" value={draft.processing} onChange={(event) => setDraft({ ...draft, processing: event.target.value })}/></label>
        </div>
        <div className="ad-actions"><button type="submit" className="ad-button primary" disabled={busy}>{t("admin.regions.registerAction")}</button></div>
      </form> : <p className="ad-hint rg-note">{t("admin.regions.registerOperators")}</p>}
    </section>}

    {assignment && moves && <section className="ad-section" aria-labelledby="rg-move">
      <h2 id="rg-move">{t("admin.regions.move")}</h2>
      <p className="ad-lead">{t("admin.regions.moveLead")}</p>
      {!moving && (others.length === 0 ? <p className="ad-message">{t("admin.regions.noOther")}</p> : <form className="rg-form" aria-label={t("admin.regions.plan")} onSubmit={plan}>
        <div className="rg-fields">
          <label>{t("admin.regions.target")}<SelectControl className="ad-input" required value={target} onChange={(event) => setTarget(event.target.value)}>
            <option value="">{t("admin.regions.choose")}</option>
            {others.map((region) => <option key={region.id} value={region.id}>{region.name} ({region.id})</option>)}
          </SelectControl></label>
          <label>{t("admin.regions.note")}<input className="ad-input" maxLength={500} value={note} onChange={(event) => setNote(event.target.value)}/></label>
        </div>
        <div className="ad-actions"><button type="submit" className="ad-button primary" disabled={busy || !target}>{t("admin.regions.plan")}</button></div>
      </form>)}
      {move && <div className="rg-move" role="group" aria-label={t("admin.regions.moveTo", { region: move.target })}>
        <h3>{t("admin.regions.moveTo", { region: move.target })} <span className={`ad-status rg-${move.state}`}>{t(`admin.regions.state.${move.state}`)}</span></h3>
        <p className="ad-hint">{t("admin.regions.asked", { person: move.requestedBy.name, when: when(move.requestedAt) })}
          {move.authorizedBy && <> · {t("admin.regions.authorized", { person: move.authorizedBy.name })}</>}{move.note && <> · {move.note}</>}</p>
        {move.error && <p className="ad-error" role="status">{move.error.message}</p>}
        {move.oldCopies && <p className="ad-hint">{move.oldCopies.state === "kept"
          ? t("admin.regions.oldKept", { region: move.source, when: when(move.oldCopies.until) }) : t("admin.regions.oldRemoved", { region: move.source })}</p>}
        <div className="ad-scroll"><table className="ad-table ad-records" aria-label={t("admin.regions.checks")}>
          <thead><tr><th>{t("admin.regions.check")}</th><th>{t("admin.regions.result")}</th><th>{t("admin.regions.found")}</th></tr></thead>
          <tbody>{move.findings.map((finding, index) => <tr key={`${finding.check}:${index}`}>
            <td className="ad-record-title">{translateText(`admin.regions.check.${finding.check}`, finding.check)}</td>
            <td className="ad-record-status"><span className={`ad-status rg-${finding.state}`}>{t(`admin.regions.finding.${finding.state}`)}</span></td>
            <td>{finding.message}</td>
          </tr>)}</tbody>
        </table></div>
        {move.inventory.length > 0 && <p className="ad-hint">{t("admin.regions.inventory", {
          items: move.inventory.map((entry) => `${move.copied?.[entry.kind] ?? 0}/${entry.items} ${entry.kind}`).join(", "),
        })}</p>}
        <ol className="rg-trail" aria-label={t("admin.regions.trail")}>{move.history.map((entry, index) => <li key={index}>
          <span>{when(entry.at)}</span> {t(`admin.regions.state.${entry.state}`)}{entry.by && <> · <PersonChip name={entry.by.name} size={22}/></>}{entry.note && <> · {entry.note}</>}
        </li>)}</ol>
        <div className="ad-actions">
          {move.state === "planned" && (deployment
            ? <button type="button" className="ad-button primary" disabled={busy || !move.ready} title={move.ready ? undefined : t("admin.regions.blocked")}
              onClick={() => void act(() => capability("region.migration.execute", { id: move.id, expectedVersion: move.version }))}>{t("admin.regions.start")}</button>
            : <span className="ad-hint">{t("admin.regions.startOperators")}</span>)}
          {stoppable(move.state) && <button type="button" className="ad-button" disabled={busy}
            onClick={() => void act(() => capability("region.migration.cancel", { id: move.id }))}>{t("admin.regions.cancelMove")}</button>}
        </div>
        {move.state === "planned" && !move.ready && <p className="rg-caution">{t("admin.regions.blocked")}</p>}
      </div>}
    </section>}

    <h2 className="rg-policy">{t("admin.regions.policy")}</h2>
    <p className="ad-lead">{t("admin.regions.policyLead")}</p>
    <p className="ad-hint rg-note">{t("admin.regions.refusals")} <a href="#/admin/p/console.audit">{t("admin.audit.title")}</a></p>
  </>;
}
