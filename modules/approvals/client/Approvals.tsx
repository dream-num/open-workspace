import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { capabilityText } from "@open-workspace/client-core/capabilities";
import { displayMoney } from "@open-workspace/client-core/localization";
import { displayDate } from "@open-workspace/client-core/model";
import { useEffect, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import type { AppPageProps, EmbeddedPageProps } from "@open-workspace/client-core/apps";
import { PageSurface } from "@open-workspace/client-core/frames/PageSurface";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useSidebarHeaderAction } from "@open-workspace/client-core/interface";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import {
  Check, CircleCheckBig, Clock3, Copy, ExternalLink, FilePlus, LayoutTemplate, Send, Settings, X,
} from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  approvalRequestStatuses,
  approvalSubjectKinds,
  type ApprovalHubItem,
  type ApprovalHubView,
  type ApprovalRequestStatus,
  type ApprovalStarterTemplate,
  type ApprovalSubjectKind,
  type ApprovalTemplateView,
} from "@open-workspace/core/approvals";
import { savedStarterText } from "@open-workspace/core/approval-starters";
import { DateField } from "./DateField";
import { approvalsApi } from "./api";
import { DelegationModal } from "./DelegationModal";
import { RequestDetail } from "./RequestDetail";
import { RequestModal } from "./RequestModal";
import { TemplateDesigner } from "./TemplateDesigner";
import "./approvals.css";

function formatTime(ts: number, locale: string) {
  return displayDate(ts, locale, { dateStyle: "medium", timeStyle: "short" });
}

export default function Approvals({ app, route }: AppPageProps) {
  return <ApprovalInbox app={app} base="/approvals" route={route}/>;
}

export function ApprovalInbox({ app, base, route }: EmbeddedPageProps & { app?: AppPageProps["app"] }) {
  const embedded = !app;
  const t = useT();
  const headerAction = useSidebarHeaderAction();
  const locale = useLocale();
  const session = useSession();
  const role = session?.principal?.workspace?.role;
  const baseCanManage =
    role === "owner" ||
    role === "admin" ||
    Boolean(session?.principal?.scopes?.includes("admin"));
  const [canManageFromServer, setCanManageFromServer] = useState(false);
  const canManage = baseCanManage || canManageFromServer;

  const [pathPart, queryPart = ""] = route.split("?");
  const segment = pathPart.slice(base.length + 1).split("/")[0];
  const isTemplatesRoute = segment === "templates";
  const initialStarterSlug = new URLSearchParams(queryPart).get("starter") ?? undefined;
  const detailId = segment && segment !== "templates" ? decodeURIComponent(segment) : "";

  const [view, setView] = useState<ApprovalHubView>("awaiting_me");
  const [kindFilter, setKindFilter] = useState<ApprovalSubjectKind | "">("");
  const [stateFilter, setStateFilter] = useState<ApprovalRequestStatus | "">(embedded ? "pending" : "");
  const [templateFilter, setTemplateFilter] = useState("");
  const [personFilter, setPersonFilter] = useState<{ id: string; name: string } | null>(null);
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");

  const [items, setItems] = useState<ApprovalHubItem[]>([]);
  const [awaitingCount, setAwaitingCount] = useState(0);
  const [templates, setTemplates] = useState<ApprovalTemplateView[]>([]);
  const [starters, setStarters] = useState<ApprovalStarterTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);

  const [newModalTemplateId, setNewModalTemplateId] = useState<string | null>(null);
  const [delegationOpen, setDelegationOpen] = useState(false);

  function go(hash: string) {
    window.location.hash = hash;
  }

  function refreshAll() {
    setRefreshTick((n) => n + 1);
  }

  // Old Studio bookmarks still open the same template in the full center.
  useEffect(() => {
    if (embedded && isTemplatesRoute) window.location.replace(`#/approvals/templates${queryPart ? `?${queryPart}` : ""}`);
  }, [embedded, isTemplatesRoute, queryPart]);

  useEffect(() => {
    if (embedded) return;
    let live = true;
    void Promise.all([
      approvalsApi.listTemplates({ includeAll: true }),
      approvalsApi.listStarters(),
      approvalsApi.listHub({ view: "awaiting_me", state: "pending", limit: 100 }),
    ])
      .then(([tplRes, starterRes, awaitingRes]) => {
        if (!live) return;
        setTemplates(tplRes.templates);
        setCanManageFromServer(Boolean(tplRes.canManageTemplates));
        setStarters(starterRes.starters);
        if (awaitingRes) setAwaitingCount(awaitingRes.items.length);
      })
      .catch(() => {
        /* Handled by primary hub query */
      });
    return () => {
      live = false;
    };
  }, [baseCanManage, embedded, refreshTick]);

  // Load unified hub list whenever view/filters change
  useEffect(() => {
    if (isTemplatesRoute || detailId) return;
    let live = true;
    setLoading(true);
    setError("");
    const parsedFrom = dateFrom ? Date.parse(`${dateFrom}T00:00:00Z`) : undefined;
    const parsedTo = dateTo ? Date.parse(`${dateTo}T23:59:59Z`) : undefined;
    approvalsApi
      .listHub({
        view,
        ...(kindFilter ? { kind: kindFilter } : {}),
        ...(stateFilter ? { state: stateFilter } : {}),
        ...(templateFilter ? { templateId: templateFilter } : {}),
        ...(personFilter ? { personId: personFilter.id } : {}),
        ...(parsedFrom && !Number.isNaN(parsedFrom) ? { dateFrom: parsedFrom } : {}),
        ...(parsedTo && !Number.isNaN(parsedTo) ? { dateTo: parsedTo } : {}),
      })
      .then((res) => {
        if (live) {
          setItems(res.items);
          setLoading(false);
        }
      })
      .catch((cause) => {
        if (live) {
          setError(errorText(cause));
          setLoading(false);
        }
      });
    return () => {
      live = false;
    };
  }, [embedded, view, kindFilter, stateFilter, templateFilter, personFilter, dateFrom, dateTo, isTemplatesRoute, detailId, refreshTick]);

  async function quickDecide(item: ApprovalHubItem, decision: "approved" | "declined") {
    setBusyId(item.id);
    setError("");
    setNotice("");
    try {
      if (item.kind === "template") {
        await approvalsApi.decideRequest({ id: item.id, decision });
      } else if (item.kind === "file") {
        await approvalsApi.decideFileApproval({ id: item.subjectRefId, decision });
      } else if (item.kind === "flow") {
        await approvalsApi.decideFlowApproval({ id: item.subjectRefId, decision });
      } else {
        await approvalsApi.decideWorkspaceRequest({
          id: item.ap3RequestId ?? item.subjectRefId,
          decision,
        });
      }
      setNotice(decision === "approved" ? t("approvals.notice.approved") : t("approvals.notice.declined"));
      refreshAll();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusyId("");
    }
  }

  function openHubView(nextView: ApprovalHubView) {
    setView(nextView);
    setNotice("");
    setError("");
    if (isTemplatesRoute || detailId) go(`#${base}`);
  }

  if (embedded && isTemplatesRoute) return null;

  return (
    <PageSurface
      mode="workspace"
      app={app}
      className={embedded ? undefined : "ph ap-page"}
      chrome={{ bodyClassName: "ap-layout" }}
      sidebarAction={!embedded && headerAction ? (
        <IconButton icon={FilePlus} size="sm" label={t("approvals.nav.newRequest")} onClick={() => setNewModalTemplateId("")}/>
      ) : undefined}
      sidebar={!embedded && (
        <nav className="ap-nav" aria-label={t("approvals.nav.label")}>
          {!headerAction && (
            <button
              type="button"
              className="ap-create"
              onClick={() => setNewModalTemplateId("")}
            >
              <span>{t("approvals.nav.newRequest")}</span>
            </button>
          )}

          <button
            type="button"
            className={!isTemplatesRoute && !detailId && view === "awaiting_me" ? "ap-active" : undefined}
            onClick={() => openHubView("awaiting_me")}
          >
            <Clock3 size={18} filled={!isTemplatesRoute && !detailId && view === "awaiting_me"} />
            <span>{t("approvals.view.awaiting_me")}</span>
            {awaitingCount > 0 && <span className="ap-badge-count">{awaitingCount}</span>}
          </button>

          <button
            type="button"
            className={!isTemplatesRoute && !detailId && view === "sent" ? "ap-active" : undefined}
            onClick={() => openHubView("sent")}
          >
            <Send size={18} filled={!isTemplatesRoute && !detailId && view === "sent"} />
            <span>{t("approvals.view.sent")}</span>
          </button>

          <button
            type="button"
            className={!isTemplatesRoute && !detailId && view === "decided_by_me" ? "ap-active" : undefined}
            onClick={() => openHubView("decided_by_me")}
          >
            <CircleCheckBig size={18} filled={!isTemplatesRoute && !detailId && view === "decided_by_me"} />
            <span>{t("approvals.view.decided_by_me")}</span>
          </button>

          <button
            type="button"
            className={!isTemplatesRoute && !detailId && view === "copied_to_me" ? "ap-active" : undefined}
            onClick={() => openHubView("copied_to_me")}
          >
            <Copy size={18} />
            <span>{t("approvals.view.copied_to_me")}</span>
          </button>

          <button
            type="button"
            className={!isTemplatesRoute && !detailId && view === "all" ? "ap-active" : undefined}
            onClick={() => openHubView("all")}
          >
            <Check size={18} />
            <span>{t("approvals.view.all")}</span>
          </button>

          <div className="ap-nav-divider" />

          <button
            type="button"
            className={isTemplatesRoute ? "ap-active" : undefined}
            onClick={() => go(`#${base}/templates`)}
          >
            <LayoutTemplate size={18} />
            <span>{t("approvals.nav.templates")}</span>
          </button>

          <button type="button" onClick={() => setDelegationOpen(true)}>
            <Settings size={18} filled={delegationOpen} />
            <span>{t("approvals.nav.delegations")}</span>
          </button>
        </nav>
      )}
      overlays={<>
        {newModalTemplateId !== null && (
          <RequestModal
            templates={templates}
            onOpenTemplates={canManage ? () => {
              setNewModalTemplateId(null);
              go(`#${base}/templates`);
            } : undefined}
            initialTemplateId={newModalTemplateId || undefined}
            onClose={() => setNewModalTemplateId(null)}
            onCreated={(created) => {
              setNewModalTemplateId(null);
              refreshAll();
              go(`#${base}/${encodeURIComponent(created.id)}`);
            }}
          />
        )}

        {delegationOpen && (
          <DelegationModal
            templates={templates}
            onClose={() => setDelegationOpen(false)}
          />
        )}
      </>}
    >
        <main className={embedded ? "ap-panel ap-inbox" : "ap-panel"}>
          {detailId ? (
            <RequestDetail
              id={detailId}
              onBack={() => go(`#${base}`)}
              onChanged={refreshAll}
            />
          ) : isTemplatesRoute ? (
            <TemplateDesigner
              templates={templates}
              starters={starters}
              canManage={canManage}
              initialEditId={new URLSearchParams(queryPart).get("edit") ?? undefined}
              initialStarterSlug={initialStarterSlug}
              onRefresh={refreshAll}
              onStartRequest={(tplId) => setNewModalTemplateId(tplId)}
            />
          ) : (
            <>
              <div className="ap-panel-head">
                <h1>{t(`approvals.view.${view}`)}</h1>
                {embedded ? (
                  <a className="ap-btn-inline" href="#/approvals">
                    {t("approvals.inbox.open")} <ExternalLink size={16} />
                  </a>
                ) : (
                  <button type="button" className="ap-primary ap-btn-inline" onClick={() => setNewModalTemplateId("")}>
                    {t("approvals.nav.newRequest")}
                  </button>
                )}
              </div>

              <div className="ap-filters">
                <label>
                  <span className={embedded ? "sr-only" : undefined}>{t("approvals.filter.kind")}</span>
                  <SelectControl value={kindFilter} onChange={(e) => setKindFilter(e.target.value as ApprovalSubjectKind | "")}>
                    <option value="">{t("approvals.filter.all")}</option>
                    {approvalSubjectKinds.map((k) => (
                      <option key={k} value={k}>
                        {t(`approvals.subject.${k}`)}
                      </option>
                    ))}
                  </SelectControl>
                </label>

                {!embedded && <>
                  <label>
                    <span>{t("approvals.filter.state")}</span>
                    <SelectControl value={stateFilter} onChange={(e) => setStateFilter(e.target.value as ApprovalRequestStatus | "")}>
                      <option value="">{t("approvals.filter.all")}</option>
                      {approvalRequestStatuses.map((s) => (
                        <option key={s} value={s}>
                          {t(`approvals.status.${s}`)}
                        </option>
                      ))}
                    </SelectControl>
                  </label>

                  <label>
                    <span>{t("approvals.filter.template")}</span>
                    <SelectControl value={templateFilter} onChange={(e) => setTemplateFilter(e.target.value)}>
                      <option value="">{t("approvals.filter.all")}</option>
                      {templates.map((tpl) => (
                        <option key={tpl.id} value={tpl.id}>
                          {savedStarterText(tpl.slug, "name", tpl.name, locale)}
                        </option>
                      ))}
                    </SelectControl>
                  </label>

                  <label>
                    <span>{t("approvals.filter.from")}</span>
                    <DateField value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} />
                  </label>

                  <label>
                    <span>{t("approvals.filter.to")}</span>
                    <DateField value={dateTo} onChange={(e) => setDateTo(e.target.value)} />
                  </label>

                  <div className="ap-filter-person">
                    <span>{t("approvals.filter.person")}</span>
                    {personFilter ? (
                      <span className="ap-pill">
                        <PersonChip id={personFilter.id} name={personFilter.name} size={22}/>
                        <button
                          type="button"
                          aria-label={t("approvals.filter.clearPerson")}
                          style={{ padding: 2 }}
                          onClick={() => setPersonFilter(null)}
                        >
                          <X size={14} />
                        </button>
                      </span>
                    ) : (
                      <PeoplePicker
                        label={t("approvals.filter.person")}
                        placeholder={t("approvals.filter.personPlaceholder")}
                        kinds={["person"]}
                        onPick={(entry) => setPersonFilter({ id: entry.id, name: entry.name })}
                      />
                    )}
                  </div>
                </>}
              </div>

              {error && (
                <p role="alert" className="ap-error">
                  {error}
                </p>
              )}
              {notice && <p className="ap-notice">{notice}</p>}

              {loading ? (
                <LoadingBar label={t("approvals.loading")}/>
              ) : items.length === 0 ? (
                <div className="ap-empty">
                  {embedded && <CircleCheckBig size={48}/>}
                  <h2>{t(embedded && stateFilter === "pending" ? "approvals.inbox.noPending" : "approvals.empty.title")}</h2>
                  <p className="ap-muted">{t(embedded && stateFilter === "pending" ? "approvals.inbox.pendingHint" : "approvals.empty.body")}</p>
                </div>
              ) : (
                <div className="ap-list">
                  {items.map((item) => (
                    <article key={item.id} className="ap-card">
                      <div className="ap-card-top">
                        <div className="ap-row">
                          <span className="ap-pill">{t(`approvals.subject.${item.kind}`)}</span>
                          <span className={`ap-pill ap-pill-status-${item.status}`}>
                            {t(`approvals.status.${item.status}`)}
                          </span>
                          {item.kind === "template" ? (
                            <a
                              className="ap-card-title"
                              href={`#${base}/${encodeURIComponent(item.id)}`}
                            >
                              {item.title}
                            </a>
                          ) : (
                            <a className="ap-card-title ap-btn-inline" href={item.link}>
                              <span>{item.kind === "agent" ? capabilityText(t, item.title) : item.title}</span>
                              <ExternalLink size={16} />
                            </a>
                          )}
                        </div>

                        <div className="ap-card-actions">
                          {item.canDecide && (
                            <>
                              <button
                                type="button"
                                className="ap-primary ap-btn-inline"
                                disabled={busyId === item.id}
                                onClick={() => quickDecide(item, "approved")}
                              >
                                <Check size={16} />
                                {t("approvals.action.approve")}
                              </button>
                              <button
                                type="button"
                                className="ap-danger ap-btn-inline"
                                disabled={busyId === item.id}
                                onClick={() => quickDecide(item, "declined")}
                              >
                                <X size={16} />
                                {t("approvals.action.decline")}
                              </button>
                            </>
                          )}
                          {item.kind === "template" && (
                            <button
                              type="button"
                              className="ap-secondary"
                              onClick={() => go(`#${base}/${encodeURIComponent(item.id)}`)}
                            >
                              {t("approvals.action.open")}
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="ap-card-meta">
                        <span>{t("approvals.detail.requester", { name: item.requester.name })}</span>
                        {item.templateName && <span>{item.templateName}</span>}
                        {item.currentStepLabel && <span>{item.currentStepLabel}</span>}
                        {item.amount !== undefined && (
                          <strong>
                            {displayMoney(item.amount, item.currency ?? "USD")}
                          </strong>
                        )}
                        <span>{formatTime(item.updatedAt, locale)}</span>
                      </div>

                      {item.summary && item.summary !== item.title && <p className="ap-muted">{item.kind === "agent" ? capabilityText(t, item.summary) : item.summary}</p>}
                    </article>
                  ))}
                </div>
              )}
            </>
          )}
        </main>
    </PageSurface>
  );
}
