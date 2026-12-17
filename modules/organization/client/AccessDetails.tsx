import { useT } from "@open-workspace/client-core/i18n";
import { actions, type Role } from "@open-workspace/core/access";
import type { AccessReviewDecision, AccessReviewSource, ReviewPublication } from "@open-workspace/core/access-review";

export function EffectiveRole({ decision, role, type }: { decision: AccessReviewDecision; role: Role; type: string }) {
  const t = useT();
  const checks = decision.actions;
  const busy = type === "calendar.freebusy";
  const label = busy ? t("organization.accessReview.freeBusy")
    : decision.owner ? t("organization.accessReview.owner") : t(`workspace.share.role.${role}`);
  return <div className="og-review-role">
    <span className="og-dept-badge primary">{label}</span>
    {decision.protected && <small>{t("organization.accessReview.protected")}</small>}
    {checks && <details>
      <summary>{t("organization.accessReview.actions")}</summary>
      <ul className="og-review-checks">
        {actions.map(action => {
          const answer = checks[action];
          if (!answer) return null;
          const { allowed, limitedBy } = answer;
          const origin = limitedBy?.where && decision.limitNames?.[limitedBy.where];
          return <li key={action}>
            <strong>{busy && action === "read" ? t("organization.accessReview.viewBusy") : t(`organization.accessReview.action.${action}`)}</strong>
            <span className={allowed ? "og-allowed" : ""}>
              {allowed ? t("organization.accessReview.yes") : t("organization.accessReview.no")}
              {limitedBy && <> · {t(`organization.accessReview.limit.${limitedBy.kind}`)}
                {limitedBy.needs && <> ({t(`workspace.share.role.${limitedBy.needs}`)})</>}
                {origin && <small>{t("organization.accessReview.inherited")} · {origin}</small>}</>}
            </span>
          </li>;
        })}
      </ul>
    </details>}
  </div>;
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
  return <section className="og-publications" aria-label={t("organization.accessReview.links")}>
    <h2>{t("organization.accessReview.links")} ({links.length})</h2>
    <p className="ad-hint">{t(links.length ? "organization.accessReview.linkHint" : "organization.accessReview.noLinks")}</p>
    {links.map(link => <div className="og-publication" key={link.type + link.id}>
      {inspect ? <button className="og-link" type="button" onClick={() => inspect(link)}>{link.name}</button> : <strong>{link.name}</strong>}
      <span>{t(`organization.accessReview.link.${link.action}`)}</span>
    </div>)}
  </section>;
}
