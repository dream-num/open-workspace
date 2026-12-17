import { useId, useState, type ReactNode } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import {
  CalendarDays, ChevronDown, CircleCheck, ClipboardList, Clock3, File, FileText, Flag, Globe, ListChecks, Lock,
  MessageSquare, SquareCheck, Table, Video,
} from "@open-workspace/client-core/ui/icons";
import { actions, type Role } from "@open-workspace/core/access";
import type { AccessReviewDecision, AccessReviewResource, AccessReviewSource, ReviewPublication } from "@open-workspace/core/access-review";
import { reviewResources } from "./reviewResources";

const resourceIcons = { CalendarDays, ClipboardList, Clock3, File, FileText, Flag, Globe, ListChecks, MessageSquare, SquareCheck, Table, Video };

export function ResourceLabel({ resource, name, inspect }: {
  resource: AccessReviewResource; name?: string; inspect: (resource: AccessReviewResource) => void;
}) {
  const t = useT();
  const { type, id, part } = resource;
  const resourceType = reviewResources.find(entry => entry.type === type);
  const Icon = resourceType ? resourceIcons[resourceType.icon] : File;
  const label = resourceType ? t(resourceType.label) : type;
  const title = part ? part.name || t("organization.accessReview.unnamedPart") : name && name !== id ? name : label;
  return <div className="og-review-item">
    <span className="og-resource-icon"><Icon size={20}/></span>
    <div>
      <button type="button" className="og-link" onClick={() => inspect(resource)}
        aria-label={title === label ? label + " · " + id : undefined}>{title}</button>
      <details className="og-resource-id">
        <summary>{title === label ? id : label}<ChevronDown size={16}/></summary>
        <code>{type} · {id}</code>
        {part && <small>{t("organization.accessReview.partInside")} {part.parent.type} · {part.parent.id}</small>}
      </details>
    </div>
  </div>;
}

function ActionList({ decision, allowed }: { decision: AccessReviewDecision; allowed: boolean }) {
  const t = useT();
  const keys = actions.filter(action => decision.actions?.[action]?.allowed === allowed);
  if (!keys.length) return null;
  const Icon = allowed ? CircleCheck : Lock;
  return <div className={allowed ? "og-allowed" : "og-blocked"}>
    <strong><Icon size={16}/>{t(allowed ? "organization.accessReview.yes" : "organization.accessReview.no")}</strong>
    <ul className="og-review-checks">
      {keys.map(action => {
        const limitedBy = decision.actions?.[action]?.limitedBy;
        const origin = limitedBy?.where && decision.limitNames?.[limitedBy.where];
        return <li key={action}>
          <span>{decision.readScope === "availability" && action === "read"
            ? t("organization.accessReview.viewBusy") : t(`organization.accessReview.action.${action}`)}</span>
          {limitedBy && <span className="og-action-limit">{t(`organization.accessReview.limit.${limitedBy.kind}`)}
            {limitedBy.needs && <> ({t(`workspace.share.role.${limitedBy.needs}`)})</>}
            {origin && <small>{t("organization.accessReview.inherited")} · {origin}</small>}
          </span>}
        </li>;
      })}
    </ul>
  </div>;
}

/** Keep the decision beside its sources while the action list uses all three columns. */
export function EffectiveRow({ decision, role, item, children, appRoles }: {
  decision: AccessReviewDecision; role?: Role; item: ReactNode; children: ReactNode; appRoles?: string[];
}) {
  const t = useT();
  const id = useId();
  const [open, setOpen] = useState(false);
  const label = decision.readScope === "availability" ? t("organization.accessReview.freeBusy")
    : decision.owner ? t("organization.accessReview.owner") : role ? t(`workspace.share.role.${role}`) : undefined;
  return <>
    <tr className={open ? "og-expanded" : undefined}>
      <td>{item}</td>
      <td><div className="og-review-role">
        {label && <span className="og-dept-badge primary">{label}</span>}
        {decision.protected && <small>{t("organization.accessReview.protected")}</small>}
        {decision.actions ? <button type="button" aria-expanded={open} aria-controls={open ? id : undefined}
          className="og-action-toggle" onClick={() => setOpen(!open)}>
          {t("organization.accessReview.actions")}<ChevronDown size={16}/>
        </button> : <small>{t("organization.accessReview.grantOnly")}{appRoles?.length ? " · " + appRoles.join(", ") : ""}</small>}
      </div></td>
      <td><ul className="og-review-reasons">{children}</ul></td>
    </tr>
    {open && <tr className="og-action-row"><td colSpan={3}>
      <div className="og-action-panel" id={id}>
        <ActionList decision={decision} allowed/>
        <ActionList decision={decision} allowed={false}/>
      </div>
    </td></tr>}
  </>;
}

export function AccessSource({ source }: { source: AccessReviewSource }) {
  const t = useT();
  const label = source.inheritedFrom && source.via === "direct"
    ? t("organization.accessReview.individual") : t(`organization.accessReview.via.${source.via}`);
  const chain = source.chain.join(" → ");
  return <li>
    <div><strong>{label}</strong>
      {source.via !== "direct" && source.via !== "members" && chain && <> · {chain}</>}
      {source.via !== "owner" && <> · {t(`workspace.share.role.${source.role}`)}</>}
    </div>
    {source.path && <small>{t("organization.accessReview.inherited")} · {source.path.join(" → ")}</small>}
    {source.departmentPath && !chain.includes(source.departmentPath) && <small>{source.departmentPath}</small>}
    {source.ruleExpression && <small>{source.ruleExpression}</small>}
  </li>;
}

export function Publications({ links, inspect }: {
  links: ReviewPublication[];
  inspect?: (link: ReviewPublication) => void;
}) {
  const t = useT();
  return <section className="og-section og-publications" aria-label={t("organization.accessReview.links")}>
    <h2>{t("organization.accessReview.links")} ({links.length})</h2>
    <p className="ad-hint">{t(links.length ? "organization.accessReview.linkHint" : "organization.accessReview.noLinks")}</p>
    {links.map(link => <div className="og-publication" key={link.type + link.id}>
      {inspect ? <button className="og-link" type="button" onClick={() => inspect(link)}>{link.name}</button> : <strong>{link.name}</strong>}
      <span>{t(`organization.accessReview.link.${link.action}`)}</span>
    </div>)}
  </section>;
}
