import type { ReactNode } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { UserText } from "@open-workspace/client-core/text";
import { CalendarDays, ClipboardList, ExternalLink, FileText, KeyRound, Mail } from "@open-workspace/client-core/ui/icons";
import type { WorkspaceRequest } from "@open-workspace/core/request";
import { ReplyBody } from "./RequestReply";

const previewTypes = {
  access: { icon: FileText, label: "identity.request.type.access" },
  confirmation: { icon: KeyRound, label: "identity.request.type.confirmation" },
  exception: { icon: KeyRound, label: "identity.request.type.exception" },
  grant: { icon: KeyRound, label: "identity.request.type.grant" },
  plan: { icon: ClipboardList, label: "identity.request.plan.acts" },
};

export function FactList({ rows }: { rows: [string, ReactNode][] }) {
  return rows.length > 0 && <dl className="rq-facts">{rows.map(([label, value]) =>
    <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

function Addresses({ addresses }: { addresses: string[] }) {
  return <span className="rq-addresses">{addresses.map(address =>
    <span className="rq-address" key={address}><UserText>{address}</UserText></span>)}</span>;
}

/** Display only addresses the server confirmed, in the envelope fields in which they will be sent. */
function MailPreview({ request, mail }: { request: WorkspaceRequest; mail: NonNullable<WorkspaceRequest["input"]> }) {
  const t = useT();
  const rows: [string, ReactNode][] = [];
  const sender = request.resource?.id ?? mail.mailbox;
  if (typeof sender === "string" && sender) rows.push([t("identity.request.mail.from"), <UserText>{sender}</UserText>]);
  const recipients = request.shown?.recipients ?? [];
  const remaining = new Set(recipients);
  for (const header of ["to", "cc", "bcc"] as const) {
    const listed = mail[header];
    if (!Array.isArray(listed)) continue;
    const addresses = new Set(listed.filter((entry): entry is string => typeof entry === "string").map(entry => entry.trim().toLowerCase()));
    const confirmed = recipients.filter(entry => addresses.has(entry.trim().toLowerCase()));
    if (!confirmed.length) continue;
    rows.push([t(`identity.request.mail.${header}`), <Addresses addresses={confirmed}/>]);
    for (const address of confirmed) remaining.delete(address);
  }
  if (remaining.size) rows.push([t("identity.request.mail.otherRecipients"), <Addresses addresses={[...remaining]}/>]);
  const subject = typeof mail.subject === "string" && mail.subject.trim() || t("identity.request.mail.noSubject");
  return <>
    <div className="rq-preview-heading"><span className="rq-symbol"><Mail size={23}/></span><div>
      <p className="rq-caption">{t("identity.request.mail.preview")}</p><h2><UserText>{subject}</UserText></h2>
    </div></div>
    <FactList rows={rows}/>
    <section className="rq-prose"><h3>{t("identity.request.mail.body")}</h3>
      <p><UserText>{typeof mail.text === "string" && mail.text || t("identity.request.mail.empty")}</UserText></p></section>
  </>;
}

function PlanActs({ request }: { request: WorkspaceRequest }) {
  const t = useT();
  if (!request.plan) return null;
  return <ol className="rq-plan">{request.plan.acts.map((act, index) => <li key={index} data-capability={act.capability}>
    <strong><UserText>{act.description}</UserText></strong> <code>{act.capability}</code>
    {act.target && <div><UserText>{t("identity.request.plan.on", { type: act.target.type, id: act.target.id })}</UserText></div>}
    <pre><UserText>{JSON.stringify(act.input, null, 2)}</UserText></pre>
    {act.why && <div><UserText>{t("identity.request.plan.why", { why: act.why })}</UserText></div>}
  </li>)}</ol>;
}

export function RequestPreview({ request, mail, reviewingMail }: {
  request: WorkspaceRequest; mail?: WorkspaceRequest["input"]; reviewingMail: boolean;
}) {
  const t = useT();
  const { resource, shown } = request;
  const governedMail = reviewingMail && request.deciders.some(decider => decider.kind === "managers" && decider.type === "automation.taskowner");
  const access = request.kind === "access";
  const calendar = /^calendar\.event\./.test(request.capability ?? "");
  const publication = shown?.site;
  const { icon: Icon, label } = calendar ? { icon: CalendarDays, label: "identity.request.type.calendar" }
    : publication ? { icon: FileText, label: "identity.request.site.publish" } : previewTypes[request.kind];
  const rows: [string, ReactNode][] = [];
  if (!mail && resource && !access) rows.push([t("identity.request.fact.resource"), <UserText>{resource.name ?? resource.id}</UserText>]);
  if (!mail && shown?.recipients?.length) rows.push([t("identity.request.fact.recipients"), <UserText>{shown.recipients.join(", ")}</UserText>]);
  if (shown?.guests?.length) rows.push([t("identity.request.fact.guests"), <UserText>{shown.guests.join(", ")}</UserText>]);
  if (shown?.attachments?.length) rows.push([t(publication ? "identity.request.site.media" : "identity.request.fact.attachments"), <UserText>{shown.attachments.map(file => file.version
    ? t("identity.request.fact.attachmentVersion", { name: file.name ?? file.id, version: file.version }) : file.name ?? file.id).join(", ")}</UserText>]);
  if (shown?.audience) rows.push([t("identity.request.fact.audience"), <UserText>{shown.audience}</UserText>]);
  if (publication) {
    rows.push([t("identity.request.site.address"), <UserText>{publication.address}</UserText>]);
    const audience = publication.audience.map(subject => subject.kind === "members" ? t("identity.request.site.members")
      : subject.kind === "group" ? t("identity.request.site.group", { id: subject.id ?? "" }) : subject.id ?? subject.kind);
    if (publication.inherited) audience.push(t("identity.request.site.inherited"));
    rows.push([t("identity.request.fact.audience"), <UserText>{audience.join(", ") || t("identity.request.site.restricted")}</UserText>]);
  }
  if (shown?.targetVersion) rows.push([t("identity.request.fact.targetVersion"), <UserText>{shown.targetVersion}</UserText>]);
  return <section className="rq-preview">
    {mail ? <MailPreview request={request} mail={mail}/> : <div className="rq-preview-heading"><span className="rq-symbol"><Icon size={23}/></span><div>
      {access && resource?.name ? <><p className="rq-caption">{t("identity.request.type.access")}</p><h2><UserText>{resource.name}</UserText></h2></>
        : <h2>{t(label)}</h2>}
    </div>{access && resource && request.mayDecide && <a className="rq-file-link" href={`/d/${encodeURIComponent(resource.id)}`}>
      {t("identity.request.openFile")}<ExternalLink size={15}/></a>}</div>}
    {request.description && !access && !mail && <p><UserText>{request.description}</UserText></p>}
    <FactList rows={rows}/>
    {request.message && !governedMail && <section className="rq-prose"><h3>{t("identity.request.message")}</h3><p><UserText>{request.message}</UserText></p></section>}
    {reviewingMail && !mail && <p role="alert">{t("identity.request.mail.unavailable")}</p>}
    {request.kind === "plan" && <PlanActs request={request}/>}
    {request.mayDecide && <ReplyBody request={request}/>}
  </section>;
}
