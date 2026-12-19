import { useEffect, useState } from "react";
import { departmentCapabilities, type Department, type DepartmentMember } from "@open-workspace/core/departments";
import { LoadingBar } from "../ui/LoadingBar";
import { callCapability } from "../capabilities";
import { useT } from "../i18n";
import { UserText } from "../text";
import { ChevronRight } from "../ui/icons";
import { Avatar } from "./PeoplePicker";
import { PersonName } from "./PersonCard";

export default function DepartmentDetails({ id, organization, open }: {
  id: string; organization?: string; open: (department: Department) => void;
}) {
  const t = useT();
  const [data, setData] = useState<{ department: Department; children: Department[] }>();
  const [members, setMembers] = useState<DepartmentMember[]>();
  const [expanded, setExpanded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [limit, setLimit] = useState(10);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setFailed(false);
    if (expanded && !members) {
      void callCapability<{ members: DepartmentMember[] }>(departmentCapabilities.members.id, { id, includeDescendants: false }, { signal })
        .then(result => { if (!signal.aborted) setMembers(result.members); }, () => { if (!signal.aborted) setFailed(true); });
    } else if (!data) {
      void Promise.all([
        callCapability<Department>(departmentCapabilities.get.id, { id }, { signal }),
        callCapability<{ departments: Department[] }>(departmentCapabilities.list.id, { parentId: id }, { signal }),
      ]).then(([department, result]) => {
        if (!signal.aborted) setData({ department, children: result.departments });
      }, () => { if (!signal.aborted) setFailed(true); });
    }
    return () => controller.abort();
  }, [id, expanded, attempt, data, members]);

  const heads = data?.department.heads ?? [];
  const count = data?.department.directMemberCount;
  const person = ({ memberId, name, picture }: { memberId: string; name?: string; picture?: string }) =>
    <PersonName key={memberId} id={memberId} entry={name ? { name } : undefined} defer fitViewport className="pc-member">
      {name && <><Avatar entry={{ kind: "person", id: memberId, name, picture }}/><UserText>{name}</UserText></>}
    </PersonName>;

  return <>
    {organization && <span className="pc-line"><UserText>{organization}</UserText></span>}
    {heads.length > 0 && <>
      <strong className="pc-label">{t("workspace.people.departmentHeads")}</strong>
      {heads.map(person)}
    </>}
    {data && data.children.length > 0 && <>
      <strong className="pc-label">{t("workspace.people.children")}</strong>
      {data.children.map(child => <button key={child.id} type="button" className="pc-item" onClick={() => open(child)}>
        <UserText>{child.name}</UserText><ChevronRight size={18}/>
      </button>)}
    </>}
    {data && <button type="button" className="pc-item" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      {t("workspace.people.departmentMembers")}
      {count !== undefined && <span className="pc-line">{count}</span>}
      <ChevronRight size={18}/>
    </button>}
    {expanded && members && <>
      {!members.length && <span className="pc-line">{t("workspace.people.noMembers")}</span>}
      {members.slice(0, limit).map(person)}
      {members.length > limit && <button type="button" className="pc-link" onClick={() => setLimit(value => value + 10)}>{t("workspace.people.more")}</button>}
    </>}
    {failed ? <>
      <span role="alert" className="pc-line">{t("workspace.people.detailsError")}</span>
      <button type="button" className="pc-link" onClick={() => setAttempt(value => value + 1)}>{t("workspace.tryAgain")}</button>
    </> : (!data || (expanded && !members)) && <LoadingBar label={t("workspace.picker.loading")}/>}
  </>;
}
