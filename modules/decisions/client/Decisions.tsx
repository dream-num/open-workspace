import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { FilePicker } from "@open-workspace/client-core/files/FilePicker";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useFeatureSuite, useModelsConfigured, useSession } from "@open-workspace/client-core/account";
import { useDecisionIdentity } from "@open-workspace/client-core/decision-identity";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { PageSurface } from "@open-workspace/client-core/frames/PageSurface";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useSidebarHeaderAction } from "@open-workspace/client-core/interface";
import { displayDate } from "@open-workspace/client-core/model";
import { errorText } from "@open-workspace/client-core/shell";
import { capability, provideSurface, providerId } from "@open-workspace/client-core/surface";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import {
  ArrowLeft,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheckBig,
  FileText,
  History,
  Info,
  Link as LinkIcon,
  ChartColumn,
  ListChecks,
  Lock,
  Pencil,
  Plus,
  RotateCw,
  ShieldCheck,
  Target,
  Trash2,
  X,
} from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { passageAnchorHref } from "@open-workspace/core/anchors";
import { FEATURE_SUITES } from "@open-workspace/core/feature-suites";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import {
  AWAITING_DECISION_STATES,
  DECIDED_STATES,
  type DecisionProjectCounts,
  DECISION_ACTION_KINDS,
  DECISION_MATERIAL_KINDS,
  DECISION_RESOURCE_TYPE,
  DECISION_REVERSIBILITIES,
  DECISION_SCOPES,
  DECISION_SOURCE_PATHS,
  DECISION_STATES,
  type DecisionActionKind,
  type DecisionMaterialKind,
  type DecisionOption,
  type DecisionRecord,
  type DecisionReversibility,
  type DecisionScope,
  type DecisionSourcePath,
  type DecisionState,
} from "@open-workspace/core/decisions";
import {
  decisionsApi,
  type DecisionProposalView,
  type MyInferredEvidenceEntry,
  type RecommendationLabelView,
} from "./api";
import { DecisionBriefPanel } from "./DecisionBriefPanel";
import { DecisionEvidencePanel } from "./DecisionEvidencePanel";
import { ExtractionProposalsBanner } from "./ExtractionProposalsBanner";
import { OutcomeLadderPanel } from "./OutcomeLadderPanel";
import { PrecedentSearchPanel } from "./PrecedentSearchPanel";
import { DecisionTimeBar } from "./DecisionTimeBar";
import { ContextCompletenessCard } from "./ContextCompletenessCard";
import { DecisionReviewPanel } from "./DecisionReviewPanel";
import { MyPoliciesView } from "./MyPoliciesView";
import { PolicyPinSection } from "./PolicyPinSection";
import { WhoDecidesBadge } from "./WhoDecidesBadge";
import { CreateGoalModal, GoalDashboard, GoalsListView } from "./GoalDashboard";
import { decisionBriefApi, type DecisionRationaleVersionView } from "./brief-api";
import {
  decisionAnchorHref,
  parseDecisionAnchorRoute,
  resolveDecisionPassageTarget,
  type DecisionAnchorTarget,
} from "./knowledge-navigation";
import "./decisions.css";

type NavSection = "all" | "goals" | "list" | "carrying-out" | "waiting" | "decided" | "proposals" | "my-inferred" | "precedents" | "policies";

interface ChatDraftPrefill {
  sourceKind: string;
  conversationId: string;
  messageId?: string;
  threadId?: string;
  title: string;
  question: string;
  participants: string[];
}

function parseRoute(route: string): {
  decisionId?: string;
  goalId?: string;
  policyId?: string;
  anchorTarget?: DecisionAnchorTarget;
  section?: NavSection;
  openNew: boolean;
  prefill?: ChatDraftPrefill;
} {
  const [rawPath, rawQuery] = route.split("?");
  const parts = rawPath.split("/").filter(Boolean);
  const params = new URLSearchParams(rawQuery ?? "");
  const openNew = params.get("new") === "1";

  let prefill: ChatDraftPrefill | undefined;
  const sourceKind = params.get("sourceKind") ?? "";
  const conversationId = params.get("conversationId") ?? "";
  if (openNew && sourceKind === "chat_thread" && conversationId) {
    prefill = {
      sourceKind,
      conversationId,
      messageId: params.get("messageId") || undefined,
      threadId: params.get("threadId") || undefined,
      title: params.get("title") || conversationId,
      question: params.get("question") || "",
      participants: (params.get("participants") || "").split(",").map((s) => s.trim()).filter(Boolean),
    };
  }

  if (parts[1] === "goals") {
    if (parts[2]) return { goalId: decodeURIComponent(parts[2]), section: "goals", openNew: false };
    return { section: "goals", openNew: false };
  }
  if (parts[1] === "waiting" || parts[1] === "decided" || parts[1] === "list" || parts[1] === "carrying-out") {
    return { section: parts[1], openNew, prefill };
  }
  if (parts[1] === "proposals") {
    return { section: "proposals", openNew, prefill };
  }
  if (parts[1] === "my-inferred") {
    return { section: "my-inferred", openNew: false };
  }
  if (parts[1] === "precedents") {
    return { section: "precedents", openNew: false };
  }
  if (parts[1] === "policies") {
    return { section: "policies", policyId: params.get("policy") || undefined, openNew: false };
  }
  const anchorTarget = parseDecisionAnchorRoute(route);
  if (anchorTarget) {
    return { decisionId: anchorTarget.decisionId, anchorTarget, openNew: false };
  }
  return { openNew, prefill };
}

function formatIso(iso: string | undefined, locale: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return displayDate(ms, locale, { dateStyle: "medium", timeStyle: "short" });
}

export default function Decisions(props: AppPageProps) {
  const principal = useSession()?.principal;
  return <DecisionsPage key={JSON.stringify([principal?.workspace?.id, principal?.user?.id])} {...props} />;
}

function DecisionsPage({ app, route }: AppPageProps) {
  const t = useT();
  const headerAction = useSidebarHeaderAction();
  const locale = useLocale();
  const session = useSession();
  const modelsConfigured = useModelsConfigured();
  const governanceEnabled = useFeatureSuite(FEATURE_SUITES.decisionsGovernance);
  const extractionEnabled = useFeatureSuite(FEATURE_SUITES.aiExtraction);
  const policiesEnabled = useFeatureSuite(FEATURE_SUITES.policies);
  const showInferredTab = governanceEnabled || extractionEnabled;
  const workspaceId = session?.principal?.workspace?.id ?? "default";
  const currentUserId = session?.principal?.user?.id;
  const decisionIdentity = useDecisionIdentity();
  const [goalModalOpen, setGoalModalOpen] = useState(false);

  const parsed = useMemo(() => parseRoute(route), [route]);
  let section = parsed.section ?? "all";
  if ((section === "my-inferred" && !showInferredTab) || (section === "policies" && !policiesEnabled)) section = "all";
  const routeParams = new URLSearchParams(route.split("?")[1]);
  const projectId = routeParams.get("project") ?? "";
  const from = routeParams.get("from");
  const parentSection = from === "waiting" || from === "decided" || from === "carrying-out" || from === "list" ? from : "all";
  const listSection = section === "all" || section === "list";
  const detailParams = new URLSearchParams();
  if (section !== "all") detailParams.set("from", section);
  if (projectId) detailParams.set("project", projectId);
  const detailSuffix = detailParams.size ? `?${detailParams}` : "";
  const sectionHref = (target: NavSection, project = projectId) => {
    const query = project && ["all", "list", "waiting", "decided", "carrying-out"].includes(target)
      ? `?project=${encodeURIComponent(project)}` : "";
    return `#/decisions${target === "all" ? "" : "/" + target}${query}`;
  };
  const [typeNames, setTypeNames] = useState<ReadonlyMap<string, string>>(new Map());
  useEffect(() => {
    let current = true;
    setTypeNames(new Map());
    void decisionsApi.types().then(({ types }) => {
      if (!current) return;
      const names = new Map<string, string>();
      for (const type of types) {
        names.set(type.id, type.name);
        names.set(type.slug, type.name);
      }
      setTypeNames(names);
    }, () => undefined);
    return () => { current = false; };
  }, [workspaceId, currentUserId, locale]);
  const [projects, setProjects] = useState<DecisionProjectCounts[]>();
  const [allProjectsOpen, setAllProjectsOpen] = useState(false);
  const namedProjects = (projects ?? []).filter((row) => row.projectId).sort((a, b) => b.waiting - a.waiting || b.total - a.total || a.projectId!.localeCompare(b.projectId!, locale));
  const [overviewError, setOverviewError] = useState("");
  const [nextCursor, setNextCursor] = useState<string>();
  const requestNumber = useRef(0);
  const [decisions, setDecisions] = useState<DecisionRecord[]>([]);
  const [proposals, setProposals] = useState<DecisionProposalView[]>([]);
  const [myInferred, setMyInferred] = useState<MyInferredEvidenceEntry[]>([]);
  const [myInferredCount, setMyInferredCount] = useState(0);
  const [proposalFilter, setProposalFilter] = useState<"pending" | "all">("pending");
  const [pendingProposalCount, setPendingProposalCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [statusMessage, setStatusMessage] = useState("");

  // Filters
  const [stateFilter, setStateFilter] = useState<"" | DecisionState>("");
  const [sourceFilter, setSourceFilter] = useState<"" | DecisionSourcePath>("");
  const [typeFilter, setTypeFilter] = useState("");
  const [deadlineFilter, setDeadlineFilter] = useState("");
  const [searchFilter, setSearchFilter] = useState("");

  useEffect(() => {
    setSearchFilter("");
    setTypeFilter("");
    setStateFilter("");
    setDeadlineFilter("");
    setSourceFilter("");
  }, [section, projectId]);

  // Quick New Decision dialog
  const [newOpen, setNewOpen] = useState(false);
  const [draftPrefill, setDraftPrefill] = useState<ChatDraftPrefill | undefined>();

  useEffect(() => {
    if (parsed.decisionId || section !== "all") return;
    let current = true;
    setOverviewError("");
    setProjects(undefined);
    void decisionsApi.overview().then((result) => {
      if (current) setProjects(result.projects);
    }, (failure) => { if (current) setOverviewError(errorText(failure)); });
    return () => { current = false; };
  }, [parsed.decisionId, section, workspaceId, currentUserId]);

  useEffect(() => {
    if (parsed.openNew) {
      setDraftPrefill(parsed.prefill);
      setNewOpen(true);
    }
  }, [parsed.openNew, parsed.prefill]);

  useEffect(() => {
    let active = true;
    if (section !== "proposals" || proposalFilter !== "pending") {
      void decisionsApi.listProposals({ status: "pending", limit: 100 }).then(({ proposals }) => {
        if (active) setPendingProposalCount(proposals.length);
      }, () => undefined);
    }
    if (showInferredTab && section !== "my-inferred") {
      void decisionsApi.myInferredEvidence(100).then(({ items }) => {
        if (active) setMyInferredCount(items.length);
      }, () => undefined);
    }
    return () => { active = false; };
  }, [section, proposalFilter, showInferredTab]);

  const loadList = useCallback(async (cursor?: string) => {
    const request = ++requestNumber.current;
    if (!cursor) {
      setNextCursor(undefined);
      setDecisions([]);
    }
    setLoading(true);
    setError("");
    try {
      if (section === "proposals") {
        const { proposals } = await decisionsApi.listProposals({
          ...(proposalFilter === "pending" ? { status: "pending" } : {}), limit: 100,
        });
        if (request !== requestNumber.current) return;
        setProposals(proposals);
        if (proposalFilter === "pending") setPendingProposalCount(proposals.length);
      } else if (section === "my-inferred" && showInferredTab) {
        const { items } = await decisionsApi.myInferredEvidence(100);
        if (request !== requestNumber.current) return;
        setMyInferred(items);
        setMyInferredCount(items.length);
      } else if (section === "precedents" || section === "policies") {
        // Dedicated panels manage their own queries and state.
      } else {
        const listRes = await decisionsApi.list({
          ...(section === "waiting" ? { role: "decider", states: [...AWAITING_DECISION_STATES] } : {}),
          ...(section === "decided" ? { states: [...DECIDED_STATES] } : {}),
          ...(section === "carrying-out" ? { state: "carrying_out" } : {}),
          ...(projectId ? { projectId } : {}),
          ...(cursor ? { cursor } : {}),
          ...(listSection && stateFilter ? { state: stateFilter } : {}),
          ...(sourceFilter ? { sourcePath: sourceFilter } : {}),
          ...(typeFilter.trim() ? { typeId: typeFilter.trim() } : {}),
          ...(deadlineFilter ? { deadlineBefore: `${deadlineFilter}T23:59:59.999Z` } : {}),
          ...(searchFilter.trim() ? { search: searchFilter.trim() } : {}),
          limit: 25,
        });
        if (request !== requestNumber.current) return;
        setNextCursor(listRes.nextCursor);
        setDecisions((previous) => cursor ? [...previous, ...listRes.decisions] : listRes.decisions);
      }
    } catch (failure) {
      if (request === requestNumber.current) setError(errorText(failure));
    } finally {
      if (request === requestNumber.current) setLoading(false);
    }
  }, [section, projectId, listSection, proposalFilter, stateFilter, sourceFilter, typeFilter, deadlineFilter, searchFilter, showInferredTab]);

  useEffect(() => {
    if (!parsed.decisionId) {
      void loadList();
    }
    return () => { requestNumber.current++; };
  }, [parsed.decisionId, loadList]);

  async function handleConfirmProposal(proposal: DecisionProposalView) {
    setError("");
    setStatusMessage("");
    try {
      const result = await decisionsApi.confirmProposal({ id: proposal.id });
      setStatusMessage(t("decisions.proposals.confirmedNotice"));
      location.hash = `#/decisions/${encodeURIComponent(result.decision.id)}`;
    } catch (failure) {
      setError(errorText(failure));
    }
  }

  async function handleDeclineProposal(proposal: DecisionProposalView) {
    setError("");
    setStatusMessage("");
    try {
      await decisionsApi.declineProposal({ id: proposal.id });
      setStatusMessage(t("decisions.proposals.declinedNotice"));
      await loadList();
    } catch (failure) {
      setError(errorText(failure));
    }
  }

  function closeNewDialog() {
    setNewOpen(false);
    setDraftPrefill(undefined);
    if (parsed.openNew) {
      location.hash = sectionHref(section);
    }
  }

  const modelNotice = (
    <div className="dc-no-model-notice" role="status" data-testid="decisions-no-model-notice">
      <Info size={18} aria-hidden />
      <p>{t("decisions.noModel.notice")}</p>
      <span className="dc-no-model-links">
        <a href="#/admin/p/models.ai">{t("decisions.noModel.configureModels")}</a>
        <a href="#/connect">{t("decisions.noModel.connectMcp")}</a>
      </span>
    </div>
  );

  const openNewDecision = () => {
    setDraftPrefill(undefined);
    setNewOpen(true);
  };
  return (
    <PageSurface
      mode="workspace"
      app={app}
      className="ph dc-page"
      chrome={{ bodyClassName: "dc-layout" }}
      sidebarAction={headerAction ? (
        <IconButton icon={Plus} size="sm" label={t("decisions.nav.new")} data-testid="decisions-new-btn" onClick={openNewDecision}/>
      ) : undefined}
      sidebar={(
        <nav className="dc-nav" aria-label={t("decisions.nav.label")}>
          {decisionIdentity.canInitiateGoal && (
            <button
              type="button"
              className="dc-create dc-btn-inline"
              data-testid="decisions-set-goal-nav-btn"
              onClick={() => setGoalModalOpen(true)}
            >
              <Plus size={16} aria-hidden />
              <span>{t("decisions.goals.setGoalButton")}</span>
            </button>
          )}
          <button
            type="button"
            className={!parsed.decisionId && (section === "goals" || Boolean(parsed.goalId)) ? "dc-active" : undefined}
            data-testid="decisions-goals-tab"
            onClick={() => { location.hash = sectionHref("goals"); }}
          >
            <Target size={18} filled={!parsed.decisionId && (section === "goals" || Boolean(parsed.goalId))} aria-hidden />
            <span>{t("decisions.nav.goals")}</span>
            {decisionIdentity.activeGoals.length > 0 && (
              <span className="dc-badge-count">{decisionIdentity.activeGoals.length}</span>
            )}
          </button>
          <button
            type="button"
            className={!parsed.decisionId && (section === "waiting" || section === "proposals" || section === "my-inferred") ? "dc-active" : undefined}
            data-testid="decisions-inbox-tab"
            onClick={() => { location.hash = sectionHref("waiting"); }}
          >
            <CircleCheckBig size={18} filled={!parsed.decisionId && (section === "waiting" || section === "proposals" || section === "my-inferred")} aria-hidden />
            <span>{t("decisions.nav.inbox")}</span>
            {(pendingProposalCount + (showInferredTab ? myInferredCount : 0)) > 0 && (
              <span className="dc-badge-count">{pendingProposalCount + (showInferredTab ? myInferredCount : 0)}</span>
            )}
          </button>
          <button
            type="button"
            className={!parsed.decisionId && !parsed.goalId && (section === "all" || section === "list" || section === "decided" || section === "carrying-out") ? "dc-active" : undefined}
            onClick={() => { location.hash = sectionHref("all"); }}
          >
            <ListChecks size={18} filled={!parsed.decisionId && !parsed.goalId && (section === "all" || section === "list" || section === "decided" || section === "carrying-out")} aria-hidden />
            <span>{t("decisions.nav.all")}</span>
          </button>

          <div className="dc-nav-divider" role="separator">
            <span>{t("decisions.nav.library")}</span>
          </div>
          <button
            type="button"
            className={!parsed.decisionId && section === "precedents" ? "dc-active" : undefined}
            data-testid="decisions-precedents-tab"
            onClick={() => { location.hash = sectionHref("precedents"); }}
          >
            <BookOpen size={18} aria-hidden />
            <span>{policiesEnabled ? t("decisions.nav.precedents") : t("decisions.nav.libraryPrecedents")}</span>
          </button>
          {policiesEnabled && (
            <button
              type="button"
              className={!parsed.decisionId && section === "policies" ? "dc-active" : undefined}
              data-testid="decisions-policies-tab"
              onClick={() => { location.hash = sectionHref("policies"); }}
            >
              <Lock size={18} aria-hidden />
              <span>{t("decisions.nav.myPolicies")}</span>
            </button>
          )}
          {showInferredTab && (
            <button
              type="button"
              className={!parsed.decisionId && section === "my-inferred" ? "dc-active" : undefined}
              data-testid="decisions-my-inferred-tab"
              onClick={() => { location.hash = sectionHref("my-inferred"); }}
            >
              <ShieldCheck size={18} aria-hidden />
              <span>{t("decisions.nav.myInferred")}</span>
              {myInferredCount > 0 && <span className="dc-badge-count">{myInferredCount}</span>}
            </button>
          )}
        </nav>
      )}
      overlays={newOpen && (
        <NewDecisionDialog
          workspaceId={workspaceId}
          prefill={draftPrefill}
          onClose={closeNewDialog}
          onCreated={(created) => {
            setNewOpen(false);
            setDraftPrefill(undefined);
            location.hash = `#/decisions/${encodeURIComponent(created.id)}`;
          }}
        />
      )}
    >
        <main className="dc-panel">
          {goalModalOpen && (
            <CreateGoalModal
              workspaceId={workspaceId}
              onClose={() => setGoalModalOpen(false)}
              onCreated={(created) => {
                setGoalModalOpen(false);
                void decisionIdentity.refresh();
                location.hash = `#/decisions/goals/${encodeURIComponent(created.id)}`;
              }}
            />
          )}
          {!modelsConfigured && (parsed.decisionId || parsed.goalId || section !== "all") && modelNotice}

          {parsed.goalId ? (
            <GoalDashboard
              key={parsed.goalId}
              goalId={parsed.goalId}
              workspaceId={workspaceId}
              currentUserId={currentUserId}
              locale={locale}
              onBack={() => { location.hash = "#/decisions/goals"; }}
            />
          ) : section === "goals" ? (
            <GoalsListView locale={locale} workspaceId={workspaceId} currentUserId={currentUserId} />
          ) : parsed.decisionId ? (
            <DecisionDetailView
              key={parsed.decisionId}
              typeNames={typeNames}
              decisionId={parsed.decisionId}
              workspaceId={workspaceId}
              currentUserId={currentUserId}
              anchorTarget={parsed.anchorTarget}
              locale={locale}
              onBack={() => {
                location.hash = sectionHref(parentSection);
              }}
            />
          ) : section === "precedents" ? (
            <PrecedentSearchPanel locale={locale} />
          ) : section === "policies" && policiesEnabled ? (
            <MyPoliciesView locale={locale} initialPolicyId={parsed.policyId} />
          ) : section === "my-inferred" && showInferredTab ? (
            <section aria-labelledby="dc-inferred-heading" data-testid="decisions-my-inferred-section">
              <div className="dg-segmented dc-inbox-tabs" role="tablist" aria-label={t("decisions.nav.inbox")}>
                <button type="button" role="tab" aria-selected={false} onClick={() => { location.hash = sectionHref("waiting"); }}>
                  {t("decisions.nav.waiting")}
                </button>
                <button type="button" role="tab" aria-selected={false} data-testid="decisions-proposals-tab" onClick={() => { location.hash = sectionHref("proposals"); }}>
                  {t("decisions.nav.proposals")}{pendingProposalCount > 0 ? ` (${pendingProposalCount})` : ""}
                </button>
                <button type="button" role="tab" aria-selected className="dg-seg-active" onClick={() => { location.hash = sectionHref("my-inferred"); }}>
                  {t("decisions.nav.myInferred")}{myInferredCount > 0 ? ` (${myInferredCount})` : ""}
                </button>
              </div>
              <div className="dc-panel-head">
                <h1 id="dc-inferred-heading">{t("decisions.heading.myInferred")}</h1>
              </div>
              <p className="dc-muted">{t("decisions.myInferred.subtitle")}</p>
              {statusMessage && <p className="dc-status" role="status">{statusMessage}</p>}
              {error && <p className="dc-error" role="alert">{error}</p>}
              {loading ? (
                <p className="dc-muted" role="status">{t("decisions.list.loading")}</p>
              ) : myInferred.length === 0 ? (
                <p className="dc-empty">{t("decisions.myInferred.empty")}</p>
              ) : (
                <div className="dc-list">
                  {myInferred.map((entry) => (
                    <article
                      key={entry.item.id}
                      className="dc-card"
                      data-testid={`my-inferred-card-${entry.item.id}`}
                    >
                      <div className="dc-card-top">
                        <a
                          className="dc-card-title"
                          href={decisionAnchorHref(
                            {
                              kind: "decision",
                              decisionId: entry.decisionId,
                              ...(entry.item.optionId ? { optionId: entry.item.optionId } : {}),
                              ...(entry.item.optionVersion !== undefined ? { version: entry.item.optionVersion } : {}),
                            },
                            { evidenceId: entry.item.id },
                          )}
                        >
                          {entry.decisionQuestion}
                        </a>
                        <div className="dc-chip-row">
                          <span className="dc-pill">{t(`decisions.evidence.kind.${entry.item.kind}`)}</span>
                          {entry.item.stance && (
                            <span className={`dc-pill dc-stance-${entry.item.stance}`}>
                              {t(`decisions.evidence.stance.${entry.item.stance}`)}
                            </span>
                          )}
                          <span className="dc-pill dc-assertion-inferred">
                            {entry.item.provenance.confidence !== undefined
                              ? t("decisions.evidence.assertion.inferredConfidence", {
                                percent: Math.round(entry.item.provenance.confidence * 100),
                              })
                              : t("decisions.evidence.assertion.inferred")}
                          </span>
                        </div>
                      </div>
                      {entry.item.quote?.exact && (
                        <blockquote className="dc-evidence-quote" dir="auto">
                          “{entry.item.quote.exact}”
                        </blockquote>
                      )}
                      {entry.item.summary && <p className="dc-muted">{entry.item.summary}</p>}
                      {!entry.redacted && (
                        <div className="dc-card-actions">
                          <button
                            type="button"
                            className="dc-primary dc-btn-inline"
                            data-testid={`my-inferred-confirm-${entry.item.id}`}
                            onClick={() => {
                              setError("");
                              setStatusMessage("");
                              void decisionsApi
                                .confirmEvidence({ evidenceId: entry.item.id, decision: "confirmed" })
                                .then(() => {
                                  setStatusMessage(t("decisions.evidence.statusConfirmed"));
                                  return loadList();
                                })
                                .catch((failure) => setError(errorText(failure)));
                            }}
                          >
                            <Check size={16} aria-hidden />
                            <span>{t("decisions.evidence.confirm")}</span>
                          </button>
                          <button
                            type="button"
                            className="dc-secondary dc-btn-inline"
                            data-testid={`my-inferred-reject-${entry.item.id}`}
                            onClick={() => {
                              setError("");
                              setStatusMessage("");
                              void decisionsApi
                                .confirmEvidence({ evidenceId: entry.item.id, decision: "rejected" })
                                .then(() => {
                                  setStatusMessage(t("decisions.evidence.statusRejected"));
                                  return loadList();
                                })
                                .catch((failure) => setError(errorText(failure)));
                            }}
                          >
                            <X size={16} aria-hidden />
                            <span>{t("decisions.evidence.reject")}</span>
                          </button>
                        </div>
                      )}
                    </article>
                  ))}
                </div>
              )}
            </section>
          ) : section === "proposals" ? (
            <section aria-labelledby="dc-proposals-heading">
              <div className="dg-segmented dc-inbox-tabs" role="tablist" aria-label={t("decisions.nav.inbox")}>
                <button type="button" role="tab" aria-selected={false} onClick={() => { location.hash = sectionHref("waiting"); }}>
                  {t("decisions.nav.waiting")}
                </button>
                <button type="button" role="tab" aria-selected className="dg-seg-active" data-testid="decisions-proposals-tab" onClick={() => { location.hash = sectionHref("proposals"); }}>
                  {t("decisions.nav.proposals")}{pendingProposalCount > 0 ? ` (${pendingProposalCount})` : ""}
                </button>
                {showInferredTab && (
                  <button type="button" role="tab" aria-selected={false} onClick={() => { location.hash = sectionHref("my-inferred"); }}>
                    {t("decisions.nav.myInferred")}{myInferredCount > 0 ? ` (${myInferredCount})` : ""}
                  </button>
                )}
              </div>
              <div className="dc-panel-head">
                <h1 id="dc-proposals-heading">{t("decisions.heading.proposals")}</h1>
                <div className="dc-row">
                  <button
                    type="button"
                    className={proposalFilter === "pending" ? "dc-primary" : "dc-secondary"}
                    onClick={() => setProposalFilter("pending")}
                  >
                    {t("decisions.proposals.pendingOnly")}
                  </button>
                  <button
                    type="button"
                    className={proposalFilter === "all" ? "dc-primary" : "dc-secondary"}
                    onClick={() => setProposalFilter("all")}
                  >
                    {t("decisions.proposals.showAll")}
                  </button>
                </div>
              </div>
              {statusMessage && <p className="dc-status" role="status">{statusMessage}</p>}
              {error && <p className="dc-error" role="alert">{error}</p>}
              {loading ? (
                <p className="dc-muted" role="status">{t("decisions.list.loading")}</p>
              ) : proposals.length === 0 ? (
                <p className="dc-empty">{t("decisions.proposals.empty")}</p>
              ) : (
                <div className="dc-list">
                  {proposals.map((proposal) => (
                    <article key={proposal.id} className="dc-card" data-testid={`proposal-card-${proposal.id}`}>
                      <div className="dc-card-top">
                        <strong className="dc-card-title">{proposal.question}</strong>
                        <div className="dc-chip-row">
                          <span className="dc-pill">{t(`decisions.proposals.sourceKind.${proposal.sourceKind}`)}</span>
                          <span className={`dc-pill dc-source-${proposal.sourcePath}`}>
                            {t(`decisions.source.${proposal.sourcePath}`)}
                          </span>
                          <span className="dc-pill">{t(`decisions.proposals.status.${proposal.status}`)}</span>
                        </div>
                      </div>
                      {proposal.options.length > 0 && (
                        <div className="dc-chip-row">
                          {proposal.options.map((opt, idx) => (
                            <span key={idx} className="dc-pill">{opt.title}</span>
                          ))}
                        </div>
                      )}
                      {proposal.rationale && <p className="dc-muted">{proposal.rationale}</p>}
                      {proposal.status === "pending" && (
                        <div className="dc-card-actions">
                          <button
                            type="button"
                            className="dc-primary dc-btn-inline"
                            data-testid="proposal-confirm-btn"
                            onClick={() => void handleConfirmProposal(proposal)}
                          >
                            <Check size={16} aria-hidden />
                            <span>
                              {proposal.confirmAsDecided
                                ? t("decisions.proposals.confirmDecided")
                                : t("decisions.proposals.confirm")}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="dc-secondary dc-btn-inline"
                            data-testid="proposal-decline-btn"
                            onClick={() => void handleDeclineProposal(proposal)}
                          >
                            <X size={16} aria-hidden />
                            <span>{t("decisions.proposals.decline")}</span>
                          </button>
                        </div>
                      )}
                    </article>
                  ))}
                </div>
              )}
            </section>
          ) : (
            <section aria-labelledby="dc-list-heading">
              {section === "all" && (
                <section className="dc-overview" aria-labelledby="dc-overview-title" data-testid="decision-overview">
                  <div className="dc-panel-head">
                    <h1 id="dc-overview-title">{t("decisions.dashboard.title")}</h1>
                    <div className="dc-row">
                      {namedProjects.length > 0 && (
                        <label className="dc-field dc-project-select">
                          {t("decisions.dashboard.project")}
                          <SelectControl value={projectId} onChange={(event) => { location.hash = sectionHref("all", event.target.value); }}>
                            <option value="">{t("decisions.dashboard.allProjects")}</option>
                            {namedProjects.flatMap((project) => project.projectId ? [project.projectId] : []).sort((a, b) => a.localeCompare(b, locale)).map((id) =>
                              <option key={id} value={id}>{id}</option>)}
                          </SelectControl>
                        </label>
                      )}
                      <button
                        type="button"
                        className="dg-btn dg-btn-ghost"
                        data-testid="decisions-new-btn"
                        onClick={() => {
                          setDraftPrefill(undefined);
                          setNewOpen(true);
                        }}
                      >
                        <Plus size={16} aria-hidden />
                        <span>{t("decisions.nav.new")}</span>
                      </button>
                    </div>
                  </div>
                  {overviewError ? <p role="alert" className="dc-error">{overviewError}</p> : !projects
                    ? <p role="status">{t("decisions.list.loading")}</p>
                    : <div className="dc-metrics">
                      {([
                        ["list", "total", "decisions.nav.all", ListChecks],
                        ["waiting", "waiting", "decisions.nav.waiting", CircleCheckBig],
                        ["carrying-out", "carryingOut", "decisions.state.carrying_out", RotateCw],
                        ["decided", "decided", "decisions.nav.decided", Check],
                      ] as const).map(([target, key, label, Icon]) => (
                        <a key={key} className={`dc-metric dc-metric-${key}`} data-testid={`decision-metric-${key}`} href={sectionHref(target)}>
                          <span><Icon size={20} aria-hidden />{t(label)}</span>
                          <strong>{projects.reduce((count, project) => !projectId || project.projectId === projectId ? count + project[key] : count, 0)}</strong>
                          <ChevronRight size={20} aria-hidden />
                        </a>
                      ))}
                    </div>}
                  {!projectId && namedProjects.length > 0 && (
                    <div className="dc-project-summary">
                      <h2>{t("decisions.dashboard.byProject")}</h2>
                      <table>
                        <thead><tr>
                          <th scope="col">{t("decisions.dashboard.project")}</th>
                          <th scope="col">{t("decisions.nav.waiting")}</th>
                          <th scope="col">{t("decisions.state.carrying_out")}</th>
                          <th scope="col">{t("decisions.heading.all")}</th>
                        </tr></thead>
                        <tbody>{(allProjectsOpen ? namedProjects : namedProjects.slice(0, 5)).map((row) =>
                          <tr key={row.projectId}>
                            <th scope="row"><a href={sectionHref("all", row.projectId!)}>{row.projectId}</a></th>
                            <td>{row.waiting}</td><td>{row.carryingOut}</td><td>{row.total}</td>
                          </tr>)}</tbody>
                      </table>
                      {namedProjects.length > 5 && <button type="button" aria-expanded={allProjectsOpen}
                        onClick={() => setAllProjectsOpen(!allProjectsOpen)}>{t(allProjectsOpen ? "decisions.dashboard.fewer" : "decisions.dashboard.moreProjects")}</button>}
                    </div>
                  )}
                </section>
              )}
              {section === "all" && !modelsConfigured && modelNotice}
              {section === "waiting" && (
                <div className="dg-segmented dc-inbox-tabs" role="tablist" aria-label={t("decisions.nav.inbox")}>
                  <button type="button" role="tab" aria-selected className="dg-seg-active" onClick={() => { location.hash = sectionHref("waiting"); }}>
                    {t("decisions.nav.waiting")}
                  </button>
                  <button type="button" role="tab" aria-selected={false} data-testid="decisions-proposals-tab" onClick={() => { location.hash = sectionHref("proposals"); }}>
                    {t("decisions.nav.proposals")}{pendingProposalCount > 0 ? ` (${pendingProposalCount})` : ""}
                  </button>
                  {showInferredTab && (
                    <button type="button" role="tab" aria-selected={false} onClick={() => { location.hash = sectionHref("my-inferred"); }}>
                      {t("decisions.nav.myInferred")}{myInferredCount > 0 ? ` (${myInferredCount})` : ""}
                    </button>
                  )}
                </div>
              )}
              {section !== "all" && section !== "waiting" && <a className="dc-anchor-link dc-btn-inline" href={sectionHref("all")}><ArrowLeft size={16} aria-hidden />{t("decisions.nav.all")}</a>}
              <div className="dc-panel-head">
                <h2 id="dc-list-heading">
                  {section === "waiting" ? t("decisions.heading.waiting")
                    : section === "decided" ? t("decisions.heading.decided")
                    : section === "carrying-out" ? t("decisions.state.carrying_out") : t("decisions.heading.all")}
                  {projectId && <span className="dc-project-name">{projectId}</span>}
                </h2>
                {section !== "all" && section !== "waiting" && (
                  <button
                    type="button"
                    className="dg-btn dg-btn-ghost"
                    data-testid="decisions-new-btn"
                    onClick={() => {
                      setDraftPrefill(undefined);
                      setNewOpen(true);
                    }}
                  >
                    <Plus size={16} aria-hidden />
                    <span>{t("decisions.nav.new")}</span>
                  </button>
                )}
              </div>
              {statusMessage && <p className="dc-status" role="status">{statusMessage}</p>}
              {error && <p className="dc-error" role="alert">{error}</p>}

              <div className="dc-filters dc-list-filters">
                {listSection && (
                  <label>
                    {t("decisions.filter.state")}
                    <SelectControl
                      aria-label={t("decisions.filter.state")}
                      value={stateFilter}
                      onChange={(e) => setStateFilter(e.target.value as "" | DecisionState)}
                    >
                      <option value="">{t("decisions.filter.allStates")}</option>
                      {DECISION_STATES.map((st) => (
                        <option key={st} value={st}>{t(`decisions.state.${st}`)}</option>
                      ))}
                    </SelectControl>
                  </label>
                )}
                <label>
                  {t("decisions.filter.source")}
                  <SelectControl
                    aria-label={t("decisions.filter.source")}
                    value={sourceFilter}
                    onChange={(e) => setSourceFilter(e.target.value as "" | DecisionSourcePath)}
                  >
                    <option value="">{t("decisions.filter.allSources")}</option>
                    {DECISION_SOURCE_PATHS.map((sp) => (
                      <option key={sp} value={sp}>{t(`decisions.source.${sp}`)}</option>
                    ))}
                  </SelectControl>
                </label>
                <label>
                  {t("decisions.filter.type")}
                  <input
                    type="text"
                    value={typeFilter}
                    placeholder={t("decisions.filter.typePlaceholder")}
                    onChange={(e) => setTypeFilter(e.target.value)}
                  />
                </label>
                <label>
                  {t("decisions.filter.deadline")}
                  <input
                    type="date"
                    value={deadlineFilter}
                    onChange={(e) => setDeadlineFilter(e.target.value)}
                  />
                </label>
                <label>
                  {t("decisions.filter.search")}
                  <input
                    type="search"
                    value={searchFilter}
                    placeholder={t("decisions.filter.searchPlaceholder")}
                    onChange={(e) => setSearchFilter(e.target.value)}
                  />
                </label>
              </div>

              {loading && decisions.length === 0 ? (
                <p className="dc-muted" role="status">{t("decisions.list.loading")}</p>
              ) : decisions.length === 0 ? (
                <p className="dc-empty">{t("decisions.list.empty")}</p>
              ) : (
                <div className="dc-list">
                  {decisions.map((item) => (
                    <article key={item.id} className="dc-card" data-testid={`decision-card-${item.id}`}>
                      <div className="dc-card-top">
                        <a className="dc-card-title" href={`#/decisions/${encodeURIComponent(item.id)}${detailSuffix}`}>
                          {item.question}
                        </a>
                        <div className="dc-chip-row">
                          <span className={`dc-pill dc-state-${item.state}`}>{t(`decisions.state.${item.state}`)}</span>
                          <span className={`dc-pill dc-source-${item.source.path}`}>
                            {t(`decisions.source.${item.source.path}`)}
                          </span>
                          {item.typeId && typeNames.has(item.typeId) && <span className="dc-pill" title={item.typeId}>{typeNames.get(item.typeId)}</span>}
                        </div>
                      </div>
                      <div className="dc-card-meta">
                        <span>{t("decisions.list.optionsCount", { count: item.options.length })}</span>
                        <span>{t("decisions.list.materialsCount", { count: item.materials.length })}</span>
                        {item.time.deadlineAt && (
                          <span>{t("decisions.list.deadline", { when: formatIso(item.time.deadlineAt, locale) })}</span>
                        )}
                        {item.reopenCount > 0 && (
                          <span>{t("decisions.list.reopenedCount", { count: item.reopenCount })}</span>
                        )}
                      </div>
                    </article>
                  ))}
                </div>
              )}
              {nextCursor && <button type="button" className="dc-secondary" disabled={loading} onClick={() => void loadList(nextCursor)}>{t("decisions.dashboard.more")}</button>}
            </section>
          )}
        </main>
    </PageSurface>
  );
}

function NewDecisionDialog({
  workspaceId,
  prefill,
  onClose,
  onCreated,
}: {
  workspaceId: string;
  prefill?: ChatDraftPrefill;
  onClose(): void;
  onCreated(decision: DecisionRecord): void;
}) {
  const t = useT();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [question, setQuestion] = useState(prefill?.question ?? "");
  const [typeId, setTypeId] = useState("");
  const [deadline, setDeadline] = useState("");
  const [scope, setScope] = useState<DecisionScope>("this_case_only");
  const [reversibility, setReversibility] = useState<DecisionReversibility>("reversible");
  const [firstOptionTitle, setFirstOptionTitle] = useState("");
  const [firstOptionSummary, setFirstOptionSummary] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const el = dialogRef.current;
    if (el && !el.open) el.showModal();
  }, []);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const cleanQuestion = question.trim();
    if (!cleanQuestion || saving) return;
    setSaving(true);
    setError("");
    try {
      const chatAnchor = prefill
        ? {
            resource: { workspace: workspaceId, type: "chat.conversation", id: prefill.conversationId },
            anchor: {
              kind: "message" as const,
              conversation: prefill.conversationId,
              ...(prefill.threadId ? { thread: prefill.threadId } : {}),
              ...(prefill.title ? { quote: { exact: prefill.title.slice(0, 200) } } : {}),
            },
            ...(prefill.messageId ? { revision: prefill.messageId } : {}),
          }
        : undefined;

      const created = await decisionsApi.create({
        question: cleanQuestion,
        ...(typeId.trim() ? { typeId: typeId.trim() } : {}),
        ...(deadline ? { deadlineAt: `${deadline}T17:00:00.000Z` } : {}),
        scope,
        reversibility,
        ...(prefill?.participants.length ? { consultedIds: prefill.participants } : {}),
        ...(firstOptionTitle.trim() && firstOptionSummary.trim()
          ? { options: [{ title: firstOptionTitle.trim(), summary: firstOptionSummary.trim() }] }
          : {}),
        ...(prefill && chatAnchor
          ? {
              source: {
                path: "manual",
                module: "chat",
                sourceRef: { workspace: workspaceId, type: "chat.conversation", id: prefill.conversationId },
                anchor: chatAnchor,
              },
              materials: [
                {
                  kind: "message",
                  title: prefill.title,
                  sourceResourceType: "chat.conversation",
                  sourceResourceId: prefill.conversationId,
                  pinned: chatAnchor,
                  sourcePath: "manual",
                },
              ],
            }
          : {}),
      });
      onCreated(created);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="dc-modal"
      data-testid="decisions-new-dialog"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="dc-panel-head">
        <h2>{t("decisions.new.title")}</h2>
        <button type="button" className="dc-icon-btn" aria-label={t("decisions.new.close")} onClick={onClose}>
          <X size={20} aria-hidden />
        </button>
      </div>
      <p className="dc-muted">{t("decisions.new.subtitle")}</p>
      {prefill && (
        <div className="dc-pinned-preview" data-testid="decisions-chat-prefill">
          <LinkIcon size={16} aria-hidden />
          <div>
            <div>{t("decisions.new.pinnedFromChat", { title: prefill.title })}</div>
            {prefill.participants.length > 0 && (
              <small className="dc-muted">
                {t("decisions.new.participantsCount", { count: prefill.participants.length })}
              </small>
            )}
          </div>
        </div>
      )}
      {error && <p className="dc-error" role="alert">{error}</p>}
      <form className="dc-form" onSubmit={(e) => void handleSubmit(e)}>
        <label className="dc-field">
          {t("decisions.new.question")}
          <input
            type="text"
            required
            autoFocus
            data-testid="decisions-new-question"
            value={question}
            placeholder={t("decisions.new.questionPlaceholder")}
            onChange={(e) => setQuestion(e.target.value)}
          />
        </label>

        <details>
          <summary className="dc-details-summary">{t("decisions.new.moreDetails")}</summary>
          <div className="dc-form" style={{ marginTop: 10 }}>
            <label className="dc-field">
              {t("decisions.new.type")}
              <input
                type="text"
                value={typeId}
                placeholder={t("decisions.new.typePlaceholder")}
                onChange={(e) => setTypeId(e.target.value)}
              />
            </label>
            <div className="dc-row">
              <label className="dc-field" style={{ flex: "1 1 160px" }}>
                {t("decisions.new.deadline")}
                <input type="date" value={deadline} onChange={(e) => setDeadline(e.target.value)} />
              </label>
              <label className="dc-field" style={{ flex: "1 1 160px" }}>
                {t("decisions.new.scope")}
                <SelectControl value={scope} onChange={(e) => setScope(e.target.value as DecisionScope)}>
                  {DECISION_SCOPES.map((sc) => (
                    <option key={sc} value={sc}>{t(`decisions.scope.${sc}`)}</option>
                  ))}
                </SelectControl>
              </label>
              <label className="dc-field" style={{ flex: "1 1 160px" }}>
                {t("decisions.new.reversibility")}
                <SelectControl
                  value={reversibility}
                  onChange={(e) => setReversibility(e.target.value as DecisionReversibility)}
                >
                  {DECISION_REVERSIBILITIES.map((rv) => (
                    <option key={rv} value={rv}>{t(`decisions.reversibility.${rv}`)}</option>
                  ))}
                </SelectControl>
              </label>
            </div>
            <label className="dc-field">
              {t("decisions.new.firstOptionTitle")}
              <input
                type="text"
                value={firstOptionTitle}
                placeholder={t("decisions.new.firstOptionTitlePlaceholder")}
                onChange={(e) => setFirstOptionTitle(e.target.value)}
              />
            </label>
            <label className="dc-field">
              {t("decisions.new.firstOptionSummary")}
              <textarea
                value={firstOptionSummary}
                placeholder={t("decisions.new.firstOptionSummaryPlaceholder")}
                onChange={(e) => setFirstOptionSummary(e.target.value)}
              />
            </label>
          </div>
        </details>

        <div className="dc-modal-footer">
          <button type="button" className="dc-secondary" onClick={onClose}>
            {t("decisions.new.cancel")}
          </button>
          <button
            type="submit"
            className="dc-primary"
            data-testid="decisions-new-submit"
            disabled={saving || !question.trim()}
          >
            {t("decisions.new.create")}
          </button>
        </div>
      </form>
    </dialog>
  );
}

function DecisionDetailView({
  typeNames,
  decisionId,
  workspaceId,
  currentUserId,
  anchorTarget,
  locale,
  onBack,
}: {
  typeNames: ReadonlyMap<string, string>;
  decisionId: string;
  workspaceId: string;
  currentUserId?: string;
  anchorTarget?: DecisionAnchorTarget;
  locale: string;
  onBack(): void;
}) {
  const t = useT();
  const session = useSession();
  const modelsConfigured = useModelsConfigured();
  const governanceEnabled = useFeatureSuite(FEATURE_SUITES.decisionsGovernance);
  const policiesEnabled = useFeatureSuite(FEATURE_SUITES.policies);
  const [detailTab, setDetailTab] = useState<"overview" | "brief" | "precedents">("overview");
  const [decision, setDecision] = useState<DecisionRecord>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [resolvedTarget, setResolvedTarget] = useState<DecisionAnchorTarget | undefined>(anchorTarget);
  const [anchorBannerDismissed, setAnchorBannerDismissed] = useState(false);
  const [anchorUnavailableReason, setAnchorUnavailableReason] = useState<string>();
  const [recommendationLabels, setRecommendationLabels] = useState<RecommendationLabelView[]>([]);
  const [evidenceRefreshKey, setEvidenceRefreshKey] = useState(0);

  const openDecisionId = decision?.workspaceId === workspaceId && decision.id === decisionId ? decision.id : undefined;
  useEffect(() => {
    if (!openDecisionId) return;
    const resource = { workspace: workspaceId, type: DECISION_RESOURCE_TYPE, id: openDecisionId };
    return provideSurface(() => ({
      moduleId: "decisions", surfaceId: `#/decisions/${encodeURIComponent(openDecisionId)}`, providerId: providerId("decisions", "detail"),
      resources: [resource],
      contentRefs: [
        { resource, ...capability("decisions.decision.get", { id: openDecisionId }, "The open decision, its options, rationale and materials") },
        ...(policiesEnabled ? [{ resource, ...capability("decisions.policy.listPins", { decisionId: openDecisionId }, "The policy versions pinned to this decision") }] : []),
      ],
    }), "editor");
  }, [openDecisionId, workspaceId, policiesEnabled]);

  // Add option
  const [showAddOption, setShowAddOption] = useState(false);
  const [optTitle, setOptTitle] = useState("");
  const [optSummary, setOptSummary] = useState("");
  const [optCost, setOptCost] = useState("");
  const [optRisks, setOptRisks] = useState("");

  // Edit option (creates new OptionVersion)
  const [editingOptionId, setEditingOptionId] = useState<string>();
  const [editOptTitle, setEditOptTitle] = useState("");
  const [editOptSummary, setEditOptSummary] = useState("");
  const [editOptCost, setEditOptCost] = useState("");
  const [expandedHistory, setExpandedHistory] = useState<Record<string, boolean>>({});

  // Attach material
  const [showAddMaterial, setShowAddMaterial] = useState(false);
  const [pickingMaterial, setPickingMaterial] = useState(false);
  const [matFile, setMatFile] = useState<string>();
  const [matKind, setMatKind] = useState<DecisionMaterialKind>("document");
  const [matTitle, setMatTitle] = useState("");

  // Recommend
  const [showRecommend, setShowRecommend] = useState(false);
  const [recOptionId, setRecOptionId] = useState("");
  const [recConfidence, setRecConfidence] = useState("80");
  const [recWhatChanges, setRecWhatChanges] = useState("");

  // Link action
  const [showLinkAction, setShowLinkAction] = useState(false);
  const [actKind, setActKind] = useState<DecisionActionKind>("task");
  const [actTitle, setActTitle] = useState("");

  // Decide & Rationale (Z.5)
  const [chosenOptionId, setChosenOptionId] = useState("none");
  const [rationale, setRationale] = useState("");
  const [rationaleDraftedByAi, setRationaleDraftedByAi] = useState(false);
  const [rationaleEditedByUser, setRationaleEditedByUser] = useState(false);
  const [rationaleOutputId, setRationaleOutputId] = useState<string | undefined>();
  const [rationaleDrafting, setRationaleDrafting] = useState(false);
  const [rationaleHistory, setRationaleHistory] = useState<DecisionRationaleVersionView[]>([]);
  const [showRationaleHistory, setShowRationaleHistory] = useState(false);
  const [editingRationale, setEditingRationale] = useState(false);
  const [editRationaleText, setEditRationaleText] = useState("");
  const [conditionsText, setConditionsText] = useState("");
  const [decideScope, setDecideScope] = useState<DecisionScope>("this_case_only");

  const reload = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [record, histRes] = await Promise.all([
        decisionsApi.get(decisionId),
        decisionBriefApi.rationaleHistory({ decisionId, includeSuperseded: true }).catch(() => ({ versions: [] })),
      ]);
      setDecision(record);
      setRationaleHistory(histRes.versions);
      setDecideScope(record.scope);
      if (record.options.length > 0) {
        setChosenOptionId((prev) =>
          prev === "none" || !record.options.some((o) => o.id === prev) ? record.options[0].id : prev,
        );
        setRecOptionId((prev) => (prev && record.options.some((o) => o.id === prev) ? prev : record.options[0].id));
      } else {
        setChosenOptionId("none");
        setRecOptionId("");
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoading(false);
    }
  }, [decisionId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    setAnchorBannerDismissed(false);
    setAnchorUnavailableReason(undefined);
    if (!anchorTarget?.anchor) {
      setResolvedTarget(anchorTarget);
      return;
    }
    let active = true;
    void (async () => {
      const target = await resolveDecisionPassageTarget(anchorTarget);
      if (!active) return;
      setResolvedTarget(target);
      if (target.optionId) {
        setExpandedHistory((prev) => ({ ...prev, [target.optionId!]: true }));
      }
      const res = await decisionsApi.resolveAnchor({
        decisionId: target.decisionId,
        ...(target.optionId ? { optionId: target.optionId } : {}),
        ...(target.version !== undefined ? { version: target.version } : {}),
        ...(target.revision ? { revision: target.revision } : {}),
      });
      if (!active) return;
      if (res && res.status === "unavailable") {
        setAnchorUnavailableReason(res.reason ?? "not_found");
      }
    })();
    return () => {
      active = false;
    };
  }, [anchorTarget]);

  useEffect(() => {
    if (!decision || !resolvedTarget?.anchor || !resolvedTarget.optionId) return;
    const selector = resolvedTarget.version !== undefined
      ? `[data-testid="decision-option-version-${CSS.escape(resolvedTarget.optionId)}-v${resolvedTarget.version}"]`
      : `[data-testid="decision-option-${CSS.escape(resolvedTarget.optionId)}"]`;
    const el = document.querySelector(selector);
    if (el && "scrollIntoView" in el) {
      (el as HTMLElement).scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [decision, resolvedTarget, expandedHistory]);

  async function runAction(fn: () => Promise<void>, successMessage?: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
      if (successMessage) setNotice(successMessage);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  if (loading && !decision) {
    return <p className="dc-muted" role="status">{t("decisions.detail.loading")}</p>;
  }
  if (!decision) {
    return (
      <div>
        <button type="button" className="dc-secondary dc-btn-inline" onClick={onBack}>
          <ArrowLeft size={16} aria-hidden />
          <span>{t("decisions.detail.back")}</span>
        </button>
        {error && <p className="dc-error" role="alert">{error}</p>}
      </div>
    );
  }

  const isClosed = decision.state === "decided" || decision.state === "withdrawn" || decision.state === "done" || decision.state === "reviewed";
  const effectiveUserId = currentUserId ?? session?.principal?.user.id;
  const canEditDecision = Boolean(
    effectiveUserId && (
      decision.ownerId === effectiveUserId
      || decision.deciderIds.includes(effectiveUserId)
      || decision.consultedIds.includes(effectiveUserId)
    ),
  );
  const optionTitleById = new Map(decision.options.map((o) => [o.id, o.title]));
  const canReviewDecision = Boolean(
    currentUserId && (decision.ownerId === currentUserId || decision.deciderIds.includes(currentUserId)),
  );
  const agentBrief = (decision.fields?.agentBrief ?? undefined) as { summary?: string; aiGenerated?: boolean } | undefined;
  const proposedRationale = (decision.fields?.proposedRationale ?? undefined) as { text?: string; aiGenerated?: boolean } | undefined;

  function startEditOption(opt: DecisionOption) {
    const latest = opt.versions[opt.versions.length - 1];
    setEditingOptionId(opt.id);
    setEditOptTitle(opt.title);
    setEditOptSummary(latest?.summary ?? "");
    setEditOptCost(latest?.cost ?? "");
  }

  return (
    <div className="dc-stack" data-testid="decision-detail">
      <div className="dc-row" style={{ justifyContent: "space-between" }}>
        <button type="button" className="dc-secondary dc-btn-inline" onClick={onBack}>
          <ArrowLeft size={16} aria-hidden />
          <span>{t("decisions.detail.back")}</span>
        </button>
        <div className="dc-row">
          {(decision.state === "open" || decision.state === "preparing") && (
            <button
              type="button"
              className="dc-secondary"
              disabled={busy}
              data-testid="decision-mark-ready-btn"
              onClick={() =>
                void runAction(async () => {
                  setDecision(await decisionsApi.update({ id: decision.id, state: "ready" }));
                }, t("decisions.detail.statusUpdated"))
              }
            >
              {t("decisions.detail.markReady")}
            </button>
          )}
          {!isClosed && (
            <button
              type="button"
              className="dc-secondary"
              disabled={busy}
              data-testid="decision-withdraw-btn"
              onClick={() =>
                void runAction(async () => {
                  setDecision(await decisionsApi.withdraw({ id: decision.id }));
                }, t("decisions.detail.statusWithdrawn"))
              }
            >
              {t("decisions.detail.withdraw")}
            </button>
          )}
          {isClosed && (
            <button
              type="button"
              className="dc-secondary dc-btn-inline"
              disabled={busy}
              data-testid="decision-reopen-btn"
              onClick={() =>
                void runAction(async () => {
                  setDecision(await decisionsApi.reopen({ id: decision.id }));
                }, t("decisions.detail.statusReopened"))
              }
            >
              <RotateCw size={16} aria-hidden />
              <span>{t("decisions.detail.reopen")}</span>
            </button>
          )}
        </div>
      </div>

      <header>
        <h1 style={{ margin: "0 0 10px", fontSize: 24 }}>{decision.question}</h1>
        <div className="dc-chip-row">
          <span className={`dc-pill dc-state-${decision.state}`} data-testid="decision-state-badge">
            {t(`decisions.state.${decision.state}`)}
          </span>
          <span className={`dc-pill dc-source-${decision.source.path}`} data-testid="decision-source-badge">
            {t(`decisions.source.${decision.source.path}`)}
          </span>
          {decision.typeId && <span className="dc-pill">{typeNames.get(decision.typeId) ?? decision.typeId}</span>}
          <span className="dc-pill">{t(`decisions.scope.${decision.scope}`)}</span>
          <span className="dc-pill">{t(`decisions.reversibility.${decision.reversibility}`)}</span>
          {decision.reopenCount > 0 && (
            <span className="dc-pill">{t("decisions.list.reopenedCount", { count: decision.reopenCount })}</span>
          )}
        </div>
        <DecisionTimeBar
          decision={decision}
          locale={locale}
          canEdit={
            decision.state !== "withdrawn" &&
            (isClosed
              ? Boolean(effectiveUserId && (decision.ownerId === effectiveUserId || decision.deciderIds.includes(effectiveUserId)))
              : canEditDecision)
          }
          onUpdated={reload}
        />
      </header>

      {notice && <p className="dc-status" role="status">{notice}</p>}
      {error && <p className="dc-error" role="alert">{error}</p>}

      {resolvedTarget?.anchor && !anchorBannerDismissed && (
        <div
          className="dc-anchor-banner"
          role="status"
          data-testid="decision-anchor-banner"
        >
          <span>
            {anchorUnavailableReason
              ? t("decisions.anchor.unavailable", { reason: anchorUnavailableReason })
              : resolvedTarget.optionId
                ? t("decisions.anchor.focusedOption", {
                  option: optionTitleById.get(resolvedTarget.optionId) ?? resolvedTarget.optionId,
                  version: resolvedTarget.version ?? decision.options.find((o) => o.id === resolvedTarget.optionId)?.currentVersion ?? 1,
                })
                : t("decisions.anchor.focusedDecision")}
          </span>
          <button
            type="button"
            className="dc-icon-btn"
            aria-label={t("decisions.new.close")}
            onClick={() => setAnchorBannerDismissed(true)}
          >
            <X size={20} aria-hidden />
          </button>
        </div>
      )}

      <WhoDecidesBadge decision={decision} onUpdated={setDecision} />

      <div className="dc-detail-tabs" role="tablist" aria-label={t("decisions.detail.tabsLabel")}>
        <button
          type="button"
          role="tab"
          aria-selected={detailTab === "overview"}
          className={detailTab === "overview" ? "dc-detail-tab dc-detail-tab-active" : "dc-detail-tab"}
          data-testid="decision-detail-tab-overview"
          onClick={() => setDetailTab("overview")}
        >
          {t("decisions.detail.tab.overview")}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={detailTab === "brief"}
          className={detailTab === "brief" ? "dc-detail-tab dc-detail-tab-active" : "dc-detail-tab"}
          data-testid="decision-detail-tab-brief"
          onClick={() => setDetailTab("brief")}
        >
          <FileText size={16} aria-hidden />
          <span>{t("decisions.detail.tab.brief")}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={detailTab === "precedents"}
          className={detailTab === "precedents" ? "dc-detail-tab dc-detail-tab-active" : "dc-detail-tab"}
          data-testid="decision-detail-tab-precedents"
          onClick={() => setDetailTab("precedents")}
        >
          <BookOpen size={16} aria-hidden />
          <span>{t("decisions.detail.tab.precedents")}</span>
        </button>
      </div>

      {detailTab === "brief" ? (
        <DecisionBriefPanel
          decision={decision}
          locale={locale}
          canEdit={canEditDecision}
          onUpdated={reload}
        />
      ) : detailTab === "precedents" ? (
        <PrecedentSearchPanel
          locale={locale}
          initialQuery={decision.question}
          excludeDecisionId={decision.id}
          typeId={decision.typeId ?? ""}
          projectId={decision.projectId}
        />
      ) : (
      <div className="dc-detail-grid">
        <div className="dc-stack">
          {/* Recorded choice / outcome */}
          {decision.choice && (
            <section className="dc-section-box dc-section-tonal" data-testid="decision-outcome-box">
              <h2>{t("decisions.detail.outcomeHeading")}</h2>
              <dl className="dc-dl">
                <div>
                  <dt>{t("decisions.detail.chosenOption")}</dt>
                  <dd>
                    {decision.choice.optionId === "none"
                      ? t("decisions.detail.optionNone")
                      : (optionTitleById.get(decision.choice.optionId) ?? decision.choice.optionId)}
                    {decision.choice.optionVersion
                      ? ` (${t("decisions.detail.chosenVersion", { version: decision.choice.optionVersion })})`
                      : ""}
                  </dd>
                </div>
                <div>
                  <dt>{t("decisions.detail.decidedBy")}</dt>
                  <dd><PersonChip id={decision.choice.decidedBy}/></dd>
                </div>
                <div>
                  <dt>{t("decisions.detail.decidedAt")}</dt>
                  <dd>{formatIso(decision.choice.decidedAt, locale)}</dd>
                </div>
              </dl>
              {decision.choice.rationale && (
                <div>
                  <div className="dc-row" style={{ justifyContent: "space-between" }}>
                    <div>
                      <strong>{t("decisions.detail.rationale")}</strong>{" "}
                      {decision.choice.rationaleDraftedByAi && (
                        <span className="dc-pill dc-ai-mark" data-testid="decision-rationale-ai-mark">{t("decisions.detail.aiBadge")}</span>
                      )}
                    </div>
                    <div className="dc-row">
                      {canEditDecision && (
                        <button
                          type="button"
                          className="dc-secondary dc-btn-inline"
                          data-testid="decision-rationale-edit-toggle"
                          onClick={() => {
                            setEditRationaleText(decision.choice?.rationale ?? "");
                            setEditingRationale((prev) => !prev);
                          }}
                        >
                          <Pencil size={16} aria-hidden />
                          <span>{t("decisions.rationale.editButton")}</span>
                        </button>
                      )}
                      {rationaleHistory.length > 0 && (
                        <button
                          type="button"
                          className="dc-secondary dc-btn-inline"
                          data-testid="decision-rationale-history-toggle"
                          onClick={() => setShowRationaleHistory((prev) => !prev)}
                        >
                          <History size={16} aria-hidden />
                          <span>{t("decisions.rationale.historyButton", { count: rationaleHistory.length })}</span>
                        </button>
                      )}
                    </div>
                  </div>
                  {editingRationale ? (
                    <form
                      className="dc-inline-form"
                      style={{ marginTop: 8 }}
                      data-testid="decision-rationale-edit-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!editRationaleText.trim()) return;
                        void runAction(async () => {
                          await decisionBriefApi.recordRationale({
                            decisionId: decision.id,
                            rationaleText: editRationaleText.trim(),
                            editedByUser: true,
                          });
                          setEditingRationale(false);
                          await reload();
                        }, t("decisions.rationale.savedNotice"));
                      }}
                    >
                      <textarea
                        data-testid="decision-rationale-edit-input"
                        value={editRationaleText}
                        onChange={(e) => setEditRationaleText(e.target.value)}
                      />
                      <div className="dc-row">
                        <button type="submit" className="dc-primary" data-testid="decision-rationale-edit-save" disabled={busy || !editRationaleText.trim()}>
                          {t("decisions.rationale.saveButton")}
                        </button>
                        <button type="button" className="dc-secondary" onClick={() => setEditingRationale(false)}>
                          {t("decisions.new.cancel")}
                        </button>
                      </div>
                    </form>
                  ) : (
                    <p style={{ margin: "4px 0 0", whiteSpace: "pre-wrap" }} data-testid="decision-rationale-text">{decision.choice.rationale}</p>
                  )}
                  {showRationaleHistory && rationaleHistory.length > 0 && (
                    <div className="dc-version-list" data-testid="decision-rationale-history-list">
                      {rationaleHistory.map((ver) => (
                        <div key={ver.id} className="dc-version-row">
                          <strong>{t("decisions.detail.chosenVersion", { version: ver.version })}</strong> ·{" "}
                          {ver.rationaleText}{" "}
                          <span className="dc-muted">
                            ({formatIso(ver.recordedAt, locale)}
                            {ver.editedByUser ? ` · ${t("decisions.rationale.editedByUserTag")}` : ""}
                            {ver.showInlineAiMark ? ` · ${t("decisions.detail.aiBadge")}` : ""})
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {decision.choice.conditions && decision.choice.conditions.length > 0 && (
                <div>
                  <strong>{t("decisions.detail.conditions")}</strong>
                  <ul style={{ margin: "4px 0 0", paddingInlineStart: 18 }}>
                    {decision.choice.conditions.map((cond, idx) => (
                      <li key={idx}>{cond}</li>
                    ))}
                  </ul>
                </div>
              )}
            </section>
          )}

          {/* Z.17 E.6 Bitemporal Outcome Ladder & Decision-scoped Stage Breakdown */}
          <OutcomeLadderPanel
            decisionId={decision.id}
            locale={locale}
            canEdit={Boolean(
              session?.principal?.user.id && (
                decision.ownerId === session.principal.user.id
                || decision.deciderIds.includes(session.principal.user.id)
                || decision.consultedIds.includes(session.principal.user.id)
              ),
            )}
            onUpdated={reload}
          />

          {/* Options & immutable versions */}
          <section className="dc-section-box">
            <div className="dc-row" style={{ justifyContent: "space-between" }}>
              <h2 style={{ margin: 0 }}>{t("decisions.detail.optionsHeading")}</h2>
              {!isClosed && (
                <button
                  type="button"
                  className="dc-secondary dc-btn-inline"
                  data-testid="decision-add-option-toggle"
                  onClick={() => setShowAddOption(!showAddOption)}
                >
                  <Plus size={16} aria-hidden />
                  <span>{t("decisions.detail.addOptionToggle")}</span>
                </button>
              )}
            </div>

            {showAddOption && !isClosed && (
              <form
                className="dc-inline-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!optTitle.trim() || !optSummary.trim()) return;
                  const risks = optRisks.split(",").map((s) => s.trim()).filter(Boolean);
                  void runAction(async () => {
                    const res = await decisionsApi.addOption({
                      decisionId: decision.id,
                      title: optTitle.trim(),
                      summary: optSummary.trim(),
                      ...(optCost.trim() ? { cost: optCost.trim() } : {}),
                      ...(risks.length ? { risks } : {}),
                    });
                    setDecision(res.decision);
                    setChosenOptionId(res.option.id);
                    setRecOptionId(res.option.id);
                    setOptTitle("");
                    setOptSummary("");
                    setOptCost("");
                    setOptRisks("");
                    setShowAddOption(false);
                  }, t("decisions.detail.statusUpdated"));
                }}
              >
                <label className="dc-field">
                  {t("decisions.detail.optionTitle")}
                  <input
                    type="text"
                    required
                    data-testid="decision-option-title"
                    value={optTitle}
                    onChange={(e) => setOptTitle(e.target.value)}
                  />
                </label>
                <label className="dc-field">
                  {t("decisions.detail.optionSummary")}
                  <textarea
                    required
                    data-testid="decision-option-summary"
                    value={optSummary}
                    onChange={(e) => setOptSummary(e.target.value)}
                  />
                </label>
                <div className="dc-row">
                  <label className="dc-field" style={{ flex: "1 1 160px" }}>
                    {t("decisions.detail.optionCost")}
                    <input type="text" value={optCost} onChange={(e) => setOptCost(e.target.value)} />
                  </label>
                  <label className="dc-field" style={{ flex: "1 1 200px" }}>
                    {t("decisions.detail.optionRisks")}
                    <input type="text" value={optRisks} onChange={(e) => setOptRisks(e.target.value)} />
                  </label>
                </div>
                <div className="dc-row">
                  <button type="submit" className="dc-primary" data-testid="decision-option-save" disabled={busy}>
                    {t("decisions.detail.optionSave")}
                  </button>
                </div>
              </form>
            )}

            {decision.options.length === 0 ? (
              <p className="dc-muted">{t("decisions.detail.optionsEmpty")}</p>
            ) : (
              decision.options.map((opt) => {
                const latest = opt.versions[opt.versions.length - 1];
                const isChosen = decision.choice?.optionId === opt.id;
                const isAnchorOption = Boolean(resolvedTarget?.anchor && resolvedTarget.optionId === opt.id);
                const isHistoryOpen = Boolean(expandedHistory[opt.id] || isAnchorOption);
                const modifiedAdoption = decision.recommendations.find(
                  (r) => r.optionId === opt.id && r.adoptionLabel === "modified_then_adopted",
                );
                const matchedRecLabel = recommendationLabels.find(
                  (l) => l.optionId === opt.id && l.adoptionLabel === "modified_then_adopted",
                );
                return (
                  <div
                    key={opt.id}
                    className={`dc-subcard ${isChosen ? "chosen" : ""} ${isAnchorOption && resolvedTarget?.version === undefined ? "dc-anchor-focused" : ""}`}
                    data-testid={`decision-option-${opt.id}`}
                    data-anchor-focused={isAnchorOption && resolvedTarget?.version === undefined ? "true" : undefined}
                  >
                    <div className="dc-card-top">
                      <div className="dc-chip-row">
                        <strong>{opt.title}</strong>
                        <span className="dc-pill" data-testid={`option-version-${opt.id}`}>
                          {t("decisions.detail.chosenVersion", { version: opt.currentVersion })}
                        </span>
                        {modifiedAdoption && (
                          <span
                            className="dc-pill dc-modified-adopted-pill"
                            data-testid={`option-modified-adopted-${opt.id}`}
                          >
                            {t("decisions.adoption.modified_then_adopted")}
                            {matchedRecLabel?.preferencePair
                              ? ` (v${matchedRecLabel.preferencePair.recommendedVersion} → v${matchedRecLabel.preferencePair.finalVersion})`
                              : decision.choice?.optionVersion
                                ? ` (v${modifiedAdoption.optionVersion} → v${decision.choice.optionVersion})`
                                : ""}
                          </span>
                        )}
                      </div>
                      {!isClosed && (
                        <div className="dc-row">
                          <button
                            type="button"
                            className="dc-btn-inline"
                            data-testid={`option-edit-${opt.id}`}
                            onClick={() => startEditOption(opt)}
                          >
                            <Pencil size={16} aria-hidden />
                            <span>{t("decisions.detail.optionEdit")}</span>
                          </button>
                          <button
                            type="button"
                            className="dc-btn-inline"
                            onClick={() =>
                              void runAction(async () => {
                                const res = await decisionsApi.removeOption({
                                  decisionId: decision.id,
                                  optionId: opt.id,
                                });
                                setDecision(res.decision);
                              }, t("decisions.detail.statusUpdated"))
                            }
                          >
                            <Trash2 size={16} aria-hidden />
                            <span>{t("decisions.detail.optionRemove")}</span>
                          </button>
                        </div>
                      )}
                    </div>

                    {editingOptionId === opt.id ? (
                      <form
                        className="dc-inline-form"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void runAction(async () => {
                            const res = await decisionsApi.updateOption({
                              decisionId: decision.id,
                              optionId: opt.id,
                              title: editOptTitle.trim() || undefined,
                              summary: editOptSummary.trim() || undefined,
                              cost: editOptCost.trim() || undefined,
                            });
                            setDecision(res.decision);
                            setEditingOptionId(undefined);
                          }, t("decisions.detail.statusUpdated"));
                        }}
                      >
                        <label className="dc-field">
                          {t("decisions.detail.optionTitle")}
                          <input
                            type="text"
                            value={editOptTitle}
                            onChange={(e) => setEditOptTitle(e.target.value)}
                          />
                        </label>
                        <label className="dc-field">
                          {t("decisions.detail.optionSummary")}
                          <textarea
                            data-testid="decision-option-edit-summary"
                            value={editOptSummary}
                            onChange={(e) => setEditOptSummary(e.target.value)}
                          />
                        </label>
                        <label className="dc-field">
                          {t("decisions.detail.optionCost")}
                          <input
                            type="text"
                            value={editOptCost}
                            onChange={(e) => setEditOptCost(e.target.value)}
                          />
                        </label>
                        <div className="dc-row">
                          <button
                            type="submit"
                            className="dc-primary"
                            data-testid="decision-option-edit-save"
                            disabled={busy}
                          >
                            {t("decisions.detail.optionSaveVersion")}
                          </button>
                          <button type="button" className="dc-secondary" onClick={() => setEditingOptionId(undefined)}>
                            {t("decisions.new.cancel")}
                          </button>
                        </div>
                      </form>
                    ) : (
                      <>
                        {latest && <p style={{ margin: 0 }}>{latest.summary}</p>}
                        {latest?.cost && <small className="dc-muted">{latest.cost}</small>}
                        {latest?.risks && latest.risks.length > 0 && (
                          <div className="dc-chip-row">
                            {latest.risks.map((risk, idx) => (
                              <span key={idx} className="dc-pill">{risk}</span>
                            ))}
                          </div>
                        )}
                      </>
                    )}

                    {(opt.versions.length > 1 || isAnchorOption || opt.versions.some((v) => v.proposedByEvidenceId)) && (
                      <div>
                        <button
                          type="button"
                          className="dc-btn-inline"
                          onClick={() =>
                            setExpandedHistory((prev) => ({ ...prev, [opt.id]: !prev[opt.id] }))
                          }
                        >
                          {isHistoryOpen ? <ChevronDown size={16} aria-hidden /> : <ChevronRight size={16} aria-hidden />}
                          <span>{t("decisions.detail.optionVersions", { count: opt.versions.length })}</span>
                        </button>
                        {isHistoryOpen && (
                          <div className="dc-version-list">
                            {opt.versions.map((ver) => {
                              const isFocusedVersion = Boolean(
                                isAnchorOption && resolvedTarget?.version === ver.version,
                              );
                              return (
                                <div
                                  key={ver.id}
                                  className={`dc-version-row ${isFocusedVersion ? "dc-anchor-focused" : ""}`}
                                  data-testid={`decision-option-version-${opt.id}-v${ver.version}`}
                                  data-anchor-focused={isFocusedVersion ? "true" : undefined}
                                >
                                  <strong>{t("decisions.detail.optionVersionRow", { version: ver.version, summary: ver.summary })}</strong>
                                  {ver.cost ? ` · ${ver.cost}` : ""}
                                  {ver.proposedByEvidenceId && (
                                    <>
                                      {" · "}
                                      <a
                                        className="dc-anchor-link"
                                        href={decisionAnchorHref(
                                          { kind: "decision", decisionId: decision.id, optionId: opt.id, version: ver.version },
                                          { evidenceId: ver.proposedByEvidenceId },
                                        )}
                                      >
                                        {t("decisions.evidence.proposedByEvidence")}
                                      </a>
                                    </>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </section>

          {/* Forward-Only Extraction Batched Proposals Banner (BP92) */}
          <ExtractionProposalsBanner
            decision={decision}
            onEvidenceChanged={() => setEvidenceRefreshKey((k) => k + 1)}
          />

          {/* Decision Evidence & Provenance (BP89) */}
          <DecisionEvidencePanel
            decision={decision}
            workspaceId={workspaceId}
            currentUserId={currentUserId}
            locale={locale}
            focusedEvidenceId={resolvedTarget?.evidenceId}
            refreshKey={evidenceRefreshKey}
            onRecommendationLabelsLoaded={setRecommendationLabels}
            onDecisionRefresh={reload}
          />

          {/* Recommendations & Agent brief */}
          <section className="dc-section-box">
            <div className="dc-row" style={{ justifyContent: "space-between" }}>
              <h2 style={{ margin: 0 }}>{t("decisions.detail.recommendationsHeading")}</h2>
              {!isClosed && decision.options.length > 0 && (
                <button
                  type="button"
                  className="dc-secondary dc-btn-inline"
                  onClick={() => setShowRecommend(!showRecommend)}
                >
                  <Plus size={16} aria-hidden />
                  <span>{t("decisions.detail.addRecommendToggle")}</span>
                </button>
              )}
            </div>

            {(agentBrief?.summary || proposedRationale?.text) && (
              <div className="dc-subcard">
                <div className="dc-chip-row">
                  <strong>{t("decisions.detail.agentBriefHeading")}</strong>
                  {(agentBrief?.aiGenerated || proposedRationale?.aiGenerated) && (
                    <span className="dc-pill dc-ai-mark">{t("decisions.detail.aiBadge")}</span>
                  )}
                </div>
                {agentBrief?.summary && <p style={{ margin: 0 }}>{agentBrief.summary}</p>}
                {proposedRationale?.text && (
                  <p className="dc-muted" style={{ margin: 0 }}>
                    <strong>{t("decisions.detail.proposedRationale")}:</strong> {proposedRationale.text}
                  </p>
                )}
              </div>
            )}

            {showRecommend && !isClosed && decision.options.length > 0 && (
              <form
                className="dc-inline-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!recOptionId) return;
                  const pct = Number(recConfidence);
                  const confidence = Number.isFinite(pct) ? Math.max(0, Math.min(1, pct / 100)) : undefined;
                  void runAction(async () => {
                    const res = await decisionsApi.recommend({
                      decisionId: decision.id,
                      optionId: recOptionId,
                      ...(confidence !== undefined ? { confidence } : {}),
                      ...(recWhatChanges.trim() ? { whatWouldChangeIt: recWhatChanges.trim() } : {}),
                    });
                    setDecision(res.decision);
                    setRecWhatChanges("");
                    setShowRecommend(false);
                  }, t("decisions.detail.statusUpdated"));
                }}
              >
                <label className="dc-field">
                  {t("decisions.detail.recommendOption")}
                  <SelectControl value={recOptionId} onChange={(e) => setRecOptionId(e.target.value)}>
                    {decision.options.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.title} ({t("decisions.detail.chosenVersion", { version: opt.currentVersion })})
                      </option>
                    ))}
                  </SelectControl>
                </label>
                <label className="dc-field">
                  {t("decisions.detail.recommendConfidence")}
                  <input
                    type="number"
                    min={0}
                    max={100}
                    value={recConfidence}
                    onChange={(e) => setRecConfidence(e.target.value)}
                  />
                </label>
                <label className="dc-field">
                  {t("decisions.detail.recommendWhatChanges")}
                  <input
                    type="text"
                    value={recWhatChanges}
                    onChange={(e) => setRecWhatChanges(e.target.value)}
                  />
                </label>
                <div className="dc-row">
                  <button type="submit" className="dc-primary" disabled={busy}>
                    {t("decisions.detail.recommendSubmit")}
                  </button>
                </div>
              </form>
            )}

            {decision.recommendations.length === 0 ? (
              <p className="dc-muted">{t("decisions.detail.recommendationsEmpty")}</p>
            ) : (
              decision.recommendations.map((rec, idx) => (
                <div key={`${rec.optionId}-${rec.createdAt}-${idx}`} className="dc-subcard">
                  <div className="dc-chip-row">
                    <strong>{optionTitleById.get(rec.optionId) ?? rec.optionId}</strong>
                    <span className="dc-pill">{t("decisions.detail.chosenVersion", { version: rec.optionVersion })}</span>
                    {rec.byKind === "agent" && <span className="dc-pill dc-ai-mark">{t("decisions.detail.aiBadge")}</span>}
                    {rec.onBehalfOf && (
                      <span className="dc-pill">{t("decisions.detail.onBehalfOf", { user: rec.onBehalfOf })}</span>
                    )}
                    {rec.adoptionLabel && (
                      <span className="dc-pill">{t(`decisions.adoption.${rec.adoptionLabel}`)}</span>
                    )}
                  </div>
                  <div className="dc-card-meta">
                    <span>{rec.by}</span>
                    {rec.confidence !== undefined && (
                      <span>{t("decisions.detail.confidenceValue", { percent: Math.round(rec.confidence * 100) })}</span>
                    )}
                  </div>
                  {rec.whatWouldChangeIt && (
                    <p className="dc-muted" style={{ margin: 0 }}>
                      {t("decisions.detail.whatWouldChangeLabel", { text: rec.whatWouldChangeIt })}
                    </p>
                  )}
                </div>
              ))
            )}
          </section>

          {/* Pinned materials */}
          <section className="dc-section-box">
            <div className="dc-row" style={{ justifyContent: "space-between" }}>
              <h2 style={{ margin: 0 }}>{t("decisions.detail.materialsHeading")}</h2>
              {!isClosed && (
                <button
                  type="button"
                  className="dc-secondary dc-btn-inline"
                  onClick={() => setShowAddMaterial(!showAddMaterial)}
                >
                  <Plus size={16} aria-hidden />
                  <span>{t("decisions.detail.attachMaterialToggle")}</span>
                </button>
              )}
            </div>

            {pickingMaterial && !isClosed && <FilePicker title={t("workspace.openAFile")} protectedFiles onClose={() => setPickingMaterial(false)}
              onPick={({ files: [file] }) => { setMatFile(file.id); setMatTitle(file.name); setMatKind("document"); setPickingMaterial(false); }}/>}
            {showAddMaterial && !isClosed && (
              <form
                className="dc-inline-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!matTitle.trim()) return;
                  void runAction(async () => {
                    await decisionsApi.attachMaterial({
                      decisionId: decision.id,
                      kind: matKind,
                      ...(matFile ? { sourceResourceType: FILE_RESOURCE_TYPE, sourceResourceId: matFile } : {}),
                      title: matTitle.trim(),
                    });
                    setMatTitle("");
                    setMatFile(undefined);
                    setShowAddMaterial(false);
                    await reload();
                  }, t("decisions.detail.statusUpdated"));
                }}
              >
                <label className="dc-field">
                  {t("decisions.detail.materialKind")}
                  <SelectControl value={matKind} onChange={(e) => setMatKind(e.target.value as DecisionMaterialKind)}>
                    {DECISION_MATERIAL_KINDS.map((k) => (
                      <option key={k} value={k}>{t(`decisions.detail.materialKind.${k}`)}</option>
                    ))}
                  </SelectControl>
                </label>
                <button type="button" className="dc-secondary" onClick={() => setPickingMaterial(true)}>{t("workspace.openAFile")}</button>
                <label className="dc-field">
                  {t("decisions.detail.materialTitle")}
                  <input type="text" required value={matTitle} onChange={(e) => setMatTitle(e.target.value)} />
                </label>
                <div className="dc-row">
                  <button type="submit" className="dc-primary" disabled={busy}>
                    {t("decisions.detail.materialAttach")}
                  </button>
                </div>
              </form>
            )}

            {decision.materials.length === 0 ? (
              <p className="dc-muted">{t("decisions.detail.materialsEmpty")}</p>
            ) : (
              decision.materials.map((mat) => {
                const restricted = mat.title === "Restricted material" && !mat.pinned;
                const matHref = !restricted
                  ? (mat.pinned
                    ? passageAnchorHref(mat.pinned.resource, mat.pinned.anchor, mat.pinned.revision ? { revision: mat.pinned.revision } : undefined)
                    : (mat.externalRecord?.href ?? (mat.sourceResourceType === FILE_RESOURCE_TYPE && mat.sourceResourceId
                      ? "#/file/" + encodeURIComponent(mat.sourceResourceId)
                      : undefined)))
                  : undefined;
                return (
                  <div
                    key={mat.id}
                    className={`dc-subcard ${restricted ? "restricted" : ""}`}
                    data-testid={`decision-material-${mat.id}`}
                  >
                    <div className="dc-card-top">
                      <div className="dc-chip-row">
                        {restricted ? <Lock size={16} aria-hidden /> : <LinkIcon size={16} aria-hidden />}
                        {matHref ? (
                          <a href={matHref} style={{ fontWeight: 600 }} data-testid={`decision-material-link-${mat.id}`}>
                            {mat.title}
                          </a>
                        ) : (
                          <strong>{restricted ? t("decisions.detail.materialRestricted") : mat.title}</strong>
                        )}
                        <span className="dc-pill">{t(`decisions.detail.materialKind.${mat.kind}`)}</span>
                        {mat.stale && <span className="dc-pill dc-state-carrying_out">{t("decisions.detail.materialStale")}</span>}
                      </div>
                      {!isClosed && !restricted && (
                        <button
                          type="button"
                          onClick={() =>
                            void runAction(async () => {
                              const res = await decisionsApi.detachMaterial({
                                decisionId: decision.id,
                                materialId: mat.id,
                              });
                              setDecision(res.decision);
                            }, t("decisions.detail.statusUpdated"))
                          }
                        >
                          {t("decisions.detail.materialDetach")}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </section>

          {/* Linked actions */}
          <section className="dc-section-box">
            <div className="dc-row" style={{ justifyContent: "space-between" }}>
              <h2 style={{ margin: 0 }}>{t("decisions.detail.actionsHeading")}</h2>
              <button
                type="button"
                className="dc-secondary dc-btn-inline"
                onClick={() => setShowLinkAction(!showLinkAction)}
              >
                <Plus size={16} aria-hidden />
                <span>{t("decisions.detail.linkActionToggle")}</span>
              </button>
            </div>
            {showLinkAction && (
              <form
                className="dc-inline-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!actTitle.trim()) return;
                  void runAction(async () => {
                    await decisionsApi.linkAction({
                      decisionId: decision.id,
                      kind: actKind,
                      title: actTitle.trim(),
                    });
                    setActTitle("");
                    setShowLinkAction(false);
                    await reload();
                  }, t("decisions.detail.statusUpdated"));
                }}
              >
                <label className="dc-field">
                  {t("decisions.detail.actionKind")}
                  <SelectControl value={actKind} onChange={(e) => setActKind(e.target.value as DecisionActionKind)}>
                    {DECISION_ACTION_KINDS.map((k) => (
                      <option key={k} value={k}>{t(`decisions.detail.actionKind.${k}`)}</option>
                    ))}
                  </SelectControl>
                </label>
                <label className="dc-field">
                  {t("decisions.detail.actionTitle")}
                  <input type="text" required value={actTitle} onChange={(e) => setActTitle(e.target.value)} />
                </label>
                <div className="dc-row">
                  <button type="submit" className="dc-primary" disabled={busy}>
                    {t("decisions.detail.actionLinkSubmit")}
                  </button>
                </div>
              </form>
            )}
            {decision.actions.length === 0 ? (
              <p className="dc-muted">{t("decisions.detail.actionsEmpty")}</p>
            ) : (
              decision.actions.map((act) => (
                <div key={act.id} className="dc-subcard">
                  <div className="dc-chip-row">
                    <strong>{act.title}</strong>
                    <span className="dc-pill">{t(`decisions.detail.actionKind.${act.kind}`)}</span>
                    <span className="dc-pill">{t(`decisions.actionStatus.${act.status}`)}</span>
                  </div>
                </div>
              ))
            )}
          </section>
        </div>

        {/* Right rail: Decide box, Context Completeness, Metadata */}
        <aside className="dc-stack">
          {!isClosed && (
            <section className="dc-section-box dc-section-tonal" data-testid="decision-decide-box">
              <h2>{t("decisions.detail.decideHeading")}</h2>
              <form
                className="dc-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  const conditions = conditionsText
                    .split("\n")
                    .map((line) => line.trim())
                    .filter(Boolean);
                  void runAction(async () => {
                    const selectedOpt = decision.options.find((o) => o.id === chosenOptionId);
                    const updated = await decisionsApi.decide({
                      decisionId: decision.id,
                      optionId: chosenOptionId,
                      ...(selectedOpt ? { optionVersion: selectedOpt.currentVersion } : {}),
                      ...(rationale.trim() ? { rationale: rationale.trim() } : {}),
                      ...(rationaleDraftedByAi ? { rationaleDraftedByAi: true } : {}),
                      ...(rationaleEditedByUser ? { rationaleEditedByUser: true } : {}),
                      ...(rationaleOutputId ? { rationaleOutputId } : {}),
                      ...(conditions.length ? { conditions } : {}),
                      scope: decideScope,
                    });
                    setDecision(updated);
                    setRationale("");
                    setRationaleDraftedByAi(false);
                    setRationaleEditedByUser(false);
                    setRationaleOutputId(undefined);
                    setConditionsText("");
                    await reload();
                  }, t("decisions.detail.statusDecided"));
                }}
              >
                <label className="dc-field">
                  {t("decisions.detail.chooseOption")}
                  <SelectControl
                    data-testid="decision-decide-option"
                    value={chosenOptionId}
                    onChange={(e) => setChosenOptionId(e.target.value)}
                  >
                    {decision.options.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.title} ({t("decisions.detail.chosenVersion", { version: opt.currentVersion })})
                      </option>
                    ))}
                    <option value="none">{t("decisions.detail.optionNone")}</option>
                  </SelectControl>
                </label>
                <div className="dc-field">
                  <div className="dc-row" style={{ justifyContent: "space-between" }}>
                    <label htmlFor="dc-decide-rationale-input" className="dc-row" style={{ gap: 6 }}>
                      <span>{t("decisions.detail.rationaleLabel")}</span>
                      {(decision.fields?.rationaleRequired === true ||
                        (decision.fields?.typeConfig as { rationaleRequired?: boolean } | undefined)?.rationaleRequired === true ||
                        (decision.fields?.decisionType as { rationaleRequired?: boolean } | undefined)?.rationaleRequired === true) && (
                        <span className="dc-pill dc-state-carrying_out" data-testid="decision-rationale-required-hint">
                          {t("decisions.rationale.requiredBadge")}
                        </span>
                      )}
                      {rationaleDraftedByAi && !rationaleEditedByUser && (
                        <span className="dc-pill dc-ai-mark">{t("decisions.detail.aiBadge")}</span>
                      )}
                    </label>
                    {modelsConfigured && (
                      <button
                        type="button"
                        className="dc-secondary dc-btn-inline"
                        data-testid="decision-rationale-draft-btn"
                        disabled={busy || rationaleDrafting}
                        onClick={() => {
                          setRationaleDrafting(true);
                          setError("");
                          const selectedOpt = decision.options.find((o) => o.id === chosenOptionId);
                          void decisionBriefApi
                            .draftRationale({
                              decisionId: decision.id,
                              ...(selectedOpt ? { optionId: selectedOpt.id, optionVersion: selectedOpt.currentVersion } : {}),
                            })
                            .then((draft) => {
                              setRationale(draft.rationaleText);
                              setRationaleDraftedByAi(true);
                              setRationaleEditedByUser(false);
                              setRationaleOutputId(draft.outputId);
                            })
                            .catch((failure) => setError(errorText(failure)))
                            .finally(() => setRationaleDrafting(false));
                        }}
                      >
                        <AgentEntryMark size={14}/>
                        <span>
                          {rationaleDrafting ? t("decisions.rationale.drafting") : t("decisions.rationale.draftButton")}
                        </span>
                      </button>
                    )}
                  </div>
                  <textarea
                    id="dc-decide-rationale-input"
                    data-testid="decision-decide-rationale"
                    value={rationale}
                    placeholder={t("decisions.detail.rationalePlaceholder")}
                    onChange={(e) => {
                      setRationale(e.target.value);
                      if (rationaleDraftedByAi) setRationaleEditedByUser(true);
                    }}
                  />
                </div>
                <label className="dc-field">
                  {t("decisions.detail.conditionsLabel")}
                  <textarea value={conditionsText} onChange={(e) => setConditionsText(e.target.value)} />
                </label>
                <label className="dc-field">
                  {t("decisions.detail.scope")}
                  <SelectControl value={decideScope} onChange={(e) => setDecideScope(e.target.value as DecisionScope)}>
                    {DECISION_SCOPES.map((sc) => (
                      <option key={sc} value={sc}>{t(`decisions.scope.${sc}`)}</option>
                    ))}
                  </SelectControl>
                </label>
                <button
                  type="submit"
                  className="dc-primary"
                  data-testid="decision-decide-submit"
                  disabled={busy}
                >
                  {t("decisions.detail.decideSubmit")}
                </button>
              </form>
            </section>
          )}

          {policiesEnabled && (
            <PolicyPinSection
              decisionId={decision.id}
              canEdit={canEditDecision && decision.state !== "withdrawn"}
              locale={locale}
              onChanged={() => void reload()}
            />
          )}

          <DecisionReviewPanel
            decisionId={decision.id}
            decisionState={decision.state}
            canReview={canReviewDecision}
            onReviewed={() => void reload()}
          />

          {governanceEnabled && (
            <ContextCompletenessCard
              decisionId={decision.id}
              refreshKey={decision.version}
            />
          )}

          <section className="dc-section-box">
            <h3>{t("decisions.detail.meta")}</h3>
            <dl className="dc-dl">
              <div>
                <dt>{t("decisions.detail.type")}</dt>
                <dd>{decision.typeId ? typeNames.get(decision.typeId) ?? decision.typeId : t("decisions.detail.none")}</dd>
              </div>
              <div>
                <dt>{t("decisions.detail.owner")}</dt>
                <dd><PersonChip id={decision.ownerId}/></dd>
              </div>
              <div>
                <dt>{t("decisions.detail.deciders")}</dt>
                <dd className="dc-chip-row">{decision.deciderIds.length ? decision.deciderIds.map((id) => <PersonChip key={id} id={id}/>) : t("decisions.detail.none")}</dd>
              </div>
              <div>
                <dt>{t("decisions.detail.deadline")}</dt>
                <dd>{decision.time.deadlineAt ? formatIso(decision.time.deadlineAt, locale) : t("decisions.detail.none")}</dd>
              </div>
              <div>
                <dt>{t("decisions.detail.scope")}</dt>
                <dd>{t(`decisions.scope.${decision.scope}`)}</dd>
              </div>
              <div>
                <dt>{t("decisions.detail.reversibility")}</dt>
                <dd>{t(`decisions.reversibility.${decision.reversibility}`)}</dd>
              </div>
            </dl>
          </section>
        </aside>
      </div>
      )}
    </div>
  );
}
