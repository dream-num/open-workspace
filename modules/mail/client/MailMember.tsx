import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { errorText } from "@open-workspace/client-core/shell";
import { Button } from "@open-workspace/client-core/ui/Button";
import { SelectControl } from "@open-workspace/client-core/ui/Select";

interface Member { userId: string; name: string; email?: string }
interface Department { id: string; displayPath?: string; name: string }
const pageSize = 20;

/** Only query the directory when the administrator uses this particular picker. */
export function MailMember({ label, value, onChange, exclude = [] }: {
  label: string; value: string; onChange(id: string): void; exclude?: string[];
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [department, setDepartment] = useState("");
  const [departments, setDepartments] = useState<Department[]>([]);
  const [offset, setOffset] = useState(0);
  const [members, setMembers] = useState<Member[]>([]);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState("");
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void callCapability<{ departments: Department[] }>("organization.department.list", {}, { signal: controller.signal })
      .then(result => setDepartments(result.departments), () => setDepartments([]));
    return () => controller.abort();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setFailure("");
    const timer = setTimeout(() => {
      void callCapability<Member[]>("organization.member.list", {
        query: query.trim(), department, activeOnly: true, offset, limit: pageSize + 1,
      }, { signal }).then(rows => {
        if (!signal.aborted) setMembers(rows);
      }, error => {
        if (!signal.aborted) setFailure(errorText(error));
      }).finally(() => { if (!signal.aborted) setLoading(false); });
    }, query ? 250 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [open, query, department, offset]);
  const reset = (start = 0) => {
    onChange("");
    setOffset(start);
    setMembers([]);
  };
  return <div className="ad-field" onFocus={() => setOpen(true)}>
    <label className="ad-field">{t("mail.admin.findMember")}
      <input type="search" className="ad-input" maxLength={200} value={query} onChange={event => { reset(); setQuery(event.target.value); }}/>
    </label>
    {departments.length > 0 && <SelectControl className="ad-input" aria-label={t("mail.admin.department")} value={department}
      onChange={event => { reset(); setDepartment(event.target.value); }}>
      <option value="">{t("mail.admin.allDepartments")}</option>
      {departments.map(item => <option key={item.id} value={item.id}>{item.displayPath || item.name}</option>)}
    </SelectControl>}
    {loading && <LoadingBar label={t("mail.admin.loading")}/>}
    <label className="ad-field">{label}
      <SelectControl className="ad-input" required value={value} onChange={event => onChange(event.target.value)}>
        <option value="">{t(open && !loading && !members.length ? "mail.admin.noMember" : "mail.admin.choosePerson")}</option>
        {members.slice(0, pageSize).filter(person => !exclude.includes(person.userId)).map(member =>
          <option key={member.userId} value={member.userId}>{member.email ? `${member.name} (${member.email})` : member.name}</option>)}
      </SelectControl>
    </label>
    {failure && <span role="alert" className="ad-error">{failure}</span>}
    <div className="ad-actions">
      {offset > 0 && <Button variant="text" onClick={() => reset(offset - pageSize)}>{t("mail.admin.previousPage")}</Button>}
      {members.length > pageSize && <Button variant="text" onClick={() => reset(offset + pageSize)}>{t("mail.admin.nextPage")}</Button>}
    </div>
  </div>;
}
