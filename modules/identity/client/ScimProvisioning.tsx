import { displayDate } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import {
  scimCapabilities as ops,
  scimSettingKeys,
  type ScimTokenCreated,
  type ScimTokenListView,
  type ScimTokenSummary,
} from "@open-workspace/core/scim";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import "./apps.css";

interface AdminSettingRow {
  key: string;
  effective: { value?: unknown };
  own?: { version: number };
}

/*
 * Security › SCIM provisioning (BP31): manages organization-scoped SCIM 2.0 bearer tokens for
 * Okta, Microsoft Entra ID, and Google Cloud Identity. Bearer tokens are shown once on creation
 * and stored strictly as per-token salted SHA-256 hashes.
 */

export default function ScimProvisioning() {
  const t = useT();
  const locale = useLocale();
  const [view, setView] = useState<ScimTokenListView>();
  const [failure, setFailure] = useState("");
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [creating, setCreating] = useState(false);
  const [issued, setIssued] = useState<ScimTokenCreated>();
  const [revoking, setRevoking] = useState<ScimTokenSummary>();
  const [ownsDeptTree, setOwnsDeptTree] = useState(false);
  const [ownsDeptTreeVersion, setOwnsDeptTreeVersion] = useState(0);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policyFailure, setPolicyFailure] = useState("");
  const ownsTreeId = useId();

  const load = useCallback(() => {
    callCapability<ScimTokenListView>(ops.list.id, {})
      .then((answer) => { setView(answer); setFailure(""); })
      .catch((error: unknown) => setFailure(errorText(error)));
    callCapability<AdminSettingRow[]>("admin.setting.list", { scope: "organization" })
      .then((rows) => {
        const setting = rows.find((row) => row.key === scimSettingKeys.ownsDepartmentTree);
        if (setting) {
          setOwnsDeptTree(setting.effective.value === true);
          setOwnsDeptTreeVersion(setting.own?.version ?? 0);
        }
      })
      .catch(() => undefined);
  }, []);
  useEffect(load, [load]);

  async function toggleOwnsDepartmentTree(next: boolean) {
    setSavingPolicy(true);
    setPolicyFailure("");
    try {
      const answer = await callCapability<{ own: { version: number }; effective: { value?: unknown } }>("admin.setting.change", {
        key: scimSettingKeys.ownsDepartmentTree,
        value: next,
        expectedVersion: ownsDeptTreeVersion,
      });
      setOwnsDeptTree(answer.effective.value === true);
      setOwnsDeptTreeVersion(answer.own.version);
    } catch (error) {
      setPolicyFailure(errorText(error));
    } finally {
      setSavingPolicy(false);
    }
  }

  const hasActiveToken = Boolean(view?.tokens.some((token) => token.state === "active"));

  const formatDate = (ms?: number) =>
    ms === undefined ? "—" : displayDate(ms, locale, { dateStyle: "medium", timeStyle: "short" });

  function copyBaseUrl() {
    if (!view) return;
    void navigator.clipboard?.writeText(view.baseUrl).then(() => {
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 2000);
    });
  }

  return <>
    <h1>{t("identity.scim.title")}</h1>
    <p className="ad-lead">{t("identity.scim.lead")}</p>

    <section className="id-auth-card" aria-labelledby="id-scim-endpoint-title">
      <h2 id="id-scim-endpoint-title">{t("identity.scim.endpointHeading")}</h2>
      <p className="ad-lead">{t("identity.scim.endpointLead")}</p>
      {view && <div className="id-copy">
        <span>{t("identity.scim.baseUrlLabel")}</span>
        <code aria-label={t("identity.scim.baseUrlLabel")}>{view.baseUrl}</code>
        <button type="button" className="ad-button" onClick={copyBaseUrl}>
          {t(copiedUrl ? "identity.scim.copied" : "identity.scim.copy")}
        </button>
      </div>}
      <p className="id-note">{t("identity.scim.idpGuide")}</p>
    </section>

    <section className="id-auth-card" aria-labelledby="id-scim-dept-title">
      <h2 id="id-scim-dept-title">{t("identity.scim.deptOwnershipHeading")}</h2>
      <p className="ad-lead">{t("identity.scim.deptOwnershipLead")}</p>
      <label htmlFor={ownsTreeId} className="ad-switch">
        <input
          id={ownsTreeId}
          type="checkbox"
          role="switch"
          checked={ownsDeptTree}
          disabled={savingPolicy}
          onChange={(event) => void toggleOwnsDepartmentTree(event.target.checked)}
        />
        <span>{t("identity.scim.ownsDepartmentTreeLabel")}</span>
      </label>
      {ownsDeptTree && !hasActiveToken && (
        <p className="id-note">{t("identity.scim.ownsDepartmentTreeNeedsToken")}</p>
      )}
      {policyFailure && <p className="ad-error" role="alert">{t(policyFailure)}</p>}
    </section>

    <section className="ad-section id-accounts" aria-labelledby="id-scim-tokens-title">
      <div className="id-heading">
        <div>
          <h2 id="id-scim-tokens-title">{t("identity.scim.tokensHeading")}</h2>
          <p className="ad-lead">{t("identity.scim.tokensLead")}</p>
        </div>
        <button type="button" className="ad-button primary" onClick={() => setCreating(true)}>
          {t("identity.scim.createToken")}
        </button>
      </div>
      {failure && <p className="ad-error" role="alert">{t(failure)}</p>}
      {!view && !failure && <LoadingBar label={t("identity.sa.loading")}/>}
      {view && view.tokens.length === 0 && <p className="ad-message">{t("identity.scim.none")}</p>}
      {view && view.tokens.length > 0 && <div className="id-scroll">
        <table className="ad-table" aria-label={t("identity.scim.tokensHeading")}>
          <thead><tr>
            <th>{t("identity.scim.colName")}</th>
            <th>{t("identity.scim.colPrefix")}</th>
            <th>{t("identity.scim.colCreated")}</th>
            <th>{t("identity.scim.colLastUsed")}</th>
            <th>{t("identity.scim.colExpires")}</th>
            <th>{t("identity.scim.colState")}</th>
            <th>{t("identity.sa.actions")}</th>
          </tr></thead>
          <tbody>{view.tokens.map((token) => <tr key={token.id}>
            <td><strong>{token.name}</strong></td>
            <td><code className="id-code">{token.prefix}…</code></td>
            <td>{formatDate(token.createdAt)}</td>
            <td>{formatDate(token.lastUsedAt)}</td>
            <td>{token.expiresAt ? formatDate(token.expiresAt) : t("identity.scim.never")}</td>
            <td>
              <span className={`ad-status${token.state === "active" ? "" : " not_loaded"}`}>
                {t(`identity.scim.state.${token.state}`)}
              </span>
            </td>
            <td>
              {token.state === "active" && <button
                type="button"
                className="ad-button"
                aria-label={t("identity.scim.revokeOf", { name: token.name })}
                onClick={() => setRevoking(token)}
              >{t("identity.scim.revoke")}</button>}
            </td>
          </tr>)}</tbody>
        </table>
      </div>}
    </section>

    {creating && <CreateTokenDialog
      onClose={() => setCreating(false)}
      onCreated={(created) => { setCreating(false); setIssued(created); load(); }}
    />}
    {issued && <IssuedTokenDialog issued={issued} onClose={() => setIssued(undefined)}/>}
    {revoking && <RevokeTokenDialog
      token={revoking}
      onClose={() => setRevoking(undefined)}
      onDone={() => { setRevoking(undefined); load(); }}
    />}
  </>;
}

function CreateTokenDialog({ onClose, onCreated }: { onClose(): void; onCreated(created: ScimTokenCreated): void }) {
  const t = useT();
  const id = useId();
  const [name, setName] = useState("");
  const [expiresInDays, setExpiresInDays] = useState("365");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    setFailure("");
    try {
      const days = expiresInDays.trim() ? Number.parseInt(expiresInDays.trim(), 10) : undefined;
      const created = await callCapability<ScimTokenCreated>(ops.create.id, {
        name: name.trim(),
        ...(days && Number.isFinite(days) ? { expiresInDays: days } : {}),
      });
      onCreated(created);
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return <Dialog className="id-dialog" onClose={onClose} title={t("identity.scim.createDialogTitle")}>
    <h2>{t("identity.scim.createDialogTitle")}</h2>
    <form className="id-form" onSubmit={(event) => void submit(event)}>
      <label htmlFor={`${id}-name`}>{t("identity.scim.tokenNameLabel")}</label>
      <input
        id={`${id}-name`}
        value={name}
        maxLength={100}
        placeholder={t("identity.scim.tokenNamePlaceholder")}
        onChange={(event) => setName(event.target.value)}
        autoFocus
        required
      />
      <label htmlFor={`${id}-days`}>{t("identity.scim.expiresDaysLabel")}</label>
      <input
        id={`${id}-days`}
        type="number"
        min={1}
        max={730}
        value={expiresInDays}
        onChange={(event) => setExpiresInDays(event.target.value)}
      />
      <p className="id-note">{t("identity.scim.expiresDaysHint")}</p>
      {failure && <p className="ad-error" role="alert">{t(failure)}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("identity.sa.cancel")}</button>
        <button type="submit" className="text-button" disabled={busy || !name.trim()}>
          {t("identity.scim.createToken")}
        </button>
      </div>
    </form>
  </Dialog>;
}

function IssuedTokenDialog({ issued, onClose }: { issued: ScimTokenCreated; onClose(): void }) {
  const t = useT();
  const [copiedToken, setCopiedToken] = useState(false);

  function copyToken() {
    void navigator.clipboard?.writeText(issued.bearerToken).then(() => {
      setCopiedToken(true);
      setTimeout(() => setCopiedToken(false), 2000);
    });
  }

  return <Dialog className="id-dialog" onClose={onClose} title={t("identity.scim.issuedTitle", { name: issued.token.name })}>
    <h2>{t("identity.scim.issuedTitle", { name: issued.token.name })}</h2>
    <p className="id-once" role="alert">{t("identity.scim.issuedOnceWarning")}</p>
    <div className="id-copy">
      <span>{t("identity.scim.bearerTokenLabel")}</span>
      <code aria-label={t("identity.scim.bearerTokenLabel")}>{issued.bearerToken}</code>
      <button type="button" className="ad-button" onClick={copyToken}>
        {t(copiedToken ? "identity.scim.copied" : "identity.scim.copy")}
      </button>
    </div>
    <div className="id-copy">
      <span>{t("identity.scim.baseUrlLabel")}</span>
      <code>{issued.baseUrl}</code>
    </div>
    <div className="dialog-actions">
      <button type="button" className="text-button" onClick={onClose}>{t("identity.sa.done")}</button>
    </div>
  </Dialog>;
}

function RevokeTokenDialog({ token, onClose, onDone }: { token: ScimTokenSummary; onClose(): void; onDone(): void }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  async function confirm() {
    setBusy(true);
    setFailure("");
    try {
      await callCapability(ops.revoke.id, { id: token.id });
      onDone();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return <Dialog className="id-dialog" onClose={onClose} title={t("identity.scim.revokeTitle", { name: token.name })}>
    <h2>{t("identity.scim.revokeTitle", { name: token.name })}</h2>
    <p>{t("identity.scim.revokeNotice", { name: token.name })}</p>
    {failure && <p className="ad-error" role="alert">{t(failure)}</p>}
    <div className="dialog-actions">
      <button type="button" className="text-button" onClick={onClose}>{t("identity.sa.cancel")}</button>
      <button type="button" className="text-button" disabled={busy} onClick={() => void confirm()}>
        {t("identity.scim.revoke")}
      </button>
    </div>
  </Dialog>;
}
