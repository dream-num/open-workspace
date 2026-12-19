import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { adminPrivilegeIds } from "@open-workspace/core/admin-privileges";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import type { SetupStepProps } from "@open-workspace/client-core/setup";
import {
  localizeStarterPackText,
  previewStarterPack,
  STARTER_PACKS,
  starterPackById,
  starterPackCapabilities,
  starterPackComponents,
  type AppliedStarterPack,
  type StarterPackComponent,
  type StarterPackId,
  type StarterPackLocalizedText,
  type StarterPackPreview,
} from "@open-workspace/core/starter-packs";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { capability, Failure, Heading, useDate, useReader, useRefusal } from "./shared";

/*
 * O5 Workspace Starter Packs (2026-12-08 Plan Part 0 / Z.10 / Z.16 Policies Drive / M.9 Simulated Company):
 * - Setup wizard step (`default` export `SetupStarterPack`)
 * - Reusable Admin manager & 1-click cleanup panel (`StarterPackManager`, `StarterPackAdminPage`)
 *
 * Defaults to Clean Slate (`blank`) so administrators are never pressured, supports selective per-component
 * preview and application with zero AI model required (BP70), and tracks every created item for safe removal.
 */

type StarterPackCategory =
  | "all"
  | "general"
  | "finance-legal"
  | "operations"
  | "industry"
  | "demo";

const CATEGORIES: readonly StarterPackCategory[] = [
  "all",
  "general",
  "finance-legal",
  "operations",
  "industry",
  "demo",
];

const PACK_CATEGORY: Record<StarterPackId, Exclude<StarterPackCategory, "all">> = {
  blank: "general",
  "small-team": "general",
  "hr-admin": "general",
  finance: "finance-legal",
  "legal-procurement": "finance-legal",
  engineering: "operations",
  "sales-support": "operations",
  "consulting-agency": "operations",
  "marketing-brand": "operations",
  manufacturing: "industry",
  "retail-ops": "industry",
  "logistics-supply": "industry",
  "construction-engineering": "industry",
  "healthcare-clinic": "industry",
  "education-training": "industry",
  "simulated-company": "demo",
};

interface StarterPackSummaryRow {
  id: StarterPackId;
  name: StarterPackLocalizedText;
  tagline: StarterPackLocalizedText;
  description: StarterPackLocalizedText;
  audience: StarterPackLocalizedText;
  defaultComponents: StarterPackComponent[];
  simulatedCompanyId?: string;
  counts: StarterPackPreview["counts"];
  applied?: AppliedStarterPack;
}

interface StarterPackManagerProps {
  /** Present when rendered inside the first-run Setup frame. */
  onApplied?: (applied: AppliedStarterPack) => void;
  /** Optional "Later" handler from the Setup frame. */
  later?: () => void;
  /** Compact heading style inside the Setup card vs full Admin page. */
  inSetup?: boolean;
}

function componentItemsFor(
  preview: StarterPackPreview,
  component: StarterPackComponent,
): { count: number; items: string[] } {
  switch (component) {
    case "departments":
      return {
        count: preview.counts.departments + preview.counts.orgRoles,
        items: [...preview.items.departments, ...preview.items.orgRoles],
      };
    case "policiesDrive":
      return {
        count: preview.counts.policiesDrive + preview.counts.policyDocs,
        items: [
          ...(preview.items.policiesDriveName ? [preview.items.policiesDriveName] : []),
          ...preview.items.policyDocs,
        ],
      };
    case "skills":
      return { count: preview.counts.skills, items: preview.items.skills };
    case "approvals":
      return { count: preview.counts.approvals, items: preview.items.approvals };
    case "samples":
      return { count: preview.counts.samples, items: preview.items.samples };
  }
}

function totalTrackedCount(applied: AppliedStarterPack): number {
  const r = applied.resources;
  return (
    r.departmentIds.length
    + r.orgRoleIds.length
    + (r.policiesDriveId ? 1 : 0)
    + r.policyFileIds.length
    + r.skillIds.length
    + r.approvalTemplateIds.length
    + r.sampleFileIds.length
  );
}

/**
 * Reusable starter pack selector, live component previewer, and 1-click applied-pack cleanup panel.
 * Used both inside the Setup wizard (`SetupStarterPack`) and in Admin › Account › Starter packs.
 */
export function StarterPackManager({ onApplied, later, inSetup = false }: StarterPackManagerProps) {
  const t = useT();
  const locale = useLocale();
  const date = useDate();
  const id = useId();
  const reader = useReader(adminPrivilegeIds.organizationDirectoryManage);
  const refusal = useRefusal();

  const [packs, setPacks] = useState<StarterPackSummaryRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [category, setCategory] = useState<StarterPackCategory>("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<StarterPackId>("blank");
  const [components, setComponents] = useState<StarterPackComponent[]>([]);
  const [preview, setPreview] = useState<StarterPackPreview>();
  const [busyPack, setBusyPack] = useState<string>("");
  const [failure, setFailure] = useState("");
  const [statusMessage, setStatusMessage] = useState("");

  const loadPacks = useCallback(async () => {
    setLoading(true);
    try {
      const response = await capability<{ packs: StarterPackSummaryRow[] }>(
        starterPackCapabilities.list.id,
        { locale },
      );
      setPacks(response.packs ?? []);
      setFailure("");
    } catch (error) {
      setFailure(refusal(error));
    } finally {
      setLoading(false);
    }
  }, [locale]);

  useEffect(() => {
    void loadPacks();
  }, [loadPacks]);

  const catalogPacks = useMemo<StarterPackSummaryRow[]>(() => {
    if (packs.length > 0) return packs;
    return STARTER_PACKS.map((pack) => ({
      id: pack.id,
      name: pack.name,
      tagline: pack.tagline,
      description: pack.description,
      audience: pack.audience,
      defaultComponents: [...pack.defaultComponents],
      ...(pack.simulatedCompanyId ? { simulatedCompanyId: pack.simulatedCompanyId } : {}),
      counts: previewStarterPack(pack, pack.defaultComponents, locale).counts,
    }));
  }, [packs, locale]);

  const selectedPack = useMemo(
    () => catalogPacks.find((entry) => entry.id === selectedId) ?? catalogPacks[0],
    [catalogPacks, selectedId],
  );

  // Full preview (all default components) so unchecked components still show what they contain.
  const fullPreview = useMemo(() => {
    const def = starterPackById(selectedId);
    return def ? previewStarterPack(def, def.defaultComponents, locale) : undefined;
  }, [selectedId, locale]);

  // Fetch authoritative server preview whenever selected pack or components change.
  useEffect(() => {
    const def = starterPackById(selectedId);
    if (!def) return;
    setPreview(previewStarterPack(def, components, locale));
    if (!reader.administers) return;
    let active = true;
    capability<StarterPackPreview>(starterPackCapabilities.preview.id, {
      packId: selectedId,
      components,
      locale,
    })
      .then((answer) => {
        if (active) setPreview(answer);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [selectedId, components, locale, reader.administers]);

  function selectPack(pack: StarterPackSummaryRow) {
    setSelectedId(pack.id);
    setComponents([...pack.defaultComponents]);
    setFailure("");
    setStatusMessage("");
  }

  function toggleComponent(component: StarterPackComponent) {
    setComponents((current) =>
      current.includes(component)
        ? current.filter((item) => item !== component)
        : starterPackComponents.filter((item) => item === component || current.includes(item)),
    );
  }

  async function applySelected() {
    if (!selectedPack) return;
    const effectivePackId: StarterPackId = selectedPack.id === "blank" || components.length === 0 ? "blank" : selectedPack.id;
    const effectiveComponents = effectivePackId === "blank" ? [] : components;
    setBusyPack(`apply:${effectivePackId}`);
    setFailure("");
    setStatusMessage("");
    try {
      const applied = await capability<AppliedStarterPack>(starterPackCapabilities.apply.id, {
        packId: effectivePackId,
        components: effectiveComponents,
        locale,
      });
      await loadPacks();
      setStatusMessage(
        t("organization.starterPack.appliedNotice", {
          name: localizeStarterPackText(
            (starterPackById(effectivePackId) ?? selectedPack).name,
            locale,
          ),
        }),
      );
      onApplied?.(applied);
    } catch (error) {
      setFailure(refusal(error));
    } finally {
      setBusyPack("");
    }
  }

  async function removePack(pack: StarterPackSummaryRow) {
    setBusyPack(`remove:${pack.id}`);
    setFailure("");
    setStatusMessage("");
    try {
      await capability<AppliedStarterPack>(starterPackCapabilities.remove.id, { packId: pack.id });
      await loadPacks();
      setStatusMessage(
        t("organization.starterPack.removedNotice", {
          name: localizeStarterPackText(pack.name, locale),
        }),
      );
    } catch (error) {
      setFailure(refusal(error));
    } finally {
      setBusyPack("");
    }
  }

  const visiblePacks = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return catalogPacks.filter((pack) => {
      const packCategory = PACK_CATEGORY[pack.id];
      if (category !== "all" && packCategory !== category) return false;
      if (!needle) return true;
      const categoryLabel = t(`organization.starterPack.category.${packCategory}`).toLowerCase();
      const haystack = [
        localizeStarterPackText(pack.name, locale),
        pack.name.en,
        pack.name["zh-CN"],
        localizeStarterPackText(pack.tagline, locale),
        localizeStarterPackText(pack.description, locale),
        localizeStarterPackText(pack.audience, locale),
        categoryLabel,
        packCategory,
        pack.id,
      ].join(" ").toLowerCase();
      return haystack.includes(needle);
    });
  }, [catalogPacks, category, query, locale, t]);

  const appliedPacks = useMemo(
    () => catalogPacks.filter((pack) => pack.applied?.status === "applied"),
    [catalogPacks],
  );

  const isBlankChoice = !selectedPack || selectedPack.id === "blank" || components.length === 0;
  const availableComponents = selectedPack?.defaultComponents ?? [];
  const busy = busyPack.length > 0;

  return (
    <div className="og-sp-shell">
      <div className="og-sp-scope-row">
        <span className="og-dept-badge primary">{t("organization.starterPack.scopeBadge")}</span>
      </div>

      {!reader.administers && <p className="ad-error" role="alert">{t("organization.notAllowed")}</p>}
      <Failure text={failure}/>
      {statusMessage && !failure && <p className="ad-message" role="status">{statusMessage}</p>}

      {appliedPacks.length > 0 && (
        <section className="og-sp-applied" aria-labelledby={`${id}-applied`}>
          <h2 id={`${id}-applied`}>{t("organization.starterPack.appliedHeading")}</h2>
          <ul className="og-sp-applied-list">
            {appliedPacks.map((pack) => {
              const record = pack.applied!;
              const count = totalTrackedCount(record);
              return (
                <li key={pack.id} className="og-sp-applied-row">
                  <div className="og-sp-applied-meta">
                    <strong>{localizeStarterPackText(pack.name, locale)}</strong>
                    <small>
                      {t("organization.starterPack.appliedMeta", {
                        date: date(record.appliedAt),
                        count,
                      })}
                    </small>
                  </div>
                  {reader.administers && (
                    <button
                      type="button"
                      className="ad-button"
                      disabled={busy}
                      onClick={() => void removePack(pack)}
                    >
                      {busyPack === `remove:${pack.id}`
                        ? t("organization.starterPack.removing")
                        : t("organization.starterPack.removeAction")}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <div className="og-sp-toolbar">
        <input
          type="search"
          className="og-sp-search"
          value={query}
          aria-label={t("organization.starterPack.searchLabel")}
          placeholder={t("organization.starterPack.searchPlaceholder")}
          onChange={(event) => setQuery(event.target.value)}
        />
        <span className="og-sp-count" aria-live="polite">
          {visiblePacks.length === catalogPacks.length
            ? t("organization.starterPack.countAll", { count: catalogPacks.length })
            : t("organization.starterPack.countFiltered", {
              visible: visiblePacks.length,
              total: catalogPacks.length,
            })}
        </span>
      </div>

      <div className="og-sp-categories" role="group" aria-label={t("organization.starterPack.filterLabel")}>
        {CATEGORIES.map((cat) => (
          <button
            key={cat}
            type="button"
            className={`og-sp-pill${category === cat ? " active" : ""}`}
            aria-pressed={category === cat}
            onClick={() => setCategory(cat)}
          >
            {t(`organization.starterPack.category.${cat}`)}
          </button>
        ))}
      </div>

      {loading && packs.length === 0 ? (
        <LoadingBar label={t("organization.loading")}/>
      ) : visiblePacks.length === 0 ? (
        <div className="og-sp-empty" role="status">
          <span>{t("organization.starterPack.noMatches")}</span>
          <button
            type="button"
            className="ad-button"
            onClick={() => {
              setQuery("");
              setCategory("all");
            }}
          >
            {t("organization.starterPack.clearFilters")}
          </button>
        </div>
      ) : (
        <div className="og-sp-grid" role="list" aria-label={t("organization.starterPack.catalogLabel")}>
          {visiblePacks.map((pack) => {
            const isSelected = selectedPack?.id === pack.id;
            const isApplied = pack.applied?.status === "applied";
            return (
              <button
                key={pack.id}
                type="button"
                role="listitem"
                className={`og-sp-card${isSelected ? " selected" : ""}`}
                aria-pressed={isSelected}
                onClick={() => selectPack(pack)}
              >
                <div className="og-sp-card-head">
                  <strong>{localizeStarterPackText(pack.name, locale)}</strong>
                  <div className="og-sp-card-badges">
                    {isApplied && <span className="og-dept-badge primary">{t("organization.starterPack.statusApplied")}</span>}
                    {pack.simulatedCompanyId && <span className="og-dept-badge">{t("organization.starterPack.demoBadge")}</span>}
                  </div>
                </div>
                <p className="og-sp-tagline">{localizeStarterPackText(pack.tagline, locale)}</p>
                <small className="og-sp-audience">{localizeStarterPackText(pack.audience, locale)}</small>
              </button>
            );
          })}
        </div>
      )}

      {selectedPack && (
        <section className="og-sp-preview" aria-labelledby={`${id}-preview`}>
          <div className="og-sp-preview-head">
            <h2 id={`${id}-preview`}>{localizeStarterPackText(selectedPack.name, locale)}</h2>
            <p className="og-hint">{localizeStarterPackText(selectedPack.description, locale)}</p>
          </div>

          {selectedPack.id === "blank" ? (
            <p className="og-sp-blank-note">{t("organization.starterPack.blankNote")}</p>
          ) : (
            <div className="og-sp-components">
              <p className="og-sp-components-label">{t("organization.starterPack.componentsHeading")}</p>
              <ul className="og-sp-component-list">
                {availableComponents.map((component) => {
                  const checked = components.includes(component);
                  const sourcePreview = fullPreview ?? preview;
                  const details = sourcePreview ? componentItemsFor(sourcePreview, component) : { count: 0, items: [] };
                  return (
                    <li key={component} className={`og-sp-component${checked ? " checked" : ""}`}>
                      <label className="og-sp-component-toggle">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={busy || !reader.administers}
                          onChange={() => toggleComponent(component)}
                        />
                        <span className="og-sp-component-title">
                          <strong>{t(`organization.starterPack.component.${component}`)}</strong>
                          <span className="og-dept-badge">{t("organization.starterPack.itemCount", { count: details.count })}</span>
                        </span>
                      </label>
                      <small className="og-sp-component-desc">{t(`organization.starterPack.component.${component}.lead`)}</small>
                      {details.items.length > 0 && (
                        <div className="og-chip-list og-sp-item-chips">
                          {details.items.map((item) => (
                            <span key={`${component}:${item}`} className="og-sp-item-chip">{item}</span>
                          ))}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          <p className="og-sp-safety" role="note">{t("organization.starterPack.safetyNote")}</p>
        </section>
      )}

      <div className={inSetup ? "setup-actions" : "og-form-actions"}>
        {later && (
          <button type="button" onClick={later} disabled={busy}>
            {t("workspace.setup.later")}
          </button>
        )}
        {reader.administers && (
          <button
            type="button"
            className={inSetup ? "primary" : "ad-button primary"}
            disabled={busy || !selectedPack}
            onClick={() => void applySelected()}
          >
            {busyPack.startsWith("apply:")
              ? t("organization.starterPack.applying")
              : isBlankChoice
                ? t("organization.starterPack.applyBlank")
                : t("organization.starterPack.applyAction")}
          </button>
        )}
      </div>
    </div>
  );
}

/** First-run Setup wizard step for O5 Enterprise Starter Packs (platformSteps.starterPack). */
export default function SetupStarterPack({ done, later }: SetupStepProps) {
  const t = useT();
  return (
    <section className="setup-step">
      <h1>{t("organization.setup.starterPack.title")}</h1>
      <p className="setup-lead">{t("organization.setup.starterPack.description")}</p>
      <StarterPackManager inSetup onApplied={() => done()} later={later}/>
    </section>
  );
}

/** Standalone Admin console page (Admin › Account › Starter packs) for applying or 1-click removing packs. */
export function StarterPackAdminPage() {
  const t = useT();
  return (
    <>
      <Heading
        title={t("organization.setup.starterPack.title")}
        lead={t("organization.setup.starterPack.description")}
      />
      <StarterPackManager/>
    </>
  );
}
