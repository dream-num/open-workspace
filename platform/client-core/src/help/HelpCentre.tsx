import { useEffect, useMemo, useState, type ComponentType } from "react";
import { administers } from "@open-workspace/core/organization";
import { AgentEntryMark } from "../AgentEntryMark";
import { useSession } from "../account";
import { openFeedbackDialog } from "../feedback/trigger";
import { useLocale, useT } from "../i18n";
import { chooseInterfaceLocale, interfaceLocales } from "../localization";
import {
  ArrowLeft,
  Bell,
  BookOpen,
  ChevronRight,
  CircleHelp,
  Compass,
  ListChecks,
  MessageSquarePlus,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Workflow,
  X,
} from "../ui/icons";
import "./help.css";

/*
 * Localized In-Product Help Centre & First-Run Guides (`#/help`, BP82; RD.4, RDY-BP-004).
 *
 * Leads with Open Workspace's own concepts in plain, jargon-free wording (EN + zh-CN 1:1 parity),
 * includes instant client-side search, audience filtering (All / Members / Administrators), and
 * non-blocking interactive Member First Sign-In & Administrator First Set-Up checklists.
 */

type AudienceFilter = "all" | "member" | "admin";

interface ConceptGuide {
  id: string;
  audience: "member" | "admin" | "both";
  icon: ComponentType<{ size: number }>;
  href: string;
}

const CONCEPT_GUIDES: readonly ConceptGuide[] = [
  { id: "decisions", audience: "both", icon: Compass, href: "#/decisions" },
  { id: "secretary", audience: "member", icon: AgentEntryMark, href: "#/copilot" },
  { id: "pendingChanges", audience: "both", icon: ShieldCheck, href: "#/approvals" },
  { id: "attention", audience: "member", icon: Bell, href: "#/notifications/settings" },
  { id: "flows", audience: "both", icon: Workflow, href: "#/flows" },
  { id: "featureSuites", audience: "admin", icon: SlidersHorizontal, href: "#/admin/p/workspace.featureSuites" },
];

interface ChecklistStep {
  id: string;
  href?: string;
  action?: "feedback";
}

const MEMBER_STEPS: readonly ChecklistStep[] = [
  { id: "drive", href: "#/files" },
  { id: "attention", href: "#/notifications/settings" },
  { id: "decision", href: "#/decisions" },
  { id: "personalize", href: "#/onboarding" },
  { id: "feedback", action: "feedback" },
];

const ADMIN_STEPS: readonly ChecklistStep[] = [
  { id: "suites", href: "#/admin/p/workspace.featureSuites" },
  { id: "models", href: "#/admin/p/models.ai" },
  { id: "people", href: "#/admin/p/organization.users" },
  { id: "connections", href: "#/admin/p/console.developers" },
  { id: "trial", href: "#/setup" },
];

function loadChecked(storageKey: string): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, boolean>;
    }
  } catch { /* ignore storage restrictions */ }
  return {};
}

function saveChecked(storageKey: string, value: Record<string, boolean>) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(value));
  } catch { /* ignore storage restrictions */ }
}

export default function HelpCentre({ route }: { route?: string }) {
  const t = useT();
  const locale = useLocale();
  const who = useSession();
  const principal = who?.principal;
  const isAdmin = Boolean(
    principal?.scopes.includes("admin")
    || administers(principal?.workspace?.role),
  );
  const modelsConfigured = Boolean(who?.modelsConfigured);

  const storageKey = `ow.help.checklist.${principal?.workspace?.id ?? "default"}.${principal?.user?.id ?? "local"}`;
  const [checked, setChecked] = useState<Record<string, boolean>>(() => loadChecked(storageKey));
  const [query, setQuery] = useState("");
  const [audience, setAudience] = useState<AudienceFilter>("all");

  useEffect(() => {
    setChecked(loadChecked(storageKey));
  }, [storageKey]);

  // If opened via `#/help?tab=guides`, scroll smoothly to the interactive guides section.
  useEffect(() => {
    if (route && route.includes("tab=guides")) {
      const target = document.getElementById("help-getting-started");
      target?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    }
  }, [route]);

  const toggleStep = (stepKey: string) => {
    setChecked((prev) => {
      const next = { ...prev, [stepKey]: !prev[stepKey] };
      saveChecked(storageKey, next);
      return next;
    });
  };

  const normalizedQuery = query.trim().toLowerCase();

  const filteredConcepts = useMemo(() => {
    return CONCEPT_GUIDES.filter((guide) => {
      if (audience === "member" && guide.audience === "admin") return false;
      if (audience === "admin" && guide.audience === "member") return false;
      if (!normalizedQuery) return true;
      const haystack = [
        t(`workspace.help.concept.${guide.id}.title`),
        t(`workspace.help.concept.${guide.id}.summary`),
        t(`workspace.help.concept.${guide.id}.bullet.0`),
        t(`workspace.help.concept.${guide.id}.bullet.1`),
        t(`workspace.help.concept.${guide.id}.keywords`),
      ].join(" ").toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [audience, normalizedQuery, t]);

  const otherLocale = interfaceLocales().find((choice) => choice !== locale);
  const memberDone = MEMBER_STEPS.filter((step) => checked[`member:${step.id}`]).length;
  const adminDone = ADMIN_STEPS.filter((step) => checked[`admin:${step.id}`]).length;

  const showMemberGuide = audience !== "admin";
  const showAdminGuide = isAdmin && audience !== "member";

  return (
    <div className="ow-help-page" data-testid="help-centre-page">
      <header className="ow-help-topbar">
        <div className="ow-help-topbar-left">
          <a className="ow-help-back" href="#/files">
            <ArrowLeft size={18} className="ow-mirror"/>
            <span>{t("workspace.account.backToWorkspace")}</span>
          </a>
          <span className="ow-help-brand">
            <CircleHelp size={24}/>
            <span>{t("workspace.help.title")}</span>
          </span>
        </div>
        <div className="ow-help-topbar-actions">
          {otherLocale && (
            <button
              type="button"
              className="ow-help-action-btn"
              onClick={() => chooseInterfaceLocale(otherLocale)}
              data-testid="help-language-switch"
            >
              {otherLocale === "en-US" ? "EN" : "中文"}
            </button>
          )}
          <button
            type="button"
            className="ow-help-action-btn"
            onClick={() => openFeedbackDialog("#/help")}
            data-testid="help-send-feedback-btn"
          >
            <MessageSquarePlus size={16}/>
            <span>{t("workspace.productFeedback.menuEntry")}</span>
          </button>
        </div>
      </header>

      <main className="ow-help-main">
        <section className="ow-help-hero">
          <h1>{t("workspace.help.heroTitle")}</h1>
          <p>{t("workspace.help.heroLead")}</p>
          {!modelsConfigured && (
            <p className="ow-help-audience-badge" style={{ width: "fit-content" }} data-testid="help-model-free-note">
              {t("workspace.help.modelFreeNote")}
            </p>
          )}
          <div className="ow-help-controls">
            <div className="ow-help-search" role="search">
              <Search size={18}/>
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("workspace.help.searchPlaceholder")}
                aria-label={t("workspace.help.searchPlaceholder")}
                data-testid="help-search-input"
              />
              {query && (
                <button
                  type="button"
                  style={{ border: 0, background: "transparent", cursor: "pointer", display: "inline-flex", color: "inherit" }}
                  aria-label={t("workspace.clearSearch")}
                  onClick={() => setQuery("")}
                >
                  <X size={16}/>
                </button>
              )}
            </div>
            <div className="ow-help-filters" role="group" aria-label={t("workspace.help.filterLabel")}>
              {(["all", "member", "admin"] as const).map((filter) => (
                <button
                  key={filter}
                  type="button"
                  className={`ow-help-chip ${audience === filter ? "active" : ""}`}
                  aria-pressed={audience === filter}
                  onClick={() => setAudience(filter)}
                  data-testid={`help-filter-${filter}`}
                >
                  {t(`workspace.help.filter.${filter}`)}
                </button>
              ))}
            </div>
          </div>
        </section>

        <section className="ow-help-section" aria-label={t("workspace.help.conceptsHeading")}>
          <div className="ow-help-section-head">
            <div>
              <h2>
                <BookOpen size={20} style={{ verticalAlign: "-3px", marginInlineEnd: "8px" }}/>
                {t("workspace.help.conceptsHeading")}
              </h2>
              <p>{t("workspace.help.conceptsLead")}</p>
            </div>
          </div>

          {filteredConcepts.length === 0 ? (
            <div className="ow-help-empty" data-testid="help-empty-search">
              {t("workspace.help.noResults", { query })}
            </div>
          ) : (
            <div className="ow-help-cards">
              {filteredConcepts.map((guide) => {
                const Icon = guide.icon;
                const href = guide.id === "secretary" && !modelsConfigured ? "#/files" : guide.href;
                return (
                  <article key={guide.id} className="ow-help-card" data-testid={`help-concept-${guide.id}`}>
                    <div className="ow-help-card-head">
                      <span className="ow-help-card-icon" aria-hidden="true">
                        <Icon size={20}/>
                      </span>
                      <span className="ow-help-audience-badge">
                        {t(`workspace.help.audience.${guide.audience}`)}
                      </span>
                    </div>
                    <h3>{t(`workspace.help.concept.${guide.id}.title`)}</h3>
                    <p>{t(`workspace.help.concept.${guide.id}.summary`)}</p>
                    <ul className="ow-help-bullets">
                      <li>{t(`workspace.help.concept.${guide.id}.bullet.0`)}</li>
                      <li>{t(`workspace.help.concept.${guide.id}.bullet.1`)}</li>
                    </ul>
                    <a className="ow-help-card-link" href={href}>
                      <span>{t(`workspace.help.concept.${guide.id}.action`)}</span>
                      <ChevronRight size={16} className="ow-mirror"/>
                    </a>
                  </article>
                );
              })}
            </div>
          )}
        </section>

        <section id="help-getting-started" className="ow-help-section" aria-label={t("workspace.help.guidesHeading")}>
          <div className="ow-help-section-head">
            <div>
              <h2>
                <ListChecks size={20} style={{ verticalAlign: "-3px", marginInlineEnd: "8px" }}/>
                {t("workspace.help.guidesHeading")}
              </h2>
              <p>{t("workspace.help.guidesLead")}</p>
            </div>
          </div>

          <div className="ow-help-guides-grid">
            {showMemberGuide && (
              <div className="ow-help-guide-card" data-testid="help-member-guide">
                <div className="ow-help-guide-head">
                  <h3>{t("workspace.help.memberGuide.title")}</h3>
                  <span className="ow-help-progress" data-testid="help-member-progress">
                    {t("workspace.setup.progress", { done: memberDone, total: MEMBER_STEPS.length })}
                  </span>
                </div>
                <p style={{ margin: 0, fontSize: "var(--ow-font-size-13)", color: "var(--ow-color-on-surface-variant)" }}>
                  {t("workspace.help.memberGuide.lead")}
                </p>
                <ul className="ow-help-checklist">
                  {MEMBER_STEPS.map((step) => {
                    const key = `member:${step.id}`;
                    const done = Boolean(checked[key]);
                    return (
                      <li key={step.id} className={`ow-help-step ${done ? "done" : ""}`}>
                        <label className="ow-help-step-check">
                          <input
                            type="checkbox"
                            checked={done}
                            onChange={() => toggleStep(key)}
                            data-testid={`help-member-step-${step.id}`}
                          />
                          <span className="ow-help-step-text">
                            <strong>{t(`workspace.help.memberGuide.step.${step.id}.title`)}</strong>
                            <span>{t(`workspace.help.memberGuide.step.${step.id}.desc`)}</span>
                          </span>
                        </label>
                        {step.action === "feedback" ? (
                          <button
                            type="button"
                            className="ow-help-step-action"
                            onClick={() => openFeedbackDialog("#/help")}
                          >
                            {t("workspace.help.open")}
                          </button>
                        ) : (
                          <a className="ow-help-step-action" href={step.href}>
                            {t("workspace.help.open")}
                          </a>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}

            {showAdminGuide && (
              <div className="ow-help-guide-card" data-testid="help-admin-guide">
                <div className="ow-help-guide-head">
                  <h3>{t("workspace.help.adminGuide.title")}</h3>
                  <span className="ow-help-progress" data-testid="help-admin-progress">
                    {t("workspace.setup.progress", { done: adminDone, total: ADMIN_STEPS.length })}
                  </span>
                </div>
                <p style={{ margin: 0, fontSize: "var(--ow-font-size-13)", color: "var(--ow-color-on-surface-variant)" }}>
                  {t("workspace.help.adminGuide.lead")}
                </p>
                <ul className="ow-help-checklist">
                  {ADMIN_STEPS.map((step) => {
                    const key = `admin:${step.id}`;
                    const done = Boolean(checked[key]);
                    return (
                      <li key={step.id} className={`ow-help-step ${done ? "done" : ""}`}>
                        <label className="ow-help-step-check">
                          <input
                            type="checkbox"
                            checked={done}
                            onChange={() => toggleStep(key)}
                            data-testid={`help-admin-step-${step.id}`}
                          />
                          <span className="ow-help-step-text">
                            <strong>{t(`workspace.help.adminGuide.step.${step.id}.title`)}</strong>
                            <span>{t(`workspace.help.adminGuide.step.${step.id}.desc`)}</span>
                          </span>
                        </label>
                        <a
                          className="ow-help-step-action"
                          href={step.href}
                          data-testid={`help-admin-link-${step.id}`}
                        >
                          {t("workspace.help.open")}
                        </a>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
