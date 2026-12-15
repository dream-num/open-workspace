import { SelectControl } from "./ui/Select";
import { Fragment, useId } from "react";
import type { GrantDuration, TrustDuration } from "@open-workspace/core/grant";
import type { ConsentRequestView } from "@open-workspace/core/service-account";
import { getLocale, translateParts, useT } from "./i18n";
import { embedded, UserText } from "./text";
import { Checkbox } from "./ui/Checkbox";
import { FileText, Folder, Monitor, ShieldCheck } from "./ui/icons";

type ConsentItem = NonNullable<ConsentRequestView["items"]>[number];
type Selection = readonly (GrantDuration | undefined)[];

function actionPhrases(t: ReturnType<typeof useT>, item: ConsentItem, form: "row" | "allow") {
  const { kind, id } = item.detail.resource;
  const key = id ? `workspace.grantNamed.${kind}` : `workspace.grantEvery.${kind}`;
  const noun = t(key);
  const resource = item.resourceName ?? (noun !== key ? noun
    : t(id ? "workspace.grantUnnamed" : "workspace.grantAllResources"));
  return item.detail.actions.map(act => {
    const key = `workspace.grantAct.${act}`;
    const params = { form, resource: embedded(resource) };
    const text = t(key, params);
    return text === key ? { key: "workspace.grantAct.other", resource, text: t("workspace.grantAct.other", params) }
      : { key, resource, text };
  });
}

/** Selection is indexed by the offer's item order. An unchecked item has no duration. */
export function ConsentItems({ items, selected, onChange, busy }: {
  items: readonly ConsentItem[];
  selected: Selection;
  onChange: (selected: (GrantDuration | undefined)[]) => void;
  busy: boolean;
}) {
  const t = useT();
  const listId = useId();
  const count = items.filter((_, index) => selected[index]).length;
  const durationLabel = (value: GrantDuration) => durationText(t, value);
  function choose(index: number, duration?: GrantDuration) {
    onChange(items.map((_, i) => i === index ? duration : selected[i]));
  }
  const list = new Intl.ListFormat(getLocale(), { type: "conjunction" });
  function rowLabel(item: ConsentItem) {
    const phrases = actionPhrases(t, item, "row");
    let index = 0;
    return list.formatToParts(phrases.map(phrase => phrase.text)).map(part => {
      if (part.type === "literal") return part.value;
      const { key, resource } = phrases[index++];
      return <Fragment key={index}>{translateParts(key, { form: "row", resource: <strong key="resource"><UserText>{resource}</UserText></strong> })}</Fragment>;
    });
  }

  return <>
    <label className="sign-in-check"><Checkbox disabled={busy} checked={count === items.length} indeterminate={count > 0 && count < items.length}
      onChange={event => onChange(event.target.checked ? items.map((item, i) => selected[i] ?? item.duration) : items.map(() => undefined))}/>
      {t("workspace.grantSelectAll")}
    </label>
    <ul className="consent-items">
      {items.map((item, index) => {
        const { detail, resourceName, confirm, duration, choices } = item;
        const { kind, id } = detail.resource;
        const Icon = kind.endsWith(".folder") ? Folder : kind.endsWith(".file") ? FileText : ShieldCheck;
        const reference = [resourceName, kind, id].filter(Boolean).map(value => embedded(value!)).join(" · ");
        return <li key={index}>
          <Icon size={20}/>
          <div>
            <label htmlFor={`${listId}-${index}`}>{rowLabel(item)}</label>
            <details><summary>{t("workspace.grantDetails")}</summary>
              <p>{t("workspace.grantActions", { acts: detail.actions.join(", ") })}</p>
              <p>{t("workspace.grantResource", { resource: reference })}</p>
              <p>{detail.audience === "organization" ? t("workspace.grantInside") : detail.audience
                ? t("workspace.grantRecipients", { names: detail.audience.map(embedded).join(", ") }) : t("workspace.grantNoAudience")}</p>
              <p>{t(confirm ? "workspace.grantConfirm" : "workspace.grantNoConfirm")}</p>
            </details>
            {selected[index] && <label className="consent-duration">{t("workspace.grantDuration")}
              <SelectControl value={selected[index]} disabled={busy} onChange={event => choose(index, event.target.value as GrantDuration)}>
                {choices.map(value => <option key={value} value={value}>{durationLabel(value)}</option>)}
              </SelectControl>
            </label>}
          </div>
          <Checkbox id={`${listId}-${index}`} checked={Boolean(selected[index])} disabled={busy}
            onChange={event => choose(index, event.target.checked ? duration : undefined)}/>
        </li>;
      })}
    </ul>
  </>;
}

const durationText = (t: ReturnType<typeof useT>, value: GrantDuration) => value === "once" ? t("workspace.grantOnce")
  : value === "until_revoked" ? t("workspace.grantUntilRevoked") : t("workspace.grantDays", { count: Number(value.slice(1, -1)) });

/**
 * The one item a request for scopes alone is given: everything its scopes allow. A box of its own, ticked when the
 * page opens, with a plain warning of how wide it is and the duration it is given for. `selected` is its duration
 * while it is ticked.
 */
export function ConsentEverything({ app, organization, choices, initial, selected, onChange, busy }: {
  app: string;
  organization: string;
  choices: readonly GrantDuration[];
  initial: GrantDuration;
  selected: GrantDuration | undefined;
  onChange: (selected: GrantDuration | undefined) => void;
  busy: boolean;
}) {
  const t = useT();
  const id = useId();
  return <ul className="consent-items consent-everything">
    <li>
      <ShieldCheck size={20}/>
      <div>
        <label htmlFor={id}>{translateParts("workspace.grantEverything", { app: <strong key="app"><UserText>{app}</UserText></strong>, organization: embedded(organization) })}</label>
        <p className="consent-wide" id={`${id}-warning`}>{t("workspace.grantEverythingWarning", { app: embedded(app) })}</p>
        {selected && <label className="consent-duration">{t("workspace.grantDuration")}
          <SelectControl value={selected} disabled={busy} onChange={event => onChange(event.target.value as GrantDuration)}>
            {choices.map(value => <option key={value} value={value}>{durationText(t, value)}</option>)}
          </SelectControl>
        </label>}
      </div>
      <Checkbox id={id} aria-describedby={`${id}-warning`} checked={Boolean(selected)} disabled={busy}
        onChange={event => onChange(event.target.checked ? initial : undefined)}/>
    </li>
  </ul>;
}

/**
 * "Trust this terminal for …", offered for a device sign-in alone (requirements-agent-permissions.md, section 11, item
 * 23). It starts empty, as every box of an app's own request does; ticked, it offers the organization's durations with
 * its default first. Trusted, what would ask the person first runs without asking; what is forbidden stays forbidden.
 */
export function ConsentTrust({ app, choices, initial, selected, onChange, busy }: {
  app: string;
  choices: readonly TrustDuration[];
  initial: TrustDuration;
  selected: TrustDuration | undefined;
  onChange: (selected: TrustDuration | undefined) => void;
  busy: boolean;
}) {
  const t = useT();
  const id = useId();
  return <ul className="consent-items consent-everything consent-trust">
    <li>
      <Monitor size={20}/>
      <div>
        <label htmlFor={id}>{t("workspace.trustTerminal")}</label>
        <p className="consent-wide" id={`${id}-help`}>{t("workspace.trustTerminalHelp", { app: embedded(app) })}</p>
        {selected && <label className="consent-duration">{t("workspace.trustFor")}
          <SelectControl value={selected} disabled={busy} onChange={event => onChange(event.target.value as TrustDuration)}>
            {choices.map(value => <option key={value} value={value}>{t(`workspace.trust.${value}`)}</option>)}
          </SelectControl>
        </label>}
      </div>
      <Checkbox id={id} aria-describedby={`${id}-help`} checked={Boolean(selected)} disabled={busy}
        onChange={event => onChange(event.target.checked ? initial : undefined)}/>
    </li>
  </ul>;
}

/** The answer to a request for scopes alone, in words: everything for how long, or connecting with nothing. */
export function ConsentEverythingAction({ selected, onClick, busy }: { selected: GrantDuration | undefined; onClick: () => void; busy: boolean }) {
  const t = useT();
  const action = t("workspace.grantEverythingAction");
  const text = !selected ? t("workspace.grantConnectOnly") : selected === "once" ? t("workspace.grantAllowOnce", { action })
    : selected === "until_revoked" ? t("workspace.grantAllowUntilRevoked", { action }) : t("workspace.grantAllowDays", { action, count: Number(selected.slice(1, -1)) });
  return <button type="button" className="primary" disabled={busy} onClick={onClick}>{text}</button>;
}

/** A sign-in asks for no item and uses the ordinary Allow action. */
export function ConsentPrimaryAction({ items, selected, onClick, busy }: {
  items?: readonly ConsentItem[];
  selected: Selection;
  onClick: () => void;
  busy: boolean;
}) {
  const t = useT();
  const checked = items?.flatMap((item, index) => {
    const duration = selected[index];
    return duration ? [{ item, duration }] : [];
  });
  function approvalText() {
    if (!checked?.length) return t("workspace.allow");
    if (checked.length > 1) return t("workspace.grantAllowItems", { count: checked.length });
    const [{ item, duration }] = checked;
    const list = new Intl.ListFormat(getLocale(), { type: "conjunction" });
    const action = list.format(actionPhrases(t, item, "allow").map(phrase => phrase.text));
    if (duration === "once") return t("workspace.grantAllowOnce", { action });
    if (duration === "until_revoked") return t("workspace.grantAllowUntilRevoked", { action });
    return t("workspace.grantAllowDays", { action, count: Number(duration.slice(1, -1)) });
  }
  return <button type="button" className="primary" disabled={busy || checked?.length === 0} onClick={onClick}>{approvalText()}</button>;
}
