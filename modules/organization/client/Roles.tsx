import { useT } from "@open-workspace/client-core/i18n";
import { workspaceRoles, type Member } from "@open-workspace/core/organization";
import { Failure, Heading, useAnswer, useRoleName } from "./shared";

/**
 * Account › Admin roles: the organization's four roles, what each lets someone do, and who holds them. A role is
 * given on Directory › Users. Roles given to a group, and roles of one's own, come with SCIM and W5.
 */
export default function Roles() {
  const t = useT();
  const roleName = useRoleName();
  const members = useAnswer<Member[]>("organization.member.list");
  const holders = (role: string) => (members.answer ?? []).filter((member) => member.role === role && member.state === "active");
  return <>
    <Heading title={t("organization.roles.title")} lead={t("organization.roles.lead")}/>
    <Failure text={members.failure}/>
    <table className="ad-table og-table" aria-label={t("organization.roles.title")}>
      <thead><tr><th>{t("organization.role")}</th><th>{t("organization.roles.may")}</th><th>{t("organization.roles.held")}</th></tr></thead>
      <tbody>{workspaceRoles.map((role) => {
        const who = holders(role);
        return <tr key={role}>
          <td><strong>{roleName(role)}</strong></td>
          <td>{t(`organization.roles.${role}`)}</td>
          <td>{!members.answer ? "…" : role === "owner" || role === "admin"
            ? who.map((member) => member.name).join(", ") || "—"
            : t("organization.roles.count", { count: who.length })}</td>
        </tr>;
      })}</tbody>
    </table>
  </>;
}
