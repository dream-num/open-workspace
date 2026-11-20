import type { User } from "@open-workspace/core/api";
import { signOut, useSession } from "./account";
import { formFactorChoice, setFormFactor, useFormFactor } from "./formFactor";
import { useT } from "./i18n";
import { Popover } from "./shell";
import { filesPlace } from "./storage";
import { LogOut, Monitor, Smartphone, X } from "./ui/icons";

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
 * The picture at the end of every header, and behind it who is using the workspace. With accounts that is
 * the person who signed in, and this is where they sign out. A workspace of one's own has one person and no
 * accounts; the menu says so instead.
 */
export function AccountMenu() {
  const t = useT();
  const who = useSession();
  const withAccounts = Boolean(who?.methods.some((method) => method.start));
  const user: User = who?.principal?.user ?? { id: "local-user", name: "Local user" };
  // The local person's name is a description, so it is said in the reader's language. A real name is not.
  const name = withAccounts ? user.name : t(user.name);
  // On a phone, the desktop arrangement can be asked for, as Google's pages offer "Desktop version", and given up again.
  const form = useFormFactor();
  const fixed = formFactorChoice() !== "auto";
  const switcher = form === "mobile"
    ? <button type="button" className="account-row" onClick={() => setFormFactor("desktop")}><Monitor size={24}/>{t("workspace.desktopVersion")}</button>
    : fixed && <button type="button" className="account-row" onClick={() => setFormFactor("auto")}><Smartphone size={24}/>{t("workspace.mobileVersion")}</button>;
  return <Popover className="account" label={`${t("workspace.account")}: ${name}${user.email ? ` (${user.email})` : ""}`}
    icon={<Avatar user={user} name={name} size={32}/>} offset={14} inset={29}>
    <div className="account-panel">
      <button type="button" className="account-close" aria-label={t("workspace.close")} title={t("workspace.close")}><X size={24}/></button>
      <div className="account-person">
        <Avatar user={user} name={name} size={56}/>
        <div><strong>{name}</strong><span>{user.email ?? t(filesPlace().name)}</span></div>
      </div>
      {withAccounts
        ? <button type="button" className="account-row" onClick={() => void signOut()}><LogOut size={24}/>{t("workspace.signOut")}</button>
        : <p className="account-note">{t("workspace.thisWorkspaceHasNoAccountsEveryone")}</p>}
      {switcher}
    </div>
  </Popover>;
}
