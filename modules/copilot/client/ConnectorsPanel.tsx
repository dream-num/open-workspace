import { useCallback, useEffect, useState, type ChangeEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import type {
  CodeConnectorSource,
  CrmConnectorProtocol,
  WorkspaceConnectorKind,
  WorkspaceConnectorQueryResult,
  WorkspaceConnectorTestResult,
  WorkspaceConnectorView,
} from "@open-workspace/core/workspace-connectors";
import { capability } from "./availability";

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function ConnectorsPanel() {
  const t = useT();
  const [connectors, setConnectors] = useState<WorkspaceConnectorView[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [creating, setCreating] = useState(false);

  const [kind, setKind] = useState<WorkspaceConnectorKind>("crm");
  const [scope, setScope] = useState<"personal" | "organization">("personal");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [protocol, setProtocol] = useState<CrmConnectorProtocol>("rest");
  const [baseUrl, setBaseUrl] = useState("");
  const [vendorLabel, setVendorLabel] = useState("");
  const [lookupPath, setLookupPath] = useState("/context/lookup");
  const [secret, setSecret] = useState("");
  const [sourceType, setSourceType] = useState<CodeConnectorSource>("upload");
  const [repository, setRepository] = useState("");
  const [branch, setBranch] = useState("main");

  const [filePath, setFilePath] = useState("src/index.ts");
  const [fileContent, setFileContent] = useState("");
  const [queryText, setQueryText] = useState("");
  const [emailQuery, setEmailQuery] = useState("");
  const [testResult, setTestResult] = useState<WorkspaceConnectorTestResult>();
  const [queryResult, setQueryResult] = useState<WorkspaceConnectorQueryResult>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    try {
      const res = await callCapability<{ connectors: WorkspaceConnectorView[] }>(capability("copilot.connector.list"), {});
      setConnectors(res.connectors);
      setSelectedId((prev) => prev && res.connectors.some((c) => c.id === prev) ? prev : res.connectors[0]?.id);
    } catch (failure) {
      setError(errorText(failure));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const selected = connectors.find((c) => c.id === selectedId);

  async function saveConnector() {
    setBusy("save");
    setError(undefined);
    try {
      const payload: Record<string, unknown> = {
        kind,
        scope,
        name: name.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(secret.trim() ? { secret: secret.trim() } : {}),
      };
      if (kind === "crm") {
        payload.protocol = protocol;
        payload.baseUrl = baseUrl.trim();
        if (vendorLabel.trim()) payload.vendorLabel = vendorLabel.trim();
        if (lookupPath.trim()) payload.lookupPath = lookupPath.trim();
      } else {
        payload.sourceType = sourceType;
        if (sourceType === "github") {
          payload.repository = repository.trim();
          payload.branch = branch.trim() || "main";
          if (baseUrl.trim()) payload.baseUrl = baseUrl.trim();
        }
      }
      const res = await callCapability<{ connector: WorkspaceConnectorView }>(capability("copilot.connector.save"), payload);
      setCreating(false);
      setName("");
      setDescription("");
      setBaseUrl("");
      setVendorLabel("");
      setSecret("");
      setRepository("");
      await load();
      setSelectedId(res.connector.id);
    } catch (failure) {
      setError(errorText(failure));
    }
    setBusy(undefined);
  }

  async function deleteConnector(id: string) {
    setBusy("delete");
    setError(undefined);
    try {
      await callCapability(capability("copilot.connector.delete"), { id });
      setTestResult(undefined);
      setQueryResult(undefined);
      await load();
    } catch (failure) {
      setError(errorText(failure));
    }
    setBusy(undefined);
  }

  async function runTest(id: string) {
    setBusy("test");
    setError(undefined);
    try {
      const res = await callCapability<WorkspaceConnectorTestResult>(capability("copilot.connector.test"), { id });
      setTestResult(res);
    } catch (failure) {
      setError(errorText(failure));
    }
    setBusy(undefined);
  }

  async function runQuery(id: string) {
    setBusy("query");
    setError(undefined);
    try {
      const res = await callCapability<WorkspaceConnectorQueryResult>(capability("copilot.connector.query"), {
        connectorId: id,
        ...(queryText.trim() ? { query: queryText.trim() } : {}),
        ...(emailQuery.trim() ? { email: emailQuery.trim() } : {}),
      });
      setQueryResult(res);
    } catch (failure) {
      setError(errorText(failure));
    }
    setBusy(undefined);
  }

  async function uploadSingleFile() {
    if (!selected || !filePath.trim()) return;
    setBusy("upload");
    setError(undefined);
    try {
      await callCapability(capability("copilot.connector.upload"), {
        connectorId: selected.id,
        files: [{ path: filePath.trim(), content: fileContent }],
      });
      setFileContent("");
      await load();
    } catch (failure) {
      setError(errorText(failure));
    }
    setBusy(undefined);
  }

  async function handleFolderFiles(event: ChangeEvent<HTMLInputElement>) {
    if (!selected || !event.target.files?.length) return;
    setBusy("upload");
    setError(undefined);
    try {
      const files: { path: string; content: string }[] = [];
      for (const file of Array.from(event.target.files).slice(0, 50)) {
        const path = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
        const content = await file.text();
        files.push({ path, content });
      }
      if (files.length) {
        await callCapability(capability("copilot.connector.upload"), {
          connectorId: selected.id,
          files,
        });
        await load();
      }
    } catch (failure) {
      setError(errorText(failure));
    }
    event.target.value = "";
    setBusy(undefined);
  }

  return <section className="cp-bp-panel" aria-label={t("copilot.bp29.connectors.title")}>
    <header className="cp-bp-head">
      <div>
        <h2>{t("copilot.bp29.connectors.title")}</h2>
        <p className="cp-note">{t("copilot.bp29.connectors.subtitle")}</p>
      </div>
      <button type="button" className="cp-chip" onClick={() => { setCreating((v) => !v); setError(undefined); }}>
        {t(creating ? "copilot.bp29.common.cancel" : "copilot.bp29.connectors.new")}
      </button>
    </header>

    {error && <p role="alert" className="cp-plan-error">{error}</p>}

    {creating && <div className="cp-bp-card">
      <div className="cp-bp-row">
        <label className="cp-plan-field">
          <span>{t("copilot.bp29.connectors.kind")}</span>
          <select value={kind} onChange={(e) => setKind(e.target.value as WorkspaceConnectorKind)}>
            <option value="crm">{t("copilot.bp29.connectors.kindCrm")}</option>
            <option value="code">{t("copilot.bp29.connectors.kindCode")}</option>
          </select>
        </label>
        <label className="cp-plan-field">
          <span>{t("copilot.bp29.gems.scope")}</span>
          <select value={scope} onChange={(e) => setScope(e.target.value as "personal" | "organization")}>
            <option value="personal">{t("copilot.bp29.scope.personal")}</option>
            <option value="organization">{t("copilot.bp29.scope.organization")}</option>
          </select>
        </label>
      </div>
      <label className="cp-plan-field">
        <span>{t("copilot.bp29.connectors.name")}</span>
        <input type="text" value={name} placeholder={t("copilot.bp29.connectors.namePlaceholder")} onChange={(e) => setName(e.target.value)}/>
      </label>

      {kind === "crm"
        ? <>
          <div className="cp-bp-row">
            <label className="cp-plan-field">
              <span>{t("copilot.bp29.connectors.protocol")}</span>
              <select value={protocol} onChange={(e) => setProtocol(e.target.value as CrmConnectorProtocol)}>
                <option value="rest">{t("copilot.bp29.connectors.protocolRest")}</option>
                <option value="webhook">{t("copilot.bp29.connectors.protocolWebhook")}</option>
                <option value="mcp">{t("copilot.bp29.connectors.protocolMcp")}</option>
              </select>
            </label>
            <label className="cp-plan-field">
              <span>{t("copilot.bp29.connectors.vendor")}</span>
              <input type="text" value={vendorLabel} placeholder={t("copilot.bp29.connectors.vendorPlaceholder")} onChange={(e) => setVendorLabel(e.target.value)}/>
            </label>
          </div>
          <label className="cp-plan-field">
            <span>{t("copilot.bp29.connectors.baseUrl")}</span>
            <input type="url" value={baseUrl} placeholder={t("copilot.bp29.connectors.baseUrlPlaceholder")} onChange={(e) => setBaseUrl(e.target.value)}/>
          </label>
          <label className="cp-plan-field">
            <span>{t("copilot.bp29.connectors.lookupPath")}</span>
            <input type="text" value={lookupPath} onChange={(e) => setLookupPath(e.target.value)}/>
          </label>
          <label className="cp-plan-field">
            <span>{t("copilot.bp29.connectors.secret")}</span>
            <input type="password" value={secret} placeholder={t("copilot.bp29.connectors.secretPlaceholder")} onChange={(e) => setSecret(e.target.value)}/>
          </label>
        </>
        : <>
          <label className="cp-plan-field">
            <span>{t("copilot.bp29.connectors.codeSource")}</span>
            <select value={sourceType} onChange={(e) => setSourceType(e.target.value as CodeConnectorSource)}>
              <option value="upload">{t("copilot.bp29.connectors.codeUpload")}</option>
              <option value="github">{t("copilot.bp29.connectors.codeGithub")}</option>
            </select>
          </label>
          {sourceType === "github" && <>
            <div className="cp-bp-row">
              <label className="cp-plan-field">
                <span>{t("copilot.bp29.connectors.repository")}</span>
                <input type="text" value={repository} placeholder={t("copilot.bp29.connectors.repositoryPlaceholder")} onChange={(e) => setRepository(e.target.value)}/>
              </label>
              <label className="cp-plan-field">
                <span>{t("copilot.bp29.connectors.branch")}</span>
                <input type="text" value={branch} onChange={(e) => setBranch(e.target.value)}/>
              </label>
            </div>
            <label className="cp-plan-field">
              <span>{t("copilot.bp29.connectors.githubApiUrl")}</span>
              <input type="url" value={baseUrl} placeholder={t("copilot.bp29.connectors.githubApiPlaceholder")} onChange={(e) => setBaseUrl(e.target.value)}/>
            </label>
            <label className="cp-plan-field">
              <span>{t("copilot.bp29.connectors.secret")}</span>
              <input type="password" value={secret} placeholder={t("copilot.bp29.connectors.secretPlaceholder")} onChange={(e) => setSecret(e.target.value)}/>
            </label>
          </>}
        </>}
      <div className="cp-plan-actions">
        <button type="button" className="cp-chip cp-plan-approve" disabled={Boolean(busy) || !name.trim()} onClick={() => void saveConnector()}>
          {t("copilot.bp29.connectors.save")}
        </button>
      </div>
    </div>}

    {connectors.length === 0
      ? <p className="cp-note">{t("copilot.bp29.connectors.empty")}</p>
      : <div className="cp-bp-grid">
        <ul className="cp-bp-list" aria-label={t("copilot.bp29.connectors.list")}>
          {connectors.map((conn) => <li key={conn.id} className={conn.id === selected?.id ? "cp-bp-item active" : "cp-bp-item"}>
            <button type="button" className="cp-bp-select" onClick={() => { setSelectedId(conn.id); setTestResult(undefined); setQueryResult(undefined); }}>
              <strong>{conn.name}</strong>
              <span className="cp-bp-badge">{conn.kind === "crm" ? (conn.crm?.vendorLabel || "CRM") : (conn.code?.sourceType === "github" ? "GitHub" : t("copilot.bp29.connectors.codeUpload"))}</span>
              {conn.code?.sourceType === "upload" && <small>{t("copilot.bp29.connectors.fileCount", { count: conn.code.fileCount ?? 0 })}</small>}
              {conn.code?.repository && <small>{conn.code.repository}</small>}
            </button>
          </li>)}
        </ul>

        {selected && <div className="cp-bp-card">
          <div className="cp-bp-card-head">
            <div>
              <h3>{selected.name}</h3>
              <p className="cp-note">
                {selected.kind === "crm"
                  ? `${selected.crm?.protocol ?? "rest"} · ${selected.crm?.baseUrl ?? ""}`
                  : selected.code?.sourceType === "github"
                    ? `${selected.code.repository} (${selected.code.branch ?? "main"})`
                    : t("copilot.bp29.connectors.fileCount", { count: selected.code?.fileCount ?? 0 })}
              </p>
            </div>
            <div className="cp-plan-actions">
              <button type="button" className="cp-chip" disabled={Boolean(busy)} onClick={() => void runTest(selected.id)}>
                {t("copilot.bp29.connectors.test")}
              </button>
              <button type="button" className="cp-chip" disabled={Boolean(busy)} onClick={() => void deleteConnector(selected.id)}>
                {t("copilot.bp29.common.delete")}
              </button>
            </div>
          </div>

          {testResult && <p role="status" className={testResult.ok ? "cp-bp-ok" : "cp-plan-error"}>{testResult.message}</p>}

          {selected.kind === "code" && selected.code?.sourceType === "upload" && <div className="cp-bp-section">
            <h4>{t("copilot.bp29.connectors.uploadCodeTitle")}</h4>
            <label className="cp-plan-field">
              <span>{t("copilot.bp29.connectors.pickFiles")}</span>
              <input type="file" multiple onChange={(e) => void handleFolderFiles(e)}/>
            </label>
            <label className="cp-plan-field">
              <span>{t("copilot.bp29.connectors.filePath")}</span>
              <input type="text" value={filePath} onChange={(e) => setFilePath(e.target.value)}/>
            </label>
            <label className="cp-plan-field">
              <span>{t("copilot.bp29.connectors.fileContent")}</span>
              <textarea rows={3} value={fileContent} placeholder={t("copilot.bp29.connectors.fileContentPlaceholder")} onChange={(e) => setFileContent(e.target.value)}/>
            </label>
            <button type="button" className="cp-chip" disabled={Boolean(busy) || !filePath.trim() || !fileContent.trim()} onClick={() => void uploadSingleFile()}>
              {t("copilot.bp29.connectors.uploadFile")}
            </button>
          </div>}

          <div className="cp-bp-section">
            <h4>{t("copilot.bp29.connectors.queryTitle")}</h4>
            {selected.kind === "crm" && <label className="cp-plan-field">
              <span>{t("copilot.bp29.connectors.emailLookup")}</span>
              <input type="email" value={emailQuery} placeholder={t("copilot.bp29.connectors.emailPlaceholder")} onChange={(e) => setEmailQuery(e.target.value)}/>
            </label>}
            <label className="cp-plan-field">
              <span>{t("copilot.bp29.connectors.queryInput")}</span>
              <input type="text" value={queryText} placeholder={t("copilot.bp29.connectors.queryPlaceholder")} onChange={(e) => setQueryText(e.target.value)}/>
            </label>
            <button type="button" className="cp-chip cp-plan-approve" disabled={Boolean(busy)} onClick={() => void runQuery(selected.id)}>
              {t("copilot.bp29.connectors.runQuery")}
            </button>
          </div>

          {queryResult && <div className="cp-bp-result" aria-label={t("copilot.bp29.connectors.results")}>
            {queryResult.kind === "crm"
              ? <>
                {queryResult.crm.contacts.map((c) => <p key={c.id}><strong>{c.name}</strong> {c.email ? `<${c.email}>` : ""} {c.accountName ? `(${c.accountName})` : ""}</p>)}
                {queryResult.crm.accounts.map((a) => <p key={a.id}><strong>{a.name}</strong> {a.stage ? `· ${a.stage}` : ""}</p>)}
                {queryResult.crm.opportunities.map((o) => <p key={o.id}><strong>{o.name}</strong> · {o.stage}{o.amount !== undefined ? ` · ${o.amount} ${o.currency ?? ""}` : ""}</p>)}
                {queryResult.crm.contacts.length === 0 && queryResult.crm.accounts.length === 0 && queryResult.crm.opportunities.length === 0 && <p className="cp-note">{t("copilot.bp29.connectors.noResults")}</p>}
              </>
              : <>
                {queryResult.code.files.map((f) => <div key={f.path} className="cp-bp-code-hit">
                  <strong>{f.path}</strong>
                  <pre className="cp-role-instructions">{f.excerpt}</pre>
                </div>)}
                {queryResult.code.files.length === 0 && <p className="cp-note">{t("copilot.bp29.connectors.noResults")}</p>}
              </>}
          </div>}
        </div>}
      </div>}
  </section>;
}
