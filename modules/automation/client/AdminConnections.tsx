import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { ApprovalView, ConnectionOperation, ConnectionView, ConnectionWithSecret } from "@open-workspace/automation-contracts/connections";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { formatWhen } from "@open-workspace/client-core/model";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Check, KeyRound, Pencil, Plus, RotateCw, Trash2, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { api, useLoaded } from "./api";
import { ConnectionHealthPanel } from "./ConnectionHealthPanel";
import "./flows.css";

/*
 * Admin › Connections › Connections for flows (X6; AGF-013, AGF-015): the outside services the organization's flows may
 * call, and the approvals flows wait for. An administrator adds a service with its address, its proof, the operations
 * allowed, who may use it, the kinds of data it may receive and whether a flow's first use waits for approval; tests
 * it; turns it off; rotates its signing secret. A secret is typed once and only ever said to be set; the signing
 * secret is shown once, when it is made. Every action is a capability of the automation module, which decides what
 * the reader may do whatever the page shows.
 *
 * Google has no page to follow here: Workspace Studio's connectors are fixed ones an administrator allows, and their
 * settings could not be read (docs/ui/flows.md, "Connections"). The page is laid out as the console's own tables and
 * dialogs are, like Admin › Apps › AI models.
 */

type Proof = ConnectionView["proof"]["kind"];
interface Member { userId: string; name: string; email?: string }
interface Group { id: string; name: string }

const words = (text: string) => [...new Set(text.split(/[\s,]+/).map((word) => word.trim()).filter(Boolean))];
const operationLines = (operations: ConnectionOperation[]) => operations.map((operation) => `${operation.name} ${operation.method} ${operation.path}`).join("\n");
/** One operation per line: its name, its method and its path. A line that is not that is left to the server to refuse. */
const readOperations = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => {
  const [name = "", method = "", path = ""] = line.split(/\s+/);
  return { name, method: method.toUpperCase(), path };
});

/** A dialog with a form: a title, the fields, and Cancel beside the button that does it. It stays open with the reason when refused. */
function FormDialog({ title, action, onClose, onSubmit, disabled, children }: { title: string; action: string; onClose: () => void; onSubmit: () => Promise<unknown>; disabled?: boolean; children: ReactNode }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try { await onSubmit(); onClose(); } catch (error) { setFailure(errorText(error)); setBusy(false); }
  };
  return <Modal className="file-dialog fl-conn-dialog" labelledBy="fl-conn-dialog-title" onClose={onClose}>
    <form onSubmit={(event) => void submit(event)}>
      <h2 id="fl-conn-dialog-title">{title}</h2>
      {children}
      {failure && <p className="error" role="alert">{failure}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("flows.cancel")}</button>
        <button className="text-button" disabled={busy || disabled}>{action}</button>
      </div>
    </form>
  </Modal>;
}

export default function AdminConnections() {
  const t = useT();
  const locale = useLocale();
  const connections = useLoaded(() => api.connections(), []);
  const approvals = useLoaded(() => api.approvals("pending"), []);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<ConnectionView>();
  const [removing, setRemoving] = useState<ConnectionView>();
  const [rotating, setRotating] = useState<ConnectionView>();
  const [declining, setDeclining] = useState<ApprovalView>();
  const [secret, setSecret] = useState<ConnectionWithSecret>();
  const [testing, setTesting] = useState<string>();
  const [problem, setProblem] = useState("");
  const reload = () => { void connections.reload(); void approvals.reload(); };
  const act = async (work: () => Promise<unknown>) => {
    setProblem("");
    try { await work(); } catch (error) { setProblem(errorText(error)); }
    reload();
  };
  const test = async (connection: ConnectionView) => {
    setTesting(connection.id);
    await act(() => api.testConnection(connection.id));
    setTesting(undefined);
  };
  const who = (connection: ConnectionView) => connection.users.everyone ? t("flows.connections.everyone")
    : connection.users.people.length + connection.users.groups.length === 0 ? t("flows.connections.nobody")
    : t("flows.connections.some", { people: String(connection.users.people.length), groups: String(connection.users.groups.length) });
  const failure = connections.error ?? approvals.error;

  return <section className="fl-admin">
    <h1>{t("flows.connections.title")}</h1>
    <p className="ad-lead">{t("flows.connections.lead")} <a href="#/admin/automation">{t("flows.admin.settings")}</a></p>
    {problem && <p className="ad-error" role="alert">{problem}</p>}
    {failure ? <p className="ad-error" role="alert">{failure instanceof CapabilityRefusal ? failure.message : errorText(failure)}</p> : null}

    <div className="fl-admin-section">
    <h2 id="fl-conn-approvals">{t("flows.connections.approvals")}</h2>
    {!approvals.value ? !approvals.error && <LoadingBar label={t("flows.loading")}/>
      : !approvals.value.length ? <p className="ad-message">{t("flows.connections.noApprovals")}</p>
      : <div className="ad-scroll"><table className="ad-table fl-conn-table ad-records" aria-labelledby="fl-conn-approvals">
        <thead><tr><th>{t("flows.connections.flow")}</th><th>{t("flows.admin.owner")}</th><th>{t("flows.connections.connection")}</th><th>{t("flows.connections.asksFor")}</th><th>{t("flows.connections.asked")}</th><th><span className="ad-hidden">{t("flows.admin.actions")}</span></th></tr></thead>
        <tbody>{approvals.value.map((approval) => <tr key={approval.id}>
          <td className="ad-record-title"><strong>{approval.flow.name}</strong></td>
          <td data-label={t("flows.admin.owner")}><PersonChip id={approval.owner.id} name={approval.owner.name} size={22}/></td>
          <td data-label={t("flows.connections.connection")}>{approval.connection.name}</td>
          <td data-label={t("flows.connections.asksFor")}>{approval.scope === "flow" ? t("flows.connections.forFlow") : t("flows.connections.forRun", { kinds: (approval.kinds ?? []).join(", ") })}</td>
          <td data-label={t("flows.connections.asked")}>{formatWhen(approval.requestedAt, locale)}</td>
          <td className="fl-conn-actions">
            <button type="button" className="ad-button primary fl-conn-icon-button" aria-label={t("flows.connections.approveName", { flow: approval.flow.name, connection: approval.connection.name })}
              onClick={() => void act(() => api.decide(approval.id, "approve"))}><Check size={16}/>{t("flows.connections.approve")}</button>
            <button type="button" className="ad-button fl-conn-icon-button" aria-label={t("flows.connections.declineName", { flow: approval.flow.name, connection: approval.connection.name })}
              onClick={() => setDeclining(approval)}><X size={16}/>{t("flows.connections.decline")}</button>
          </td>
        </tr>)}</tbody>
      </table></div>}
    </div>

    <div className="fl-admin-section">
    <div className="fl-conn-heading">
      <h2 id="fl-conn-list">{t("flows.connections.services")}</h2>
      <button type="button" className="ad-button primary fl-conn-icon-button" onClick={() => setAdding(true)}><Plus size={16}/>{t("flows.connections.add")}</button>
    </div>
    {!connections.value ? !connections.error && <LoadingBar label={t("flows.loading")}/>
      : !connections.value.length ? <p className="ad-message">{t("flows.connections.none")}</p>
      : <div className="ad-scroll"><table className="ad-table fl-conn-table ad-records" aria-labelledby="fl-conn-list">
        <thead><tr>
          <th>{t("flows.mine.name")}</th><th>{t("flows.connections.proof")}</th><th>{t("flows.connections.operations")}</th><th>{t("flows.connections.who")}</th>
          <th>{t("flows.connections.data")}</th><th>{t("flows.connections.approval")}</th><th>{t("flows.admin.status")}</th><th><span className="ad-hidden">{t("flows.admin.actions")}</span></th>
        </tr></thead>
        <tbody>{connections.value.map((connection) => <tr key={connection.id} className={connection.enabled ? undefined : "fl-conn-off"}>
          <td className="ad-record-title"><strong>{connection.name}</strong><span className="fl-conn-sub">{connection.address}</span>{connection.description && <span className="fl-conn-sub">{connection.description}</span>}</td>
          <td data-label={t("flows.connections.proof")}>{t(`flows.connections.proofKind.${connection.proof.kind}`)}
            {connection.proof.kind !== "signed" && <span className="fl-conn-sub">{connection.secretSet ? t("flows.connections.secretSet") : t("flows.connections.secretNotSet")}</span>}</td>
          <td data-label={t("flows.connections.operations")}>{connection.operations.length ? connection.operations.map((operation) => <code key={operation.name} className="ad-code fl-conn-operation" title={`${operation.method} ${operation.path}`}>{operation.name}</code>) : t("flows.connections.noOperations")}</td>
          <td data-label={t("flows.connections.who")}>{who(connection)}</td>
          <td data-label={t("flows.connections.data")}>{connection.data.kinds.includes("*") ? t("flows.connections.anyData") : connection.data.kinds.length ? connection.data.kinds.join(", ") : t("flows.connections.noData")}
            <span className="fl-conn-sub">{connection.data.private ? t("flows.connections.stays") : t("flows.connections.leaves")}{connection.data.region ? ` · ${connection.data.region}` : ""}</span></td>
          <td data-label={t("flows.connections.approval")}>{connection.approval.firstUse ? t("flows.connections.firstUse") : t("flows.connections.noApproval")}
            {connection.approval.kinds.length > 0 && <span className="fl-conn-sub">{t("flows.connections.eachRun", { kinds: connection.approval.kinds.join(", ") })}</span>}</td>
          <td data-label={t("flows.admin.status")}>{!connection.enabled ? <span className="ad-status not_loaded">{t("flows.editor.off")}</span>
            : !connection.health ? <span className="ad-status not_loaded">{t("flows.connections.untested")}</span>
            : connection.health.ok ? <span className="ad-status" title={formatWhen(connection.health.at, locale)}>{t("flows.connections.working")}</span>
            : <span className="fl-conn-problem"><span className="ad-status refused">{t("flows.connections.failing")}</span>{connection.health.message}</span>}</td>
          <td className="fl-conn-actions">
            <button type="button" className="ad-button fl-conn-icon-button" disabled={testing !== undefined} aria-label={t("flows.connections.testName", { name: connection.name })}
              onClick={() => void test(connection)}><RotateCw size={16}/>{testing === connection.id ? t("flows.connections.testing") : t("flows.connections.test")}</button>
            <button type="button" className="ad-button fl-conn-icon" aria-label={t("flows.connections.editName", { name: connection.name })} title={t("flows.connections.edit")} onClick={() => setEditing(connection)}><Pencil size={16}/></button>
            <button type="button" className="ad-button fl-conn-icon" aria-label={t("flows.connections.rotateName", { name: connection.name })} title={t("flows.connections.rotate")} onClick={() => setRotating(connection)}><KeyRound size={16}/></button>
            <button type="button" className="ad-button fl-conn-icon" aria-label={t("flows.connections.removeName", { name: connection.name })} title={t("flows.connections.remove")} onClick={() => setRemoving(connection)}><Trash2 size={16}/></button>
          </td>
        </tr>)}</tbody>
      </table></div>}
    </div>

    <ConnectionHealthPanel onMutated={reload} />

    {adding && <ConnectionForm onClose={() => setAdding(false)} onDone={(made) => { if (made && "signingSecret" in made) setSecret(made as ConnectionWithSecret); reload(); }}/>}
    {editing && <ConnectionForm key={`${editing.id}:${editing.version}`} connection={editing} onClose={() => setEditing(undefined)} onDone={reload}/>}
    {removing && <FormDialog title={t("flows.connections.removeTitle", { name: removing.name })} action={t("flows.connections.remove")} onClose={() => setRemoving(undefined)}
      onSubmit={() => api.removeConnection(removing.id).then(reload)}>
      <p>{t("flows.connections.removeLead")}</p>
    </FormDialog>}
    {rotating && <FormDialog title={t("flows.connections.rotateTitle", { name: rotating.name })} action={t("flows.connections.rotate")} onClose={() => setRotating(undefined)}
      onSubmit={() => api.rotateConnection(rotating.id).then((made) => { setSecret(made); reload(); })}>
      <p>{t("flows.connections.rotateLead")}</p>
    </FormDialog>}
    {declining && <Decline approval={declining} onClose={() => setDeclining(undefined)} onDone={reload}/>}
    {secret && <SigningSecret secret={secret} onClose={() => setSecret(undefined)}/>}
  </section>;
}

function Decline({ approval, onClose, onDone }: { approval: ApprovalView; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [note, setNote] = useState("");
  return <FormDialog title={t("flows.connections.declineTitle", { flow: approval.flow.name, connection: approval.connection.name })} action={t("flows.connections.decline")} onClose={onClose}
    onSubmit={() => api.decide(approval.id, "decline", note.trim() || undefined).then(onDone)}>
    <p>{t("flows.connections.declineLead", { owner: approval.owner.name })}</p>
    <label className="fl-conn-field">{t("flows.admin.reason")}<input value={note} maxLength={500} onChange={(event) => setNote(event.target.value)}/></label>
  </FormDialog>;
}

function SigningSecret({ secret, onClose }: { secret: ConnectionWithSecret; onClose(): void }) {
  const t = useT();
  return <Modal className="file-dialog fl-conn-dialog" labelledBy="fl-new-secret-title" onClose={onClose}>
    <div>
      <h2 id="fl-new-secret-title">{t("flows.connections.secretTitle", { name: secret.name })}</h2>
      <p>{t("flows.connections.secretLead")}</p>
      <label className="fl-conn-field">{t("flows.connections.signingSecret")}<input readOnly value={secret.signingSecret} onFocus={event => event.target.select()}/></label>
      <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("flows.connections.secretDone")}</button></div>
    </div>
  </Modal>;
}

/** The editor opens the same privileged form and retains the one-time signing key display. */
export function NewFlowConnection({ onClose, onCreated }: { onClose(): void; onCreated(id: string): void }) {
  const [secret, setSecret] = useState<ConnectionWithSecret>();
  const hasSecret = useRef(false);
  if (secret) return <SigningSecret secret={secret} onClose={onClose}/>;
  return <ConnectionForm onClose={() => { if (!hasSecret.current) onClose(); }} onDone={made => {
    if (!made) return;
    if ("signingSecret" in made && made.signingSecret) {
      hasSecret.current = true;
      setSecret(made as ConnectionWithSecret);
    }
    onCreated(made.id);
  }}/>;
}

/** Adding a connection, or changing one: the same fields, a secret typed only to set or replace it. */
function ConnectionForm({ connection, onClose, onDone }: { connection?: ConnectionView; onClose: () => void; onDone: (made?: ConnectionView) => void }) {
  const t = useT();
  const [name, setName] = useState(connection?.name ?? "");
  const [description, setDescription] = useState(connection?.description ?? "");
  const [address, setAddress] = useState(connection?.address ?? "");
  const [proof, setProof] = useState<Proof>(connection?.proof.kind ?? "key");
  const [header, setHeader] = useState(connection?.proof.kind === "key" ? connection.proof.header ?? "" : "");
  const [tokenUrl, setTokenUrl] = useState(connection?.proof.kind === "oauth" ? connection.proof.tokenUrl : "");
  const [clientId, setClientId] = useState(connection?.proof.kind === "oauth" ? connection.proof.clientId : "");
  const [scope, setScope] = useState(connection?.proof.kind === "oauth" ? connection.proof.scope ?? "" : "");
  const [secret, setSecret] = useState("");
  const [operations, setOperations] = useState(operationLines(connection?.operations ?? []));
  const [questionReads, setQuestionReads] = useState((connection?.operations ?? []).filter(op => op.secretaryRead).map(op => op.name));
  const [queryFields, setQueryFields] = useState<Record<string, string>>(() => Object.fromEntries((connection?.operations ?? []).map(op => [op.name, op.queryParameters?.join(", ") ?? ""])));
  const declaredOperations = readOperations(operations).map(op => {
    const previous = connection?.operations.find(saved => saved.name === op.name && saved.method === op.method && saved.path === op.path);
    return { ...(previous && { description: previous.description, writes: previous.writes }), ...op };
  });
  const availableReads = declaredOperations.filter(op => op.name && op.method === "GET" && !op.writes);
  const [everyone, setEveryone] = useState(connection?.users.everyone ?? false);
  const [people, setPeople] = useState<string[]>(connection?.users.people ?? []);
  const [groups, setGroups] = useState<string[]>(connection?.users.groups ?? []);
  const [kinds, setKinds] = useState((connection?.data.kinds ?? []).join(", "));
  const [own, setOwn] = useState(connection?.data.private ?? false);
  const [region, setRegion] = useState(connection?.data.region ?? "");
  const [firstUse, setFirstUse] = useState(connection?.approval.firstUse ?? true);
  const [approvalKinds, setApprovalKinds] = useState((connection?.approval.kinds ?? []).join(", "));
  const [signedCallbacks, setSignedCallbacks] = useState(connection?.signedCallbacks ?? true);
  const [enabled, setEnabled] = useState(connection?.enabled ?? true);
  // The organization's people and groups, to choose from. Where the directory is not there, everyone is the choice.
  const [members, setMembers] = useState<Member[]>([]);
  const [allGroups, setAllGroups] = useState<Group[]>([]);
  useEffect(() => {
    callCapability<Member[]>("organization.member.list", {}).then(setMembers, () => setMembers([]));
    callCapability<Group[]>("organization.group.list", {}).then(setAllGroups, () => setAllGroups([]));
  }, []);
  const toggle = (list: string[], id: string) => list.includes(id) ? list.filter((each) => each !== id) : [...list, id];

  const submit = async () => {
    const fields = {
      name: name.trim(), address: address.trim(),
      proof: proof === "key" ? { kind: proof, ...(header.trim() ? { header: header.trim() } : {}) }
        : proof === "oauth" ? { kind: proof, tokenUrl: tokenUrl.trim(), clientId: clientId.trim(), ...(scope.trim() ? { scope: scope.trim() } : {}) } : { kind: proof },
      ...(secret.trim() && proof !== "signed" ? { secret: secret.trim() } : {}),
      operations: declaredOperations.map(op => ({ ...op, ...(op.method === "GET" && !op.writes && questionReads.includes(op.name) ? { secretaryRead: true, queryParameters: words(queryFields[op.name] ?? "") } : {}) })),
      users: { everyone, people, groups },
      data: { kinds: words(kinds), private: own, region: region.trim() },
      approval: { firstUse, kinds: words(approvalKinds) },
      signedCallbacks, enabled,
    };
    if (!connection) return onDone(await api.createConnection({ ...fields, ...(description.trim() ? { description: description.trim() } : {}) }));
    onDone(await api.updateConnection({ id: connection.id, expectedVersion: connection.version, ...fields, description: description.trim() || null }));
  };
  const missing = !name.trim() || !address.trim() || (!connection && proof !== "signed" && !secret.trim()) || (proof === "oauth" && (!tokenUrl.trim() || !clientId.trim()));

  return <FormDialog title={connection ? t("flows.connections.editTitle", { name: connection.name }) : t("flows.connections.add")} action={connection ? t("flows.connections.save") : t("flows.connections.addAction")}
    disabled={missing} onClose={onClose} onSubmit={submit}>
    {!connection && <p>{t("flows.connections.addLead")}</p>}
    <label className="fl-conn-field">{t("flows.mine.name")}<input value={name} maxLength={80} required onChange={(event) => setName(event.target.value)}/></label>
    <label className="fl-conn-field">{t("flows.connections.address")}<input type="url" value={address} required onChange={(event) => setAddress(event.target.value)}/></label>
    <label className="fl-conn-field">{t("flows.connections.description")}<input value={description} maxLength={500} onChange={(event) => setDescription(event.target.value)}/></label>

    <label className="fl-conn-field">{t("flows.connections.proof")}
      <SelectControl value={proof} onChange={(event) => setProof(event.target.value as Proof)}>
        {(["key", "signed", "oauth"] as const).map((kind) => <option key={kind} value={kind}>{t(`flows.connections.proofKind.${kind}`)}</option>)}
      </SelectControl></label>
    <p className="fl-conn-hint">{t(`flows.connections.proofHint.${proof}`)}</p>
    {proof === "key" && <label className="fl-conn-field">{t("flows.connections.header")}<input value={header} placeholder={t("flows.connections.headerDefault")} onChange={(event) => setHeader(event.target.value)}/></label>}
    {proof === "oauth" && <>
      <label className="fl-conn-field">{t("flows.connections.tokenUrl")}<input type="url" value={tokenUrl} required onChange={(event) => setTokenUrl(event.target.value)}/></label>
      <div className="fl-conn-fields">
        <label className="fl-conn-field">{t("flows.connections.clientId")}<input value={clientId} required onChange={(event) => setClientId(event.target.value)}/></label>
        <label className="fl-conn-field">{t("flows.connections.scope")}<input value={scope} onChange={(event) => setScope(event.target.value)}/></label>
      </div>
    </>}
    {proof !== "signed" && <>
      <label className="fl-conn-field">{t(proof === "key" ? (connection ? "flows.connections.newKey" : "flows.connections.key") : (connection ? "flows.connections.newClientSecret" : "flows.connections.clientSecret"))}
        <input type="password" value={secret} autoComplete="off" required={!connection} onChange={(event) => setSecret(event.target.value)}/></label>
      <p className="fl-conn-hint">{connection ? (connection.secretSet ? t("flows.connections.secretKept") : t("flows.connections.secretNotSet")) : t("flows.connections.secretHint")}</p>
    </>}

    <label className="fl-conn-field">{t("flows.connections.operations")}
      <textarea rows={3} value={operations} placeholder={t("flows.connections.operationsExample")} onChange={(event) => setOperations(event.target.value)}/></label>
    <p className="fl-conn-hint">{t("flows.connections.operationsHint")}</p>
    {availableReads.length > 0 && <fieldset className="fl-conn-group">
      <legend>{t("flows.connections.questionReads")}</legend>
      <p className="fl-conn-hint">{t("flows.connections.questionReadsHint")}</p>
      {availableReads.map(op => <div key={op.name}>
        <label className="fl-conn-check"><input type="checkbox" checked={questionReads.includes(op.name)} onChange={() => setQuestionReads(toggle(questionReads, op.name))}/>{op.name}</label>
        {questionReads.includes(op.name) && <label className="fl-conn-field">{t("flows.connections.queryFields", { name: op.name })}
          <input value={queryFields[op.name] ?? ""} onChange={event => setQueryFields({ ...queryFields, [op.name]: event.target.value })}/></label>}
      </div>)}
    </fieldset>}

    <fieldset className="fl-conn-group">
      <legend>{t("flows.connections.who")}</legend>
      <label className="fl-conn-check"><input type="checkbox" checked={everyone} onChange={(event) => setEveryone(event.target.checked)}/>{t("flows.connections.everyoneChoice")}</label>
      {!everyone && (members.length + allGroups.length === 0 ? <p className="fl-conn-hint">{t("flows.connections.noDirectory")}</p> : <div className="fl-conn-choices">
        {allGroups.map((group) => <label key={`g:${group.id}`} className="fl-conn-check"><input type="checkbox" checked={groups.includes(group.id)} onChange={() => setGroups(toggle(groups, group.id))}/>{t("flows.connections.groupNamed", { name: group.name })}</label>)}
        {members.map((member) => <div key={`u:${member.userId}`} className="fl-conn-check"><input aria-label={member.name} type="checkbox" checked={people.includes(member.userId)} onChange={() => setPeople(toggle(people, member.userId))}/><PersonChip id={member.userId} name={member.name} size={22}/></div>)}
      </div>)}
    </fieldset>

    <fieldset className="fl-conn-group">
      <legend>{t("flows.connections.data")}</legend>
      <label className="fl-conn-field">{t("flows.connections.kinds")}<input value={kinds} onChange={(event) => setKinds(event.target.value)}/></label>
      <p className="fl-conn-hint">{t("flows.connections.kindsHint")}</p>
      <label className="fl-conn-check"><input type="checkbox" checked={own} onChange={(event) => setOwn(event.target.checked)}/>{t("flows.connections.private")}</label>
      <label className="fl-conn-field">{t("flows.connections.region")}<input value={region} maxLength={80} onChange={(event) => setRegion(event.target.value)}/></label>
    </fieldset>

    <fieldset className="fl-conn-group">
      <legend>{t("flows.connections.approval")}</legend>
      <label className="fl-conn-check"><input type="checkbox" checked={firstUse} onChange={(event) => setFirstUse(event.target.checked)}/>{t("flows.connections.firstUseChoice")}</label>
      <label className="fl-conn-field">{t("flows.connections.approvalKinds")}<input value={approvalKinds} onChange={(event) => setApprovalKinds(event.target.value)}/></label>
      <label className="fl-conn-check"><input type="checkbox" checked={signedCallbacks} onChange={(event) => setSignedCallbacks(event.target.checked)}/>{t("flows.connections.signedCallbacks")}</label>
    </fieldset>
    <label className="fl-conn-check"><input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)}/>{t("flows.connections.enabled")}</label>
  </FormDialog>;
}
