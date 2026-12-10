import type {
  DiagnosisCheckResult,
  Incident,
  IncidentSeverity,
  IncidentSignalInput,
  OpsRunbookSkillId,
  RemediationStepProposal,
} from "@open-workspace/core/aiops";
import type { MonitoringHealthSnapshot } from "@open-workspace/server-core/monitoring";

/*
 * Signal classification, correlation mapping, and diagnostic/remediation descriptors for all 10
 * operations runbook skills (Part O.2–O.4, BP63).
 */

export interface SignalClassification {
  component: string;
  runbookSkill: OpsRunbookSkillId;
  requiredPrivilege: string;
  fallbackPrivileges: readonly string[];
  defaultSeverity: IncidentSeverity;
  correlationKey: string;
}

export interface RunbookDescriptor {
  skillId: OpsRunbookSkillId;
  component: string;
  requiredPrivilege: string;
  fallbackPrivileges: readonly string[];
  diagnose: (incident: Incident, snapshot?: MonitoringHealthSnapshot) => {
    readOnlyChecks: DiagnosisCheckResult[];
    likelyCauses: string[];
    proposedPlan: RemediationStepProposal[];
  };
}

const MAIL_TEXT_RE = /\b(mail|smtp|imap|dkim|spf|dmarc|mx|bounce|bounces|deferral|blocklist|stalwart|deliverability)\b/i;

/**
 * Classifies an incoming operational signal into its component, runbook skill, required privilege,
 * and correlation key. When `batchHasMailSignal` is true, related certificate/DNS signals in the
 * same burst correlate into the unified `mail.delivery` incident (`ops-mail-delivery`).
 */
export function classifySignal(
  signal: IncidentSignalInput,
  options?: { batchHasMailSignal?: boolean; activeMailIncident?: boolean },
): SignalClassification {
  const kind = signal.kind.trim().toLowerCase();
  const comp = (signal.component ?? "").trim().toLowerCase();
  const text = `${signal.title} ${signal.summary ?? ""} ${JSON.stringify(signal.details ?? {})}`;
  const mentionsMail = comp.includes("mail") || kind.startsWith("mail.") || MAIL_TEXT_RE.test(text);

  // 1. Mail delivery (`ops-mail-delivery`): rising bounces + expiring TLS/mail cert + changed DNS/DKIM record -> 1 unified incident!
  if (
    mentionsMail
    || ((kind.startsWith("certificate.") || kind.startsWith("tls.") || kind.startsWith("dns.") || kind.startsWith("dkim."))
      && (options?.batchHasMailSignal || options?.activeMailIncident))
  ) {
    return {
      component: "mail.delivery",
      runbookSkill: "ops-mail-delivery",
      requiredPrivilege: signal.requiredPrivilege ?? "mail.policy.manage",
      fallbackPrivileges: ["outbound.mail.manage", "admin.security.manage"],
      defaultSeverity: kind.includes("bounce") || kind.includes("tls") || kind.includes("cert") ? "p0" : "p1",
      correlationKey: signal.correlationKey ?? "mail.delivery",
    };
  }

  // 2. Certificates (`ops-certificates`)
  if (kind.startsWith("certificate.") || kind.startsWith("tls.") || kind.startsWith("https.") || comp === "certificates" || comp === "tls") {
    return {
      component: "certificates",
      runbookSkill: "ops-certificates",
      requiredPrivilege: signal.requiredPrivilege ?? "admin.security.manage",
      fallbackPrivileges: ["identity.transport.read", "admin.settings.manage"],
      defaultSeverity: "p1",
      correlationKey: signal.correlationKey ?? "certificates",
    };
  }

  // 3. Backups (`ops-backups`)
  if (kind.startsWith("backup.") || kind.startsWith("restore.") || comp === "backups") {
    return {
      component: "backups",
      runbookSkill: "ops-backups",
      requiredPrivilege: signal.requiredPrivilege ?? "admin.retention.manage",
      fallbackPrivileges: ["admin.security.manage", "admin.export.manage"],
      defaultSeverity: "p1",
      correlationKey: signal.correlationKey ?? "backups",
    };
  }

  // 4. Disk & storage (`ops-disk-and-storage`)
  if (kind.startsWith("disk.") || kind.startsWith("storage.") || kind.startsWith("quota.") || comp === "storage" || comp === "disk") {
    return {
      component: "storage",
      runbookSkill: "ops-disk-and-storage",
      requiredPrivilege: signal.requiredPrivilege ?? "admin.storage.manage",
      fallbackPrivileges: ["admin.settings.manage"],
      defaultSeverity: "p1",
      correlationKey: signal.correlationKey ?? "storage",
    };
  }

  // 5. Queues & workers (`ops-queues-and-workers`)
  if (kind.startsWith("queue.") || kind.startsWith("worker.") || kind.startsWith("outbox.") || kind.startsWith("task.") || comp === "queues") {
    return {
      component: "queues",
      runbookSkill: "ops-queues-and-workers",
      requiredPrivilege: signal.requiredPrivilege ?? "admin.tasks.manage",
      fallbackPrivileges: ["admin.events.read", "admin.security.manage"],
      defaultSeverity: "p1",
      correlationKey: signal.correlationKey ?? "queues",
    };
  }

  // 5b. Outside connections health, circuit breakers & stewards (`ops-outside-connections`, Y.6, BP79)
  if (
    kind.startsWith("outside_connection.")
    || kind.startsWith("outside.breaker")
    || kind.startsWith("outside.connection.")
    || kind.startsWith("connection.breaker")
    || kind.startsWith("connection.health.")
    || comp === "outside.connection"
    || comp.startsWith("outside.connection:")
  ) {
    const connId = typeof signal.details?.connectionId === "string" && signal.details.connectionId.trim()
      ? signal.details.connectionId.trim()
      : undefined;
    return {
      component: "outside.connection",
      runbookSkill: "ops-outside-connections",
      requiredPrivilege: signal.requiredPrivilege ?? "automation.connections.manage",
      fallbackPrivileges: ["automation.flows.manage", "admin.incidents.manage"],
      defaultSeverity: "p1",
      correlationKey: signal.correlationKey ?? (connId ? `outside.connection:${connId}` : "outside.connection"),
    };
  }

  // 6. Data sync, outside connections & imports (`ops-data-sync`)
  if (
    kind.startsWith("data_sync.") || kind.startsWith("datasync.") || kind.startsWith("sync.")
    || kind.startsWith("import.") || kind.startsWith("flow.") || kind === "outside_error"
    || kind.startsWith("outside.") || kind.startsWith("connection.")
    || comp === "data.sync" || comp === "outside.connection"
  ) {
    return {
      component: comp === "outside.connection" ? "outside.connection" : "data.sync",
      runbookSkill: "ops-data-sync",
      requiredPrivilege: signal.requiredPrivilege ?? "automation.connections.manage",
      fallbackPrivileges: ["automation.flows.manage", "admin.tasks.manage"],
      defaultSeverity: "p1",
      correlationKey: signal.correlationKey ?? (comp === "outside.connection" ? "outside.connection" : "data.sync"),
    };
  }

  // 7. Model providers (`ops-model-providers`)
  if (kind.startsWith("model.") || kind.startsWith("models.") || kind.startsWith("provider.") || kind.startsWith("budget.") || comp === "models") {
    return {
      component: "models",
      runbookSkill: "ops-model-providers",
      requiredPrivilege: signal.requiredPrivilege ?? "models.connections.manage",
      fallbackPrivileges: ["models.budget.manage", "admin.settings.manage"],
      defaultSeverity: "p1",
      correlationKey: signal.correlationKey ?? "models",
    };
  }

  // 8. Sign-in anomalies (`ops-sign-in-anomalies`)
  if (
    kind.startsWith("signin.") || kind.startsWith("sign_in.") || kind.startsWith("auth.")
    || kind.startsWith("saml.") || kind.startsWith("sso.") || kind.startsWith("brute_force")
    || kind.startsWith("security.") || kind.startsWith("admin_privilege")
    || comp === "identity.signin" || comp === "security"
  ) {
    return {
      component: "identity.signin",
      runbookSkill: "ops-sign-in-anomalies",
      requiredPrivilege: signal.requiredPrivilege ?? "admin.security.manage",
      fallbackPrivileges: ["identity.sessions.manage"],
      defaultSeverity: "p0",
      correlationKey: signal.correlationKey ?? "identity.signin",
    };
  }

  // 9. Collaboration (`ops-collaboration`)
  if (kind.startsWith("collaboration.") || kind.startsWith("collab.") || kind.startsWith("websocket.") || kind.startsWith("office.") || comp === "collaboration") {
    return {
      component: "collaboration",
      runbookSkill: "ops-collaboration",
      requiredPrivilege: signal.requiredPrivilege ?? "workspace.services.manage",
      fallbackPrivileges: ["admin.tasks.manage", "admin.settings.manage"],
      defaultSeverity: "p1",
      correlationKey: signal.correlationKey ?? "collaboration",
    };
  }

  // 10. Upgrades (`ops-upgrades`)
  if (kind.startsWith("upgrade.") || kind.startsWith("migration.") || kind.startsWith("rollback.") || kind.startsWith("release.") || comp === "upgrades") {
    return {
      component: "upgrades",
      runbookSkill: "ops-upgrades",
      requiredPrivilege: signal.requiredPrivilege ?? "admin.setup.manage",
      fallbackPrivileges: ["workspace.services.manage", "admin.settings.manage"],
      defaultSeverity: "p1",
      correlationKey: signal.correlationKey ?? "upgrades",
    };
  }

  // Default fallback: queues/operations
  return {
    component: comp || "operations",
    runbookSkill: "ops-queues-and-workers",
    requiredPrivilege: signal.requiredPrivilege ?? "admin.tasks.manage",
    fallbackPrivileges: ["admin.security.manage", "admin.settings.manage"],
    defaultSeverity: "p2",
    correlationKey: signal.correlationKey ?? (comp || "operations"),
  };
}

export function severityRank(severity: IncidentSeverity): number {
  return severity === "p0" ? 0 : severity === "p1" ? 1 : 2;
}

export function higherSeverity(a: IncidentSeverity, b: IncidentSeverity): IncidentSeverity {
  return severityRank(a) <= severityRank(b) ? a : b;
}

const hasEvidence = (incident: Incident, pattern: RegExp) =>
  incident.evidence.some((e) => pattern.test(`${e.kind} ${e.title} ${e.summary}`));

export const runbookRegistry: Record<OpsRunbookSkillId, RunbookDescriptor> = {
  "ops-mail-delivery": {
    skillId: "ops-mail-delivery",
    component: "mail.delivery",
    requiredPrivilege: "mail.policy.manage",
    fallbackPrivileges: ["outbound.mail.manage", "admin.security.manage"],
    diagnose(incident, snapshot) {
      const hasBounce = hasEvidence(incident, /bounce|deferral|reject|5\d\d/i);
      const hasCert = hasEvidence(incident, /cert|tls|expir/i);
      const hasDns = hasEvidence(incident, /dns|dkim|spf|dmarc|mx/i);
      const expiringTls = (snapshot?.tls.certificates ?? []).filter((c) => c.expiresInSeconds <= 14 * 86_400);

      const readOnlyChecks: DiagnosisCheckResult[] = [
        {
          id: "mail.check.bounces",
          title: "Inspect outbound delivery and bounce telemetry",
          status: hasBounce ? "fail" : "pass",
          summary: hasBounce
            ? "Elevated mail bounce or deferral signals detected across recent outbound deliveries."
            : "No bounce spike present in incident evidence.",
        },
        {
          id: "mail.check.tls",
          title: "Inspect mail/transport TLS certificate expiry",
          status: hasCert || expiringTls.length > 0 ? "fail" : "pass",
          summary: hasCert || expiringTls.length > 0
            ? "TLS certificate serving mail transport is nearing expiration (< 14 days)."
            : "Active TLS certificates are outside the 14-day expiry window.",
          ...(expiringTls.length ? { detail: { certificates: expiringTls } } : {}),
        },
        {
          id: "mail.check.dns",
          title: "Verify domain DNS, SPF, DKIM, and DMARC records",
          status: hasDns ? "fail" : "pass",
          summary: hasDns
            ? "DNS / DKIM authentication record drift detected; receiving MTAs reject unauthenticated mail."
            : "No DNS or DKIM record change observed in evidence.",
        },
      ];

      const likelyCauses: string[] = [];
      if (hasDns) likelyCauses.push("Changed DNS/DKIM record caused receiving mail servers to fail authentication checks.");
      if (hasCert || expiringTls.length > 0) likelyCauses.push("Expiring mail TLS certificate is triggering STARTTLS handshake warnings or rejections.");
      if (hasBounce) likelyCauses.push("Outbound bounce rate spiked immediately following authentication/transport degradation.");
      if (!likelyCauses.length) likelyCauses.push("Outbound mail relay or domain verification requires inspection.");

      const proposedPlan: RemediationStepProposal[] = [
        {
          stepId: "mail.restore-dns-dkim",
          title: "Re-verify domain DNS/DKIM records and test outbound delivery",
          effectPreview: "Re-validates SPF/DKIM/DMARC records, refreshes outbound mail sender health, and runs a controlled delivery test without modifying mailbox contents.",
          capability: "outbound.message.test",
          requiresConfirmation: true,
          verifyCheck: "Confirm live DNS/DKIM verification passes and test delivery succeeds with 0 bounces.",
          fallbackNextStep: "Inspect mail gateway routing rules and temporarily switch to backup SMTP relay.",
        },
        {
          stepId: "mail.renew-tls-cert",
          title: "Rotate expiring TLS certificate for mail transport",
          effectPreview: "Triggers TLS certificate renewal for mail transport and reloads listener certificates without dropping queued mail.",
          requiresConfirmation: true,
          verifyCheck: "Confirm renewed TLS certificate validity exceeds 30 days and STARTTLS handshake succeeds.",
          fallbackNextStep: "Upload a replacement certificate manually in Admin › Account › HTTPS and device trust.",
        },
      ];
      return { readOnlyChecks, likelyCauses, proposedPlan };
    },
  },

  "ops-certificates": {
    skillId: "ops-certificates",
    component: "certificates",
    requiredPrivilege: "admin.security.manage",
    fallbackPrivileges: ["identity.transport.read"],
    diagnose(incident, snapshot) {
      const certs = snapshot?.tls.certificates ?? [];
      const expiring = certs.filter((c) => c.expiresInSeconds <= 14 * 86_400);
      const readOnlyChecks: DiagnosisCheckResult[] = [
        {
          id: "cert.check.expiry",
          title: "Inspect active HTTPS/LAN/gateway TLS certificate expiry",
          status: expiring.length > 0 || hasEvidence(incident, /expir|cert|tls/i) ? "fail" : "pass",
          summary: expiring.length > 0
            ? `${expiring.length} certificate(s) expire within 14 days.`
            : "Certificate expiry alert observed in correlated incident evidence.",
          detail: { certificates: certs },
        },
      ];
      return {
        readOnlyChecks,
        likelyCauses: ["Automated ACME renewal failed or manual TLS certificate is approaching expiry."],
        proposedPlan: [
          {
            stepId: "cert.renew",
            title: "Renew expiring TLS certificate and reload endpoint",
            effectPreview: "Refreshes the TLS certificate and reloads the HTTPS endpoint without restarting active database connections.",
            requiresConfirmation: true,
            verifyCheck: "Verify `admin.monitoring.health.get` reports certificate expiry > 30 days.",
            fallbackNextStep: "Check ACME challenge DNS/HTTP reachability and upload a manual certificate in Admin › Account › HTTPS and device trust.",
          },
        ],
      };
    },
  },

  "ops-backups": {
    skillId: "ops-backups",
    component: "backups",
    requiredPrivilege: "admin.retention.manage",
    fallbackPrivileges: ["admin.security.manage"],
    diagnose(incident) {
      const readOnlyChecks: DiagnosisCheckResult[] = [
        {
          id: "backup.check.last_run",
          title: "Inspect recent backup completion and restore verification status",
          status: hasEvidence(incident, /backup|stale|fail|restore/i) ? "fail" : "warn",
          summary: "Scheduled backup verification reported stale, missing, or failed backup artifacts.",
        },
      ];
      return {
        readOnlyChecks,
        likelyCauses: ["Backup storage destination unreachable, credentials expired, or disk space exhausted during dump."],
        proposedPlan: [
          {
            stepId: "backup.rerun-verify",
            title: "Trigger a verified backup run and check archive integrity",
            effectPreview: "Runs an immediate backup snapshot and validates its SHA-256 manifest without overwriting prior snapshots.",
            requiresConfirmation: true,
            verifyCheck: "Confirm the backup job completes cleanly and archive checksum verifies.",
            fallbackNextStep: "Inspect object storage credentials and free disk space on the backup target before re-running.",
          },
        ],
      };
    },
  },

  "ops-disk-and-storage": {
    skillId: "ops-disk-and-storage",
    component: "storage",
    requiredPrivilege: "admin.storage.manage",
    fallbackPrivileges: ["admin.settings.manage"],
    diagnose(incident, snapshot) {
      const disk = snapshot?.storage.disk;
      const ratio = disk?.usageRatio ?? 0;
      const readOnlyChecks: DiagnosisCheckResult[] = [
        {
          id: "storage.check.disk",
          title: "Check host disk capacity and storage pool usage",
          status: ratio >= 0.85 || hasEvidence(incident, /disk|full|storage|quota/i) ? "fail" : "pass",
          summary: disk
            ? `Disk usage is ${Math.round(ratio * 100)}% (${Math.round(disk.availableBytes / (1024 ** 3))} GiB available).`
            : "Disk pressure or exhaustion prediction flagged in incident evidence.",
          ...(disk ? { detail: { disk } } : {}),
        },
      ];
      return {
        readOnlyChecks,
        likelyCauses: ["Rapid blob/export/recording growth or expired trash/worktrees consuming storage pool capacity."],
        proposedPlan: [
          {
            stepId: "storage.reclaim-and-adjust",
            title: "Run cleanup of expired exports/trash and adjust storage limits",
            effectPreview: "Purges expired temporary export archives outside legal holds and tightens per-user storage thresholds.",
            capability: "admin.storage.limits.set",
            requiresConfirmation: true,
            verifyCheck: "Confirm free disk capacity increases and projected days-to-full exceeds 60 days.",
            fallbackNextStep: "Expand the host volume or configure an S3-compatible object store (`WORKSPACE_STORAGE=s3`).",
          },
        ],
      };
    },
  },

  "ops-queues-and-workers": {
    skillId: "ops-queues-and-workers",
    component: "queues",
    requiredPrivilege: "admin.tasks.manage",
    fallbackPrivileges: ["admin.events.read", "admin.security.manage"],
    diagnose(incident, snapshot) {
      const queues = snapshot?.queues;
      const outbox = snapshot?.outbox;
      const hasBacklog = (queues?.totalFailed ?? 0) > 0 || (queues?.totalQueued ?? 0) > 100 || (outbox?.lagSeconds ?? 0) > 60;
      const readOnlyChecks: DiagnosisCheckResult[] = [
        {
          id: "queues.check.depth",
          title: "Inspect background task queue depth, retries, and outbox lag",
          status: hasBacklog || hasEvidence(incident, /queue|worker|outbox|task|lag/i) ? "fail" : "pass",
          summary: queues
            ? `Queues: ${queues.totalQueued} queued, ${queues.totalRetrying} retrying, ${queues.totalFailed} failed; outbox lag ${outbox?.lagSeconds ?? 0}s.`
            : "Queue backlog or worker failure reported in incident evidence.",
          ...(queues ? { detail: { queues, outbox } } : {}),
        },
      ];
      return {
        readOnlyChecks,
        likelyCauses: ["Worker process stalled/held, downstream dependency breaker opened, or poison tasks accumulating."],
        proposedPlan: [
          {
            stepId: "queues.retry-stalled",
            title: "Retry failed recoverable tasks and cancel stuck poison jobs",
            effectPreview: "Re-queues failed recoverable tasks with backoff and isolates repeatedly failing tasks without losing outbox events.",
            capability: "admin.task.retry",
            requiresConfirmation: true,
            verifyCheck: "Confirm queue depth drains and outbox lag drops below 10 seconds.",
            fallbackNextStep: "Check worker process health, restart worker service, or inspect database pool saturation.",
          },
        ],
      };
    },
  },

  "ops-data-sync": {
    skillId: "ops-data-sync",
    component: "data.sync",
    requiredPrivilege: "automation.connections.manage",
    fallbackPrivileges: ["automation.flows.manage", "admin.tasks.manage"],
    diagnose(incident) {
      const readOnlyChecks: DiagnosisCheckResult[] = [
        {
          id: "datasync.check.errors",
          title: "Inspect failed flows, data sync connections, and schema drift",
          status: hasEvidence(incident, /sync|flow|import|schema|drift/i) ? "fail" : "warn",
          summary: "Data sync or import failures detected in recent runs.",
        },
      ];
      return {
        readOnlyChecks,
        likelyCauses: ["Upstream schema changed, external connection credentials expired, or rate limit exceeded."],
        proposedPlan: [
          {
            stepId: "datasync.pause-and-retest",
            title: "Test failing data connection and pause broken flow runs",
            effectPreview: "Pauses failing automated sync runs to prevent error storms and tests connection health without deleting synced records.",
            capability: "automation.admin.flow.pause",
            requiresConfirmation: true,
            verifyCheck: "Confirm connection test passes and sync freshness updates cleanly.",
            fallbackNextStep: "Rotate the external connection credential in Admin › Apps › Data sync and acknowledge schema drift.",
          },
        ],
      };
    },
  },

  "ops-outside-connections": {
    skillId: "ops-outside-connections",
    component: "outside.connection",
    requiredPrivilege: "automation.connections.manage",
    fallbackPrivileges: ["automation.flows.manage", "admin.incidents.manage"],
    diagnose(incident) {
      const latestDetails = incident.evidence.at(-1)?.details ?? {};
      const connectionId = typeof latestDetails.connectionId === "string" ? latestDetails.connectionId : undefined;
      const connectionName = typeof latestDetails.connectionName === "string" ? latestDetails.connectionName : connectionId ?? "outside connection";
      const credentialIssue = typeof latestDetails.credentialIssueKind === "string" && latestDetails.credentialIssueKind !== "none"
        ? latestDetails.credentialIssueKind
        : undefined;
      const outsideContact = latestDetails.outsideContact as { name?: string; email?: string; note?: string } | undefined;
      const heldRunsCount = typeof latestDetails.heldRunsCount === "number" ? latestDetails.heldRunsCount : undefined;

      const readOnlyChecks: DiagnosisCheckResult[] = [
        {
          id: "outside.check.breaker",
          title: `Inspect circuit breaker and rolling health for ${connectionName}`,
          status: hasEvidence(incident, /breaker|open|5\d\d|timeout|unreachable|error/i) ? "fail" : "warn",
          summary: `Circuit breaker isolated ${connectionName} to protect workspace flows${heldRunsCount !== undefined ? ` (${heldRunsCount} run(s) held)` : ""}.`,
          detail: {
            ...(connectionId ? { connectionId } : {}),
            ...(heldRunsCount !== undefined ? { heldRunsCount } : {}),
            ...(outsideContact ? { outsideContact, autoEmailDisabled: true } : {}),
          },
        },
        {
          id: "outside.check.credentials",
          title: "Check credential, callback, and sync-lag indicators",
          status: credentialIssue || hasEvidence(incident, /credential|refused_signin|oauth_refresh_error|aging_key|overdue|lag/i) ? "fail" : "pass",
          summary: credentialIssue
            ? `Credential issue detected (${credentialIssue}); steward must refresh credentials in Admin (never request outside admin credentials).`
            : "No active credential rejection recorded; issue appears transport or upstream-service related.",
        },
      ];

      const likelyCauses: string[] = [];
      if (credentialIssue) {
        likelyCauses.push(`Outside connection credential issue (${credentialIssue}) is causing repeated failures.`);
      } else {
        likelyCauses.push(`Outside endpoint for ${connectionName} returned consecutive errors exceeding the circuit breaker threshold.`);
      }
      if (outsideContact?.name || outsideContact?.email) {
        likelyCauses.push(
          `Display-only outside contact on file: ${[outsideContact.name, outsideContact.email].filter(Boolean).join(" · ")} (manual steward outreach only; never auto-emailed).`,
        );
      }

      const proposedPlan: RemediationStepProposal[] = [
        {
          stepId: "outside-connections.probe-and-recover",
          title: `Probe ${connectionName} and resume held runs if recovered`,
          effectPreview: "Transitions the connection breaker to half-open, sends a single read-only probe, and if healthy closes the breaker and resumes held flow runs. Never repairs outside systems or emails outside contacts.",
          capability: "automation.health.probe",
          requiresConfirmation: true,
          verifyCheck: "Confirm automation.health.get reports breakerState === 'closed' and held runs have resumed.",
          fallbackNextStep: "Keep the circuit breaker open to isolate failing calls and notify the declared steward to coordinate manually with the outside contact (never auto-email or request outside admin credentials).",
        },
      ];
      return { readOnlyChecks, likelyCauses, proposedPlan };
    },
  },

  "ops-model-providers": {
    skillId: "ops-model-providers",
    component: "models",
    requiredPrivilege: "models.connections.manage",
    fallbackPrivileges: ["models.budget.manage", "admin.settings.manage"],
    diagnose(incident) {
      const readOnlyChecks: DiagnosisCheckResult[] = [
        {
          id: "models.check.providers",
          title: "Inspect model provider availability, error rates, and budget spend",
          status: hasEvidence(incident, /model|provider|budget|latency|rate_limit/i) ? "fail" : "warn",
          summary: "Model provider errors, elevated latency, or monthly budget threshold crossed.",
        },
      ];
      return {
        readOnlyChecks,
        likelyCauses: ["Upstream model API outage/rate limiting, revoked API key, or organization monthly spend nearing cap."],
        proposedPlan: [
          {
            stepId: "models.switch-fallback",
            title: "Test provider connection and route affected role to fallback model",
            effectPreview: "Tests the failing provider connection and updates the affected role binding to its configured fallback model.",
            capability: "models.connection.test",
            requiresConfirmation: true,
            verifyCheck: "Confirm `models.connection.test` succeeds and Copilot/AI calls complete without provider errors.",
            fallbackNextStep: "Enable rules-only degradation notice or adjust monthly budget limits in Admin › Apps › AI models.",
          },
        ],
      };
    },
  },

  "ops-sign-in-anomalies": {
    skillId: "ops-sign-in-anomalies",
    component: "identity.signin",
    requiredPrivilege: "admin.security.manage",
    fallbackPrivileges: ["identity.sessions.manage"],
    diagnose(incident) {
      const readOnlyChecks: DiagnosisCheckResult[] = [
        {
          id: "signin.check.audit",
          title: "Inspect failed sign-in bursts, SAML errors, and active sessions",
          status: hasEvidence(incident, /signin|sign_in|brute|saml|sso|auth|privilege/i) ? "fail" : "warn",
          summary: "Anomalous authentication failures, SSO rejections, or sensitive privilege escalations observed.",
        },
      ];
      return {
        readOnlyChecks,
        likelyCauses: ["Credential-stuffing attack, expired SAML IdP certificate, or compromised active session."],
        proposedPlan: [
          {
            stepId: "signin.revoke-sessions-enforce-mfa",
            title: "Revoke suspicious sessions and enforce 2-Step Verification",
            effectPreview: "Signs out targeted sessions immediately and hardens sign-in policy without deleting user accounts.",
            capability: "admin.setting.change",
            requiresConfirmation: true,
            verifyCheck: "Confirm failed sign-in rate subsides and affected accounts have no unauthorized active sessions.",
            fallbackNextStep: "Activate organization-wide Emergency Stop if active compromise is suspected and rotate SSO signing keys.",
          },
        ],
      };
    },
  },

  "ops-collaboration": {
    skillId: "ops-collaboration",
    component: "collaboration",
    requiredPrivilege: "workspace.services.manage",
    fallbackPrivileges: ["admin.tasks.manage", "admin.settings.manage"],
    diagnose(incident, snapshot) {
      const sessions = snapshot?.sessions;
      const readOnlyChecks: DiagnosisCheckResult[] = [
        {
          id: "collab.check.sessions",
          title: "Inspect live collaboration WebSocket rooms and database readiness",
          status: snapshot?.database.state === "down" || hasEvidence(incident, /collab|websocket|room|disconnect/i) ? "fail" : "pass",
          summary: sessions
            ? `Active collaboration rooms: ${sessions.collaborationRooms}, participants: ${sessions.collaborationParticipants}, live sockets: ${sessions.websockets.live}.`
            : "Collaboration session degradation reported in incident evidence.",
          ...(sessions ? { detail: { sessions } } : {}),
        },
      ];
      return {
        readOnlyChecks,
        likelyCauses: ["Collaboration service restart, database pool contention, or proxy WebSocket idle timeout."],
        proposedPlan: [
          {
            stepId: "collab.verify-and-drain",
            title: "Verify collaboration database connectivity and flush pending document saves",
            effectPreview: "Checks collaboration storage health and ensures unsaved editor sessions reconnect cleanly without data loss.",
            requiresConfirmation: true,
            verifyCheck: "Confirm collaboration readiness passes and document edits persist across clients.",
            fallbackNextStep: "Inspect reverse proxy WebSocket timeout settings and restart the `apps/collab` process.",
          },
        ],
      };
    },
  },

  "ops-upgrades": {
    skillId: "ops-upgrades",
    component: "upgrades",
    requiredPrivilege: "admin.setup.manage",
    fallbackPrivileges: ["workspace.services.manage", "admin.settings.manage"],
    diagnose(incident, snapshot) {
      const readOnlyChecks: DiagnosisCheckResult[] = [
        {
          id: "upgrades.check.health",
          title: "Inspect deployment readiness, version, and restore hold state",
          status: snapshot && !snapshot.ready || hasEvidence(incident, /upgrade|migration|rollback|hold/i) ? "fail" : "warn",
          summary: snapshot
            ? `Running version ${snapshot.version}; status=${snapshot.status}, worker=${snapshot.worker.state}.`
            : "Upgrade or migration issue flagged in incident evidence.",
        },
      ];
      return {
        readOnlyChecks,
        likelyCauses: ["Post-upgrade migration check failed, worker held after restore, or version mismatch across cluster nodes."],
        proposedPlan: [
          {
            stepId: "upgrades.verify-or-rollback",
            title: "Verify cluster node versions and release restore hold if healthy",
            effectPreview: "Validates schema integrity across nodes and releases post-restore hold once all readiness checks pass.",
            requiresConfirmation: true,
            verifyCheck: "Confirm `/workspace-api/health/ready` returns 200 and all cluster nodes match version.",
            fallbackNextStep: "Follow BP44 rollback procedure to restore the pre-upgrade verified backup snapshot.",
          },
        ],
      };
    },
  },
};
