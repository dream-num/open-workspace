import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { useModelsConfigured } from "@open-workspace/client-core/account";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { AtSign, Building, Search, Sparkles, X } from "@open-workspace/client-core/ui/icons";
import {
  SKILL_LIMITS,
  skillCapabilities as skillIds,
  skillMarkdown,
  skillTemplateCategories,
  type SkillTemplate,
  type SkillTemplateCategory,
  type SkillText,
  type SkillView,
} from "@open-workspace/core/skills";
import { loadSkills, localizedSkillTemplate, matchesTemplateId } from "./skill-store";

/*
 * Lazy-loadable reusable skill picker modal (onboarding & personal setup):
 * scales cleanly from 4 to 100+ skills with live search, Organization / Enterprise templates / Create tabs,
 * category filter pills, and a split list + live SKILL.md preview pane.
 */

type PickerTab = "organization" | "templates" | "create";
type CategoryFilter = "all" | SkillTemplateCategory;

export interface SkillPickerModalProps {
  agentId: string;
  existing: SkillView[];
  templates: SkillTemplate[];
  personalSkillsAllowed: boolean;
  onChanged(): Promise<void>;
  onClose(): void;
}

interface PickerItem {
  key: string;
  kind: "organization" | "template" | "personal";
  name: string;
  description: string;
  outcomeSummary: string;
  examplePrompt: string;
  instructions: string;
  category?: SkillTemplateCategory;
  on: boolean;
  disabled: boolean;
  skill?: SkillView;
  template?: SkillTemplate;
}

export default function SkillPickerModal({
  agentId,
  existing,
  templates,
  personalSkillsAllowed,
  onChanged,
  onClose,
}: SkillPickerModalProps) {
  const t = useT();
  const locale = useLocale();
  const modelsConfigured = useModelsConfigured();
  const titleId = useId();
  const searchRef = useRef<HTMLInputElement>(null);

  const orgSkills = useMemo(() => existing.filter((skill) => skill.scope === "organization"), [existing]);
  const workspaceTemplates = useMemo(() => templates.filter((entry) => entry.source === "workspace"), [templates]);
  const customPersonalSkills = useMemo(
    () => existing.filter((skill) => skill.scope === "personal" && skill.mine && !workspaceTemplates.some((tpl) => matchesTemplateId(skill.template, tpl.id))),
    [existing, workspaceTemplates],
  );

  // Default to Organization skills when the organization has published skills; otherwise Enterprise templates.
  const [tab, setTab] = useState<PickerTab>(() => (orgSkills.length > 0 ? "organization" : "templates"));
  const [category, setCategory] = useState<CategoryFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState<string>("");
  const [busyKey, setBusyKey] = useState<string>("");
  const [error, setError] = useState("");

  // Inline "Create from recurring work" state (BP70: available only when a model is configured).
  const [recurringPrompt, setRecurringPrompt] = useState("");
  const [drafted, setDrafted] = useState<SkillText>();
  const [drafting, setDrafting] = useState(false);
  const [creating, setCreating] = useState(false);

  const normalizedQuery = query.trim().toLocaleLowerCase();

  const items = useMemo<PickerItem[]>(() => {
    const matchesSearch = (parts: string[]) =>
      !normalizedQuery || parts.some((part) => part.toLocaleLowerCase().includes(normalizedQuery));

    if (tab === "organization") {
      const orgEntries: PickerItem[] = orgSkills.map((skill) => ({
        key: `org:${skill.id}`,
        kind: "organization",
        name: skill.name,
        description: skill.description,
        outcomeSummary: skill.description,
        examplePrompt: `@${skill.name}`,
        instructions: skill.instructions,
        on: skill.state === "on",
        disabled: false,
        skill,
      }));
      const customEntries: PickerItem[] = customPersonalSkills.map((skill) => ({
        key: `personal:${skill.id}`,
        kind: "personal",
        name: skill.name,
        description: skill.description,
        outcomeSummary: skill.description,
        examplePrompt: `@${skill.name}`,
        instructions: skill.instructions,
        on: skill.state === "on",
        disabled: skill.state !== "on" && !personalSkillsAllowed,
        skill,
      }));
      return [...orgEntries, ...customEntries].filter((item) => matchesSearch([item.name, item.description, item.outcomeSummary]));
    }

    if (tab === "templates") {
      return workspaceTemplates
        .filter((tpl) => category === "all" || tpl.category === category)
        .map<PickerItem>((tpl) => {
          const loc = localizedSkillTemplate(tpl, locale);
          const owned = existing.find((skill) => skill.mine && skill.scope === "personal" && matchesTemplateId(skill.template, tpl.id));
          const on = owned?.state === "on";
          return {
            key: `tpl:${tpl.id}`,
            kind: "template",
            name: owned?.name ?? loc.name,
            description: owned?.description ?? loc.description,
            outcomeSummary: loc.outcomeSummary,
            examplePrompt: owned ? `@${owned.name}` : loc.examplePrompt,
            instructions: owned?.instructions ?? loc.instructions,
            ...(tpl.category ? { category: tpl.category } : {}),
            on,
            disabled: !on && !personalSkillsAllowed,
            ...(owned ? { skill: owned } : {}),
            template: tpl,
          };
        })
        .filter((item) => {
          const tpl = item.template!;
          return matchesSearch([item.name, item.description, item.outcomeSummary, item.examplePrompt, tpl.name, tpl.description, tpl.outcomeSummary ?? ""]);
        });
    }

    return [];
  }, [tab, orgSkills, customPersonalSkills, workspaceTemplates, category, locale, existing, personalSkillsAllowed, normalizedQuery]);

  const selected = useMemo(
    () => items.find((item) => item.key === selectedKey) ?? items[0],
    [items, selectedKey],
  );

  useEffect(() => {
    if (selected && selected.key !== selectedKey) setSelectedKey(selected.key);
  }, [selected, selectedKey]);

  const activeCount = useMemo(() => existing.filter((skill) => skill.active).length, [existing]);

  async function toggleItem(item: PickerItem) {
    if (busyKey || item.disabled) return;
    setError("");
    setBusyKey(item.key);
    try {
      if (item.kind === "template" && item.template) {
        const owned = item.skill ?? await callCapability<SkillView>(
          skillIds.create,
          { template: item.template.id },
          { idempotencyKey: `setup-skill:${agentId}:${item.template.id}` },
        );
        await callCapability(item.on ? skillIds.turnOff : skillIds.turnOn, { id: owned.id });
      } else if (item.skill) {
        await callCapability(item.on ? skillIds.turnOff : skillIds.turnOn, { id: item.skill.id });
      }
      await Promise.all([onChanged(), loadSkills(true)]);
    } catch (failure) {
      setError(errorText(failure));
      await onChanged().catch(() => undefined);
    } finally {
      setBusyKey("");
    }
  }

  async function draftRecurring(event: FormEvent) {
    event.preventDefault();
    if (!recurringPrompt.trim() || drafting) return;
    setError("");
    setDrafting(true);
    try {
      const result = await callCapability<SkillText>(skillIds.draft, { description: recurringPrompt.trim() });
      setDrafted(result);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setDrafting(false);
    }
  }

  async function createAndEnable(event: FormEvent) {
    event.preventDefault();
    if (!drafted || creating || !personalSkillsAllowed) return;
    if (!drafted.name.trim() || !drafted.description.trim() || !drafted.instructions.trim()) return;
    setError("");
    setCreating(true);
    try {
      const made = await callCapability<SkillView>(skillIds.create, {
        name: drafted.name.trim(),
        description: drafted.description.trim(),
        instructions: drafted.instructions.trim(),
      });
      await callCapability(skillIds.turnOn, { id: made.id });
      await Promise.all([onChanged(), loadSkills(true)]);
      setRecurringPrompt("");
      setDrafted(undefined);
      setTab("organization");
      setSelectedKey(`personal:${made.id}`);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setCreating(false);
    }
  }

  const categoryLabel = (value: CategoryFilter) =>
    value === "all" ? t("copilot.skillPicker.category.all") : t(`copilot.skillPicker.category.${value}`);

  return <Modal className="cp-skill-modal" labelledBy={titleId} focus={searchRef} onClose={onClose}>
    <header className="cp-skill-modal-head">
      <div className="cp-skill-modal-title-row">
        <h2 id={titleId}>{t("copilot.skillPicker.title")}</h2>
        <button type="button" className="cp-icon" aria-label={t("copilot.skillPicker.close")} onClick={onClose}>
          <X size={20} aria-hidden="true"/>
        </button>
      </div>

      <div className="cp-skill-modal-tabs" role="tablist" aria-label={t("copilot.skillPicker.tabs")}>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "organization"}
          onClick={() => setTab("organization")}
        >
          <Building size={15} aria-hidden="true"/>
          <span>{t("copilot.skillPicker.tab.organization", { count: orgSkills.length })}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "templates"}
          onClick={() => setTab("templates")}
        >
          <span>{t("copilot.skillPicker.tab.templates", { count: workspaceTemplates.length })}</span>
        </button>
        {modelsConfigured && <button
          type="button"
          role="tab"
          aria-selected={tab === "create"}
          onClick={() => setTab("create")}
        >
          <Sparkles size={15} aria-hidden="true"/>
          <span>{t("copilot.skillPicker.tab.create")}</span>
        </button>}
      </div>

      {tab !== "create" && <div className="cp-skill-modal-filters">
        <div className="cp-skill-search">
          <Search size={16} aria-hidden="true"/>
          <input
            ref={searchRef}
            type="search"
            value={query}
            placeholder={t("copilot.skillPicker.searchPlaceholder")}
            aria-label={t("copilot.skillPicker.searchPlaceholder")}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query && <button type="button" className="cp-skill-search-clear" aria-label={t("copilot.skillPicker.clearSearch")} onClick={() => setQuery("")}>
            <X size={14} aria-hidden="true"/>
          </button>}
        </div>

        {tab === "templates" && <div className="cp-category-pills" role="group" aria-label={t("copilot.skillPicker.categories")}>
          {(["all", ...skillTemplateCategories] as const).map((entry) => <button
            key={entry}
            type="button"
            className="cp-category-pill"
            aria-pressed={category === entry}
            onClick={() => setCategory(entry)}
          >
            {categoryLabel(entry)}
          </button>)}
        </div>}
      </div>}
    </header>

    {!personalSkillsAllowed && <p className="cp-picker-banner" role="note">{t("copilot.setup.preferences.skillsOff")}</p>}
    {error && <p className="cp-picker-error" role="alert">{error}</p>}

    {tab === "create" ? <div className="cp-picker-create">
      <form className="cp-picker-draft-form" onSubmit={(event) => void draftRecurring(event)}>
        <label htmlFor="cp-recurring-work" className="cp-picker-prompt-label">{t("copilot.skillPicker.recurringPrompt")}</label>
        <textarea
          id="cp-recurring-work"
          rows={3}
          maxLength={4000}
          value={recurringPrompt}
          disabled={drafting || creating || !personalSkillsAllowed}
          placeholder={t("copilot.skillPicker.recurringPlaceholder")}
          onChange={(event) => setRecurringPrompt(event.target.value)}
        />
        <div className="cp-picker-draft-actions">
          <p className="cp-picker-security">{t("copilot.skillPicker.neverWidens")}</p>
          <button type="submit" className="secondary" disabled={!recurringPrompt.trim() || drafting || creating || !personalSkillsAllowed}>
            <Sparkles size={15} aria-hidden="true"/>
            <span>{t(drafting ? "copilot.skills.drafting" : "copilot.skillPicker.draftAction")}</span>
          </button>
        </div>
      </form>

      {drafted && <form className="cp-picker-draft-review" onSubmit={(event) => void createAndEnable(event)}>
        <div className="cp-field">
          <label htmlFor="cp-draft-name">{t("copilot.skills.name")}</label>
          <input
            id="cp-draft-name"
            value={drafted.name}
            maxLength={SKILL_LIMITS.name}
            disabled={creating}
            onChange={(event) => setDrafted({ ...drafted, name: event.target.value })}
          />
        </div>
        <div className="cp-field">
          <label htmlFor="cp-draft-line">{t("copilot.skills.line")}</label>
          <input
            id="cp-draft-line"
            value={drafted.description}
            maxLength={SKILL_LIMITS.description}
            disabled={creating}
            onChange={(event) => setDrafted({ ...drafted, description: event.target.value })}
          />
        </div>
        <div className="cp-field">
          <label htmlFor="cp-draft-body">{t("copilot.skills.instructions")}</label>
          <textarea
            id="cp-draft-body"
            rows={7}
            value={drafted.instructions}
            maxLength={SKILL_LIMITS.instructions}
            disabled={creating}
            onChange={(event) => setDrafted({ ...drafted, instructions: event.target.value })}
          />
        </div>
        <div className="cp-picker-draft-actions">
          <button type="button" className="secondary" disabled={creating} onClick={() => setDrafted(undefined)}>{t("copilot.skills.cancel")}</button>
          <button
            type="submit"
            className="primary"
            disabled={creating || !personalSkillsAllowed || !drafted.name.trim() || !drafted.description.trim() || !drafted.instructions.trim()}
          >
            {t("copilot.skillPicker.createAndTurnOn")}
          </button>
        </div>
      </form>}
    </div> : <div className="cp-skill-modal-body">
      <div className="cp-picker-list-col" role="region" aria-label={t("copilot.skillPicker.listLabel")}>
        {items.length === 0 ? <div className="cp-picker-empty">
          <p>{t(tab === "organization" && !normalizedQuery ? "copilot.skillPicker.emptyOrg" : "copilot.skillPicker.emptySearch")}</p>
          {tab === "organization" && !normalizedQuery && <button type="button" className="secondary" onClick={() => setTab("templates")}>
            {t("copilot.skillPicker.browseTemplates")}
          </button>}
        </div> : <ul className="cp-picker-list">
          {items.map((item) => {
            const isSelected = selected?.key === item.key;
            const isBusy = busyKey === item.key;
            return <li key={item.key} className="cp-picker-row" data-selected={isSelected || undefined} data-active={item.on || undefined}>
              <button
                type="button"
                className="cp-picker-select"
                aria-current={isSelected ? "true" : undefined}
                onClick={() => setSelectedKey(item.key)}
              >
                <span className="cp-picker-row-title">
                  <strong>{item.name}</strong>
                  {item.kind === "organization" && <span className="cp-picker-tag">{t("copilot.skillPicker.badge.org")}</span>}
                  {item.kind === "personal" && <span className="cp-picker-tag">{t("copilot.skillPicker.badge.custom")}</span>}
                </span>
                <span className="cp-picker-row-summary">{item.outcomeSummary}</span>
              </button>
              <label className="cp-switch-wrap">
                <input
                  type="checkbox"
                  role="switch"
                  className="cp-switch"
                  checked={item.on}
                  disabled={Boolean(busyKey) || item.disabled}
                  aria-busy={isBusy || undefined}
                  aria-label={t(item.on ? "copilot.setup.preferences.turnOff" : "copilot.skills.turnOnNamed", { name: item.name })}
                  onChange={() => void toggleItem(item)}
                />
              </label>
            </li>;
          })}
        </ul>}
      </div>

      <div className="cp-picker-detail" role="region" aria-label={t("copilot.skillPicker.detailLabel")}>
        {selected ? <>
          <div className="cp-picker-detail-head">
            <div className="cp-picker-detail-titles">
              <h3>{selected.name}</h3>
              <span className="cp-picker-detail-meta">
                {selected.kind === "organization"
                  ? t("copilot.skills.byOrganization")
                  : selected.category
                    ? categoryLabel(selected.category)
                    : t("copilot.skills.yours")}
              </span>
            </div>
            <label className="cp-picker-detail-toggle">
              <input
                type="checkbox"
                role="switch"
                className="cp-switch"
                checked={selected.on}
                disabled={Boolean(busyKey) || selected.disabled}
                aria-label={t(selected.on ? "copilot.setup.preferences.turnOff" : "copilot.skills.turnOnNamed", { name: selected.name })}
                onChange={() => void toggleItem(selected)}
              />
              <span>{t(selected.on ? "copilot.skills.on" : "copilot.skills.off")}</span>
            </label>
          </div>

          <section className="cp-picker-block">
            <h4>{t("copilot.skillPicker.whatChanges")}</h4>
            <p>{selected.outcomeSummary}</p>
          </section>

          <section className="cp-picker-block">
            <h4>{t("copilot.skillPicker.howToUse")}</h4>
            <p className="cp-picker-example">
              <AtSign size={14} aria-hidden="true"/>
              <code>{selected.examplePrompt.replace(/^@/, "")}</code>
            </p>
            <p className="cp-picker-security">{t("copilot.skillPicker.neverWidens")}</p>
          </section>

          <section className="cp-picker-block cp-picker-block-md">
            <h4>{t("copilot.skillPicker.instructionsPreview")}</h4>
            <pre className="cp-picker-md">{skillMarkdown({
              name: selected.name,
              description: selected.description,
              instructions: selected.instructions,
            })}</pre>
          </section>
        </> : <p className="cp-picker-empty">{t("copilot.skillPicker.selectHint")}</p>}
      </div>
    </div>}

    <footer className="cp-skill-modal-footer">
      <span className="cp-picker-count" role="status">{t("copilot.skillPicker.activeCount", { count: activeCount })}</span>
      <button type="button" className="primary" onClick={onClose}>{t("copilot.skillPicker.done")}</button>
    </footer>
  </Modal>;
}
