import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import { Check, Copy, Download } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  accountCapabilities,
  type ActivationEmailDelivery,
  type ActivationSummary,
  type IssueActivationBatchInput,
  type IssueActivationBatchOutput,
  type IssuedActivationCode,
} from "@open-workspace/core/accounts";
import type { Member } from "@open-workspace/core/organization";
import { capability, Failure, useDate, useRefusal } from "./shared";

/*
 * Shared admin onboarding helpers and dialogs for Directory › Users and Bulk CSV import:
 *  - Safe CSV export, clipboard feedback, chunked batch issuance (server cap 500/call)
 *  - Shareable invitation / recovery link dialog with clipboard feedback
 *  - Single-member and batch one-time activation code & link issuance + pending code revocation
 */

export const OUTBOUND_SETTINGS_HREF = "#/admin/p/outbound.settings";
const MAX_ACTIVATION_BATCH = 500;

export const EXPIRY_HOUR_OPTIONS = [
  { hours: 24, labelKey: "organization.activation.expiry.24h" },
  { hours: 72, labelKey: "organization.activation.expiry.72h" },
  { hours: 168, labelKey: "organization.activation.expiry.7d" },
  { hours: 720, labelKey: "organization.activation.expiry.30d" },
] as const;

/** Neutralizes spreadsheet formula prefixes (`=`, `+`, `-`, `@`, tab, CR) and quotes RFC 4180 CSV cells. */
export function safeDistributionCsvCell(value: string): string {
  const neutralized = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(neutralized) ? `"${neutralized.replaceAll("\"", "\"\"")}"` : neutralized;
}

/** Downloads a UTF-8 BOM CSV containing one-time activation codes and links for administrator distribution. */
export function downloadDistributionCsv(
  entries: readonly IssuedActivationCode[],
  nameOf: (entry: IssuedActivationCode) => string,
) {
  if (!entries.length) return;
  const header = "name,email,activation_code,activation_link,expires_at";
  const lines = entries.map((entry) => [
    nameOf(entry),
    entry.email,
    entry.code,
    entry.link,
    new Date(entry.expiresAt).toISOString(),
  ].map(safeDistributionCsvCell).join(","));
  const content = `\uFEFF${[header, ...lines].join("\r\n")}\r\n`;
  const blob = new Blob([content], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "activation-codes.csv";
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/**
 * Issues activation codes in chunks of at most 500 (matching the server batch cap) so larger
 * imports (up to 1000 rows) or org-wide pending activations complete cleanly in one user action.
 */
export async function issueActivationInChunks(
  input: IssueActivationBatchInput,
): Promise<IssueActivationBatchOutput> {
  const issued: IssuedActivationCode[] = [];
  let emailDelivery: ActivationEmailDelivery | undefined;
  for (let start = 0; start < input.items.length; start += MAX_ACTIVATION_BATCH) {
    const chunk = input.items.slice(start, start + MAX_ACTIVATION_BATCH);
    const answer = await capability<IssueActivationBatchOutput>(
      accountCapabilities.issueActivationBatch.id,
      { ...input, items: chunk },
    );
    issued.push(...(answer.issued ?? []));
    if (answer.emailDelivery) {
      emailDelivery = emailDelivery
        ? {
          requested: emailDelivery.requested || answer.emailDelivery.requested,
          mailConfigured: emailDelivery.mailConfigured || answer.emailDelivery.mailConfigured,
          sent: emailDelivery.sent + answer.emailDelivery.sent,
          failed: emailDelivery.failed + answer.emailDelivery.failed,
        }
        : { ...answer.emailDelivery };
    }
  }
  return { issued, ...(emailDelivery ? { emailDelivery } : {}) };
}

/**
 * Clipboard copy helper with honest error detection (never reports "Copied" when `navigator.clipboard`
 * is unavailable on non-secure origins) and timer cleanup across repeated clicks and unmount.
 */
export function useCopyFeedback(onError: (message: string) => void) {
  const t = useT();
  const [copiedKey, setCopiedKey] = useState("");
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => {
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
  }, []);

  const reset = useCallback(() => {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    setCopiedKey("");
  }, []);

  const copy = useCallback(async (key: string, value: string) => {
    onError("");
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        setCopiedKey("");
        timerRef.current = undefined;
      }, 2500);
    } catch {
      onError(t("organization.csv.activation.copyError"));
    }
  }, [onError, t]);

  return { copiedKey, copy, reset };
}

/** Formats an `ActivationEmailDelivery` summary banner, reused across single and batch activation views. */
export function ActivationEmailBanner({
  delivery,
  recipientEmail,
}: {
  delivery?: ActivationEmailDelivery;
  recipientEmail?: string;
}) {
  const t = useT();
  if (!delivery?.requested) return null;
  if (!delivery.mailConfigured) {
    return (
      <p className="og-hint" role="status">
        {t("organization.activation.emailUnconfigured")}{" "}
        <a href={OUTBOUND_SETTINGS_HREF} className="og-link">{t("organization.users.workspaceMail")}</a>
      </p>
    );
  }
  if (delivery.failed === 0 && delivery.sent > 0) {
    return (
      <p className="og-info-banner" role="status">
        {recipientEmail && delivery.sent === 1
          ? t("organization.activation.emailSentOne", { email: recipientEmail })
          : t("organization.activation.emailSentCount", { count: delivery.sent })}
      </p>
    );
  }
  if (delivery.sent > 0 && delivery.failed > 0) {
    return (
      <p className="og-lock-banner" role="alert">
        {t("organization.activation.emailPartial", { sent: delivery.sent, failed: delivery.failed })}
      </p>
    );
  }
  return (
    <p className="og-lock-banner" role="alert">
      {t("organization.activation.emailFailed", { count: delivery.failed })}
    </p>
  );
}

/**
 * One-time shareable link dialog for invitation links and administrator recovery links.
 * Preserves the labeled readonly `Link` input and `Done` button while adding copy confirmation and
 * an optional ready-to-paste invitation message shortcut.
 */
export function ShownLinkDialog({
  title,
  lead,
  link,
  email,
  organizationName,
  kind,
  onClose,
}: {
  title: string;
  lead: string;
  link: string;
  email?: string;
  organizationName?: string;
  kind: "invitation" | "recovery";
  onClose: () => void;
}) {
  const t = useT();
  const id = useId();
  const [copyError, setCopyError] = useState("");
  const { copiedKey, copy } = useCopyFeedback(setCopyError);

  const shareMessage = kind === "invitation"
    ? t("organization.users.inviteCopyMessageBody", {
      organization: organizationName || t("organization.users.thisOrganization"),
      email: email ?? "",
      link,
    })
    : "";

  return (
    <Modal className="file-dialog og-dialog" labelledBy={`${id}-title`} onClose={onClose}>
      <h2 id={`${id}-title`}>{title}</h2>
      <p className="og-lock-banner">{lead}</p>
      <div className="og-field">
        <label htmlFor={`${id}-link`}>{t("organization.users.link")}</label>
        <div className="og-copy-row">
          <input id={`${id}-link`} readOnly value={link} onFocus={(event) => event.target.select()} />
          <button
            type="button"
            className="ad-button"
            onClick={() => void copy("link", link)}
          >
            {copiedKey === "link" ? <Check size={16} /> : <Copy size={16} />}
            {copiedKey === "link" ? t("organization.csv.activation.copied") : t("organization.users.copyLink")}
          </button>
        </div>
      </div>
      {copyError && <p className="ad-error" role="alert">{copyError}</p>}
      <div className="dialog-actions">
        {kind === "invitation" && (
          <button
            type="button"
            className="text-button"
            onClick={() => void copy("message", shareMessage)}
          >
            {copiedKey === "message"
              ? t("organization.users.copiedMessage")
              : t("organization.users.copyMessage")}
          </button>
        )}
        <button type="button" className="text-button" onClick={onClose}>
          {t("organization.users.done")}
        </button>
      </div>
    </Modal>
  );
}

/**
 * Single-member activation dialog in Admin › Directory › Users.
 * Shows existing pending activation codes (with Revoke), lets an administrator generate a fresh
 * one-time 8-character code and `#/activate/<token>` link, and provides 1-click copy shortcuts.
 */
export function MemberActivationDialog({
  member,
  organizationName,
  existingActivations,
  mailReady,
  onClose,
  onChanged,
}: {
  member: Member;
  organizationName: string;
  existingActivations: readonly ActivationSummary[];
  mailReady: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const t = useT();
  const id = useId();
  const date = useDate();
  const refusal = useRefusal();
  const hasEmployeeId = Boolean(member.employeeId?.trim());

  const [expiresInHours, setExpiresInHours] = useState<number>(72);
  const [requireEmployeeId, setRequireEmployeeId] = useState(false);
  const [sendEmail, setSendEmail] = useState(mailReady);
  const [busy, setBusy] = useState(false);
  const [revokingId, setRevokingId] = useState("");
  const [failure, setFailure] = useState("");
  const [issued, setIssued] = useState<IssuedActivationCode>();
  const [emailDelivery, setEmailDelivery] = useState<ActivationEmailDelivery>();
  const { copiedKey, copy } = useCopyFeedback(setFailure);

  const pendingRecords = useMemo(
    () => existingActivations.filter((entry) => entry.status === "pending"),
    [existingActivations],
  );

  async function issue() {
    if (!member.email) return;
    setBusy(true);
    setFailure("");
    try {
      const payload: IssueActivationBatchInput = {
        items: [{
          userId: member.userId,
          email: member.email,
          requireEmployeeId: hasEmployeeId && requireEmployeeId,
        }],
        expiresInHours,
        requireEmployeeId: hasEmployeeId && requireEmployeeId,
        sendEmail: mailReady && sendEmail,
      };
      const answer = await capability<IssueActivationBatchOutput>(
        accountCapabilities.issueActivationBatch.id,
        payload,
      );
      setIssued(answer.issued[0]);
      setEmailDelivery(answer.emailDelivery);
      onChanged();
    } catch (error) {
      setFailure(refusal(error));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(recordId: string) {
    setRevokingId(recordId);
    setFailure("");
    try {
      await capability(accountCapabilities.revokeActivation.id, { id: recordId });
      onChanged();
    } catch (error) {
      setFailure(refusal(error));
    } finally {
      setRevokingId("");
    }
  }

  const shareMessage = issued
    ? t("organization.activation.copyMessageBody", {
      organization: organizationName || t("organization.users.thisOrganization"),
      email: issued.email,
      link: issued.link,
      code: issued.code,
      expires: date(issued.expiresAt),
    })
    : "";

  return (
    <Modal className="file-dialog og-dialog" labelledBy={`${id}-title`} onClose={onClose}>
      <h2 id={`${id}-title`}>{t("organization.activation.memberTitle", { name: member.name })}</h2>
      <p className="og-hint">
        {member.email ?? "—"}
        {hasEmployeeId && <> · {t("organization.departments.employeeId")}: <code className="ad-code">{member.employeeId}</code></>}
      </p>
      <Failure text={failure} />

      {!issued ? (
        <>
          <p>{t("organization.activation.memberLead")}</p>

          {pendingRecords.length > 0 && (
            <div className="og-activation-existing">
              <div className="og-activation-existing-head">
                <strong>{t("organization.activation.existingPending", { count: pendingRecords.length })}</strong>
                <span className="og-hint">{t("organization.activation.existingHiddenHint")}</span>
              </div>
              <ul className="og-activation-existing-list">
                {pendingRecords.map((record) => (
                  <li key={record.id} className="og-activation-existing-row">
                    <span>
                      {t("organization.activation.pendingRecordMeta", {
                        created: date(record.createdAt),
                        expires: date(record.expiresAt),
                      })}
                      {record.requireEmployeeId && <> · {t("organization.activation.empIdCheckedBadge")}</>}
                    </span>
                    <button
                      type="button"
                      className="ad-button"
                      disabled={Boolean(revokingId) || busy}
                      onClick={() => void revoke(record.id)}
                    >
                      {t("organization.invitations.revoke")}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <label className="og-field" htmlFor={`${id}-expiry`}>
            {t("organization.activation.expiryLabel")}
            <SelectControl
              id={`${id}-expiry`}
              value={expiresInHours}
              disabled={busy}
              onChange={(event) => setExpiresInHours(Number(event.target.value))}
            >
              {EXPIRY_HOUR_OPTIONS.map((option) => (
                <option key={option.hours} value={option.hours}>{t(option.labelKey)}</option>
              ))}
            </SelectControl>
          </label>

          <div className="og-check-group">
            <label className="og-check">
              <input
                type="checkbox"
                checked={hasEmployeeId && requireEmployeeId}
                disabled={!hasEmployeeId || busy}
                aria-describedby={!hasEmployeeId ? `${id}-emp-hint` : undefined}
                onChange={(event) => setRequireEmployeeId(event.target.checked)}
              />
              <span>{t("organization.csv.activation.requireEmployeeId")}</span>
            </label>
            {!hasEmployeeId && (
              <p id={`${id}-emp-hint`} className="og-check-hint">{t("organization.activation.noEmployeeIdHint")}</p>
            )}
          </div>

          <div className="og-check-group">
            <label className="og-check">
              <input
                type="checkbox"
                checked={mailReady && sendEmail}
                disabled={!mailReady || busy}
                aria-describedby={!mailReady ? `${id}-mail-hint` : undefined}
                onChange={(event) => setSendEmail(event.target.checked)}
              />
              <span>{t("organization.csv.activation.sendEmail")}</span>
            </label>
            {!mailReady && (
              <p id={`${id}-mail-hint`} className="og-check-hint">
                {t("organization.activation.mailNotReadyHint")}{" "}
                <a href={OUTBOUND_SETTINGS_HREF} className="og-link">{t("organization.users.workspaceMail")}</a>
              </p>
            )}
          </div>

          <div className="dialog-actions">
            <button type="button" className="text-button" onClick={onClose}>{t("organization.cancel")}</button>
            <button
              type="button"
              className="text-button"
              disabled={busy || !member.email}
              onClick={() => void issue()}
            >
              {busy ? t("organization.csv.activation.generating") : t("organization.activation.generateOne")}
            </button>
          </div>
        </>
      ) : (
        <div className="og-activation-results">
          <p className="og-lock-banner" role="alert">{t("organization.csv.activation.securityWarning")}</p>
          <ActivationEmailBanner delivery={emailDelivery} recipientEmail={issued.email} />

          <div className="og-field">
            <label htmlFor={`${id}-code`}>{t("organization.csv.activation.colCode")}</label>
            <div className="og-copy-row">
              <input id={`${id}-code`} readOnly value={issued.code} className="og-code-input" onFocus={(event) => event.target.select()} />
              <button type="button" className="ad-button" onClick={() => void copy("code", issued.code)}>
                {copiedKey === "code" ? <Check size={16} /> : <Copy size={16} />}
                {copiedKey === "code" ? t("organization.csv.activation.copied") : t("organization.csv.activation.copyCode")}
              </button>
            </div>
          </div>

          <div className="og-field">
            <label htmlFor={`${id}-link`}>{t("organization.csv.activation.colLink")}</label>
            <div className="og-copy-row">
              <input id={`${id}-link`} readOnly value={issued.link} onFocus={(event) => event.target.select()} />
              <button type="button" className="ad-button" onClick={() => void copy("link", issued.link)}>
                {copiedKey === "link" ? <Check size={16} /> : <Copy size={16} />}
                {copiedKey === "link" ? t("organization.csv.activation.copied") : t("organization.csv.activation.copyLink")}
              </button>
            </div>
          </div>

          <p className="og-hint">
            {t("organization.activation.expiresMeta", { date: date(issued.expiresAt) })}
          </p>

          <div className="dialog-actions">
            <button type="button" className="text-button" onClick={() => void copy("message", shareMessage)}>
              {copiedKey === "message" ? t("organization.users.copiedMessage") : t("organization.users.copyMessage")}
            </button>
            <button type="button" className="text-button" onClick={onClose}>
              {t("organization.users.done")}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}

/**
 * Batch activation dialog opened directly from Admin › Directory › Users for members who have not
 * activated yet (for instance after navigating away from Bulk CSV import or when codes expire).
 */
export function BatchActivationDialog({
  members,
  pendingCodeUserIds,
  organizationName,
  mailReady,
  onClose,
  onChanged,
}: {
  members: readonly Member[];
  pendingCodeUserIds: ReadonlySet<string>;
  organizationName: string;
  mailReady: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const t = useT();
  const id = useId();
  const date = useDate();
  const refusal = useRefusal();

  const membersWithoutPendingCode = useMemo(
    () => members.filter((member) => !pendingCodeUserIds.has(member.userId)),
    [members, pendingCodeUserIds],
  );
  const [includeAlreadyIssued, setIncludeAlreadyIssued] = useState(membersWithoutPendingCode.length === 0);
  const [expiresInHours, setExpiresInHours] = useState<number>(72);
  const [requireEmployeeId, setRequireEmployeeId] = useState(false);
  const [sendEmail, setSendEmail] = useState(mailReady);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [issued, setIssued] = useState<IssuedActivationCode[]>([]);
  const [emailDelivery, setEmailDelivery] = useState<ActivationEmailDelivery>();
  const { copiedKey, copy, reset: resetCopy } = useCopyFeedback(setFailure);

  // Fall back to all unactivated members if pending codes finish loading after the dialog opens.
  const includeAll = includeAlreadyIssued || membersWithoutPendingCode.length === 0;
  const targets = useMemo(
    () => (includeAll ? members : membersWithoutPendingCode).filter((member) => Boolean(member.email)),
    [includeAll, members, membersWithoutPendingCode],
  );
  const memberById = useMemo(() => new Map(members.map((member) => [member.userId, member])), [members]);
  const missingEmployeeIdCount = useMemo(
    () => targets.filter((member) => !member.employeeId?.trim()).length,
    [targets],
  );
  const canRequireEmployeeId = targets.length > 0 && missingEmployeeIdCount < targets.length;

  async function generate() {
    if (!targets.length) return;
    setBusy(true);
    setFailure("");
    resetCopy();
    try {
      const answer = await issueActivationInChunks({
        items: targets.map((member) => ({
          userId: member.userId,
          email: member.email!,
          requireEmployeeId: canRequireEmployeeId && requireEmployeeId && Boolean(member.employeeId?.trim()),
        })),
        expiresInHours,
        requireEmployeeId: false,
        sendEmail: mailReady && sendEmail,
      });
      setIssued(answer.issued);
      setEmailDelivery(answer.emailDelivery);
      onChanged();
    } catch (error) {
      setFailure(refusal(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal className="file-dialog og-dialog og-csv-dialog" labelledBy={`${id}-title`} onClose={onClose}>
      <h2 id={`${id}-title`}>{t("organization.activation.batchTitle")}</h2>
      <Failure text={failure} />

      {issued.length === 0 ? (
        <>
          <p>{t("organization.activation.batchLead", { count: targets.length })}</p>

          {membersWithoutPendingCode.length > 0 && membersWithoutPendingCode.length < members.length && (
            <label className="og-check">
              <input
                type="checkbox"
                checked={includeAlreadyIssued}
                disabled={busy}
                onChange={(event) => setIncludeAlreadyIssued(event.target.checked)}
              />
              <span>{t("organization.activation.includeAlreadyIssued", { count: members.length - membersWithoutPendingCode.length })}</span>
            </label>
          )}

          <label className="og-field" htmlFor={`${id}-expiry`}>
            {t("organization.activation.expiryLabel")}
            <SelectControl
              id={`${id}-expiry`}
              value={expiresInHours}
              disabled={busy}
              onChange={(event) => setExpiresInHours(Number(event.target.value))}
            >
              {EXPIRY_HOUR_OPTIONS.map((option) => (
                <option key={option.hours} value={option.hours}>{t(option.labelKey)}</option>
              ))}
            </SelectControl>
          </label>

          <div className="og-check-group">
            <label className="og-check">
              <input
                type="checkbox"
                checked={canRequireEmployeeId && requireEmployeeId}
                disabled={busy || !canRequireEmployeeId}
                aria-describedby={!canRequireEmployeeId && targets.length > 0 ? `${id}-emp-hint` : undefined}
                onChange={(event) => setRequireEmployeeId(event.target.checked)}
              />
              <span>{t("organization.csv.activation.requireEmployeeId")}</span>
            </label>
            {!canRequireEmployeeId && targets.length > 0 && (
              <p id={`${id}-emp-hint`} className="og-check-hint">{t("organization.activation.noneHaveEmployeeId")}</p>
            )}
          </div>
          {canRequireEmployeeId && requireEmployeeId && missingEmployeeIdCount > 0 && (
            <p className="og-lock-banner" role="status">
              {t("organization.activation.partialEmployeeIdWarning", {
                missing: missingEmployeeIdCount,
                total: targets.length,
              })}
            </p>
          )}

          <div className="og-check-group">
            <label className="og-check">
              <input
                type="checkbox"
                checked={mailReady && sendEmail}
                disabled={!mailReady || busy}
                aria-describedby={!mailReady ? `${id}-mail-hint` : undefined}
                onChange={(event) => setSendEmail(event.target.checked)}
              />
              <span>{t("organization.csv.activation.sendEmail")}</span>
            </label>
            {!mailReady && (
              <p id={`${id}-mail-hint`} className="og-check-hint">
                {t("organization.activation.mailNotReadyHint")}{" "}
                <a href={OUTBOUND_SETTINGS_HREF} className="og-link">{t("organization.users.workspaceMail")}</a>
              </p>
            )}
          </div>

          <div className="dialog-actions">
            <button type="button" className="text-button" onClick={onClose}>{t("organization.cancel")}</button>
            <button
              type="button"
              className="text-button"
              disabled={busy || targets.length === 0}
              onClick={() => void generate()}
            >
              {busy
                ? t("organization.csv.activation.generating")
                : t("organization.activation.generateForCount", { count: targets.length })}
            </button>
          </div>
        </>
      ) : (
        <div className="og-activation-results">
          <p className="og-lock-banner" role="alert">{t("organization.csv.activation.securityWarning")}</p>
          <ActivationEmailBanner delivery={emailDelivery} />
          <div className="og-csv-actions">
            <button
              type="button"
              className="ad-button primary"
              onClick={() => downloadDistributionCsv(issued, (entry) => memberById.get(entry.userId)?.name ?? entry.email)}
            >
              <Download size={16} />
              {t("organization.csv.activation.downloadCsv")}
            </button>
          </div>
          <div className="og-csv-scroll">
            <table className="ad-table og-table" aria-label={t("organization.activation.batchTitle")}>
              <thead><tr>
                <th>{t("organization.name")}</th>
                <th>{t("organization.email")}</th>
                <th>{t("organization.csv.activation.colCode")}</th>
                <th>{t("organization.csv.activation.colExpires")}</th>
                <th><span className="og-hidden">{t("organization.actions")}</span></th>
              </tr></thead>
              <tbody>
                {issued.map((entry) => {
                  const displayName = memberById.get(entry.userId)?.name ?? entry.email;
                  const codeKey = `code:${entry.id}`;
                  const linkKey = `link:${entry.id}`;
                  const msgKey = `msg:${entry.id}`;
                  const message = t("organization.activation.copyMessageBody", {
                    organization: organizationName || t("organization.users.thisOrganization"),
                    email: entry.email,
                    link: entry.link,
                    code: entry.code,
                    expires: date(entry.expiresAt),
                  });
                  return (
                    <tr key={entry.id}>
                      <td>{displayName}</td>
                      <td>{entry.email}</td>
                      <td><code className="ad-code">{entry.code}</code></td>
                      <td>{date(entry.expiresAt)}</td>
                      <td className="og-row-actions">
                        <div className="og-users-actions">
                          <button type="button" className="ad-button" onClick={() => void copy(codeKey, entry.code)}>
                            {copiedKey === codeKey ? t("organization.csv.activation.copied") : t("organization.csv.activation.copyCode")}
                          </button>
                          <button type="button" className="ad-button" onClick={() => void copy(linkKey, entry.link)}>
                            {copiedKey === linkKey ? t("organization.csv.activation.copied") : t("organization.csv.activation.copyLink")}
                          </button>
                          <button type="button" className="ad-button" onClick={() => void copy(msgKey, message)}>
                            {copiedKey === msgKey ? t("organization.csv.activation.copied") : t("organization.users.copyMessage")}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="dialog-actions">
            <button type="button" className="text-button" onClick={onClose}>{t("organization.users.done")}</button>
          </div>
        </div>
      )}
    </Modal>
  );
}
