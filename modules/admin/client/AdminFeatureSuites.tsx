import { useCallback, useEffect, useState } from "react";
import {
  FEATURE_SUITE_CAPABILITIES,
  FEATURE_SUITE_GROUPS,
  type FeatureSuiteGroup,
  type FeatureSuiteId,
  type ResolvedFeatureSuite,
  type ResolvedFeatureSuitesState,
} from "@open-workspace/core/feature-suites";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { refreshSession } from "@open-workspace/client-core/account";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Lock } from "@open-workspace/client-core/ui/icons";
import "./feature-suites.css";

/*
 * Admin › Account › Feature suites (`#/admin/p/workspace.featureSuites`, BP93):
 * Progressive workspace capability control across the 8 canonical Feature Suites.
 * Toggling a suite immediately persists to `workspace_feature_suites`, refreshes the
 * cached browser session (so Admin nav, Launcher, and Decisions UI update live), and
 * surfaces dependency cascades and model-free P.3 auto-hide badges.
 */

export default function AdminFeatureSuites(_props: AdminPageProps) {
  const t = useT();
  const [state, setState] = useState<ResolvedFeatureSuitesState>();
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<FeatureSuiteId | undefined>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await callCapability<ResolvedFeatureSuitesState>(FEATURE_SUITE_CAPABILITIES.list, {});
      setState(res);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const suiteLabel = useCallback(
    (suiteId: FeatureSuiteId, fallback?: string) => {
      const key = `admin.featureSuites.suite.${suiteId}.name`;
      const translated = t(key);
      return translated === key ? (fallback ?? suiteId) : translated;
    },
    [t],
  );

  const suiteSummary = useCallback(
    (suite: ResolvedFeatureSuite) => {
      const key = `admin.featureSuites.suite.${suite.id}.summary`;
      const translated = t(key);
      return translated === key ? suite.summary : translated;
    },
    [t],
  );

  const suiteInclude = useCallback(
    (suiteId: FeatureSuiteId, index: number, fallback: string) => {
      const key = `admin.featureSuites.suite.${suiteId}.include.${index}`;
      const translated = t(key);
      return translated === key ? fallback : translated;
    },
    [t],
  );

  async function handleToggle(suite: ResolvedFeatureSuite, nextEnabled: boolean) {
    if (suite.locked || busyId) return;
    setBusyId(suite.id);
    setError("");
    setNotice("");
    try {
      const updated = await callCapability<ResolvedFeatureSuitesState>(FEATURE_SUITE_CAPABILITIES.set, {
        suiteId: suite.id,
        enabled: nextEnabled,
      });
      setState(updated);
      await refreshSession();
      const cascaded = (updated.changedSuites ?? []).filter((id) => id !== suite.id);
      if (cascaded.length > 0) {
        const names = cascaded
          .map((id) => suiteLabel(id, updated.suites.find((s) => s.id === id)?.name))
          .join(", ");
        setNotice(
          nextEnabled
            ? t("admin.featureSuites.noticeEnabledCascade", { suite: suiteLabel(suite.id, suite.name), others: names })
            : t("admin.featureSuites.noticeDisabledCascade", { suite: suiteLabel(suite.id, suite.name), others: names }),
        );
      } else {
        setNotice(
          nextEnabled
            ? t("admin.featureSuites.noticeEnabled", { suite: suiteLabel(suite.id, suite.name) })
            : t("admin.featureSuites.noticeDisabled", { suite: suiteLabel(suite.id, suite.name) }),
        );
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusyId(undefined);
    }
  }

  const byGroup = (group: FeatureSuiteGroup) =>
    (state?.suites ?? []).filter((suite) => suite.group === group);

  return (
    <div className="fs-page" data-testid="admin-feature-suites-page">
      <header className="fs-header">
        <h1>{t("admin.featureSuites.title")}</h1>
        <p className="ad-lead">{t("admin.featureSuites.lead")}</p>
      </header>

      {state && !state.modelsConfigured && (
        <div className="fs-banner" role="status" data-testid="feature-suites-no-model-banner">
          <span>
            <AgentEntryMark size={16}/>{" "}
            {t("admin.featureSuites.noModelBanner")}
          </span>
          <a className="ad-button" href="#/admin/p/models.ai/connections">
            {t("admin.noModelPage.action")}
          </a>
        </div>
      )}

      {notice && (
        <p className="ad-message" role="status" data-testid="feature-suites-notice">
          {notice}
        </p>
      )}
      {error && (
        <p className="ad-error" role="alert" data-testid="feature-suites-error">
          {error}
        </p>
      )}
      {loading && !state && (
        <LoadingBar label={t("admin.loading")}/>
      )}

      {state && FEATURE_SUITE_GROUPS.map((group) => {
        const items = byGroup(group);
        if (items.length === 0) return null;
        return (
          <section key={group} className="fs-group" data-testid={`feature-suites-group-${group}`}>
            <h2 className="fs-group-title">{t(`admin.featureSuites.group.${group}`)}</h2>
            <div className="fs-grid">
              {items.map((suite) => {
                const hiddenByNoModel = suite.requiresModel && !state.modelsConfigured;
                return (
                  <article
                    key={suite.id}
                    className={`fs-card ${suite.enabled ? "is-enabled" : ""} ${hiddenByNoModel ? "is-hidden-no-model" : ""}`}
                    data-testid={`feature-suite-card-${suite.id}`}
                    data-enabled={suite.enabled ? "true" : "false"}
                    data-visible={suite.effectiveVisible ? "true" : "false"}
                  >
                    <div className="fs-card-top">
                      <div className="fs-card-title-wrap">
                        <h3 className="fs-card-title">{suiteLabel(suite.id, suite.name)}</h3>
                        <span className="fs-card-id">{suite.id}</span>
                      </div>
                      <label className={`fs-switch ${suite.locked ? "is-locked" : ""}`}>
                        <input
                          type="checkbox"
                          role="switch"
                          data-testid={`feature-suite-toggle-${suite.id}`}
                          aria-label={t("admin.featureSuites.toggleLabel", { suite: suiteLabel(suite.id, suite.name) })}
                          checked={suite.enabled}
                          disabled={suite.locked || busyId !== undefined}
                          onChange={(event) => void handleToggle(suite, event.target.checked)}
                        />
                        <span>{suite.enabled ? t("admin.on") : t("admin.off")}</span>
                      </label>
                    </div>

                    <p className="fs-summary">{suiteSummary(suite)}</p>

                    <div className="fs-badges">
                      {suite.locked && (
                        <span className="fs-badge fs-badge-locked" data-testid={`feature-suite-locked-${suite.id}`}>
                          <Lock size={14} aria-hidden />
                          {t("admin.featureSuites.badgeLocked")}
                        </span>
                      )}
                      {suite.requires.map((req) => (
                        <span key={req} className="fs-badge fs-badge-requires" data-testid={`feature-suite-requires-${suite.id}-${req}`}>
                          {t("admin.featureSuites.badgeRequires", {
                            suite: suiteLabel(req, state.suites.find((s) => s.id === req)?.name),
                          })}
                        </span>
                      ))}
                      {hiddenByNoModel && (
                        <span className="fs-badge fs-badge-model" data-testid={`feature-suite-requires-model-${suite.id}`}>
                          <AgentEntryMark size={14}/>
                          {t("admin.featureSuites.badgeRequiresModel")}
                        </span>
                      )}
                      {suite.effectiveVisible && !suite.locked && (
                        <span className="fs-badge fs-badge-active">
                          {t("admin.featureSuites.badgeActive")}
                        </span>
                      )}
                    </div>

                    <ul className="fs-includes">
                      {suite.includes.map((bullet, idx) => (
                        <li key={idx}>{suiteInclude(suite.id, idx, bullet)}</li>
                      ))}
                    </ul>
                  </article>
                );
              })}
            </div>
          </section>
        );
      })}
    </div>
  );
}
