import { lazy, Suspense, useState } from "react";
import type { User } from "@open-workspace/core/api";
import { useSession } from "./account";
import { useBrand } from "./brand";
import { useT } from "./i18n";
import { Popover } from "./shell";
import { UserText } from "./text";

const AccountPanel = lazy(() => import("./AccountPanel"));
const AppsWithAccess = lazy(() => import("./AppsWithAccess"));

// Someone without a picture gets their initial on a color that stays theirs.
const tones = ["#1a73e8", "#d93025", "#188038", "#e37400", "#9334e6", "#129eaf", "#c2185b", "#5f6368"];
const toneOf = (id: string) => tones[[...id].reduce((sum, letter) => (sum * 31 + letter.codePointAt(0)!) >>> 0, 7) % tones.length];

export function Avatar({ user, name = user.name, size }: { user: User; name?: string; size: number }) {
  const circle = { width: size, height: size };
  // A picture kept elsewhere is fetched without saying which page asked for it.
  if (user.picture) return <img className="avatar" style={circle} src={user.picture} alt="" referrerPolicy="no-referrer"/>;
  return <span className="avatar" style={{ ...circle, background: toneOf(user.id), fontSize: Math.round(size / 2) }} aria-hidden>
    {[...name.trim()][0]?.toLocaleUpperCase() ?? "?"}
  </span>;
}

/**
 * The organization's own mark in a header, before the account, where Google Workspace shows a company's logo
 * (docs/ui/admin.md, "Brand"): the logo, or the name where there is no logo; on a phone the small mark, or nothing.
 */
function OrganizationMark() {
  const brand = useBrand();
  if (!brand?.logo && !brand?.mark && !brand?.name) return null;
  const name = brand.name ?? "";
  return <span className="account-brand" title={name || undefined}>
    {brand.logo ? <img className="account-brand-logo" src={brand.logo.url} alt={name}/> : name ? <span className="account-brand-name"><UserText>{name}</UserText></span> : null}
    {brand.mark && <img className="account-brand-mark" src={brand.mark.url} alt={name}/>}
  </span>;
}

/**
 * The picture at the end of every header, and behind it who is using the workspace (AccountPanel.tsx). The panel's
 * code loads when the menu is first opened. Before it stands the organization's own mark, unless the header shows
 * it elsewhere (`organization={false}`).
 */
export function AccountMenu({ organization = true }: { organization?: boolean } = {}) {
  const t = useT();
  const who = useSession();
  const [appsOpen, setAppsOpen] = useState(false);
  const withAccounts = Boolean(who?.methods.some((method) => method.start));
  const user: User = who?.principal?.user ?? { id: "local-user", name: "Local user" };
  // The local person's name is a description, so it is said in the reader's language. A real name is not.
  const name = withAccounts ? user.name : t(user.name);
  return <>{organization && <OrganizationMark/>}<Popover className="account" label={`${t("workspace.account")}: ${name}${user.email ? ` (${user.email})` : ""}`}
    icon={<Avatar user={user} name={name} size={32}/>} offset={14} inset={29}>
    <Suspense fallback={<div className="account-panel" role="status"/>}><AccountPanel onApps={() => setAppsOpen(true)}/></Suspense>
  </Popover>{appsOpen && <Suspense fallback={null}><AppsWithAccess onClose={() => setAppsOpen(false)}/></Suspense>}</>;
}
