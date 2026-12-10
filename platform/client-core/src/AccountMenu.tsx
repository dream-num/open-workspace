import { lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { User } from "@open-workspace/core/api";
import { useSession } from "./account";
import { useBrand } from "./brand";
import { useT } from "./i18n";
import {
  accountDisplayName,
  accountPillName,
  formatIdentityDetails,
  hasWorkspaceAccounts,
  useSelfIdentity,
  workspaceRoleMessage,
} from "./self-identity";
import { Popover } from "./shell";
import { UserText } from "./text";

const AccountPanel = lazy(() => import("./AccountPanel"));

const TOOLTIP_DELAY_MS = 160;
const TOOLTIP_GAP_PX = 6;
const VIEWPORT_MARGIN_PX = 8;

// Someone without a picture gets their initial on a color from the active interface pack's avatar palette.
const tones = [
  "var(--ow-palette-avatar-0, #1a73e8)", "var(--ow-palette-avatar-1, #d93025)",
  "var(--ow-palette-avatar-2, #188038)", "var(--ow-palette-avatar-3, #e37400)",
  "var(--ow-palette-avatar-4, #9334e6)", "var(--ow-palette-avatar-5, #129eaf)",
  "var(--ow-palette-avatar-6, #c2185b)", "var(--ow-palette-avatar-7, #5f6368)",
];
const toneOf = (id: string) => tones[[...id].reduce((sum, letter) => (sum * 31 + letter.codePointAt(0)!) >>> 0, 7) % tones.length];

export function Avatar({ user, name = user.name, size }: { user: User; name?: string; size: number }) {
  const circle = { width: size, height: size };
  // A picture kept elsewhere is fetched without saying which page asked for it.
  if (user.picture) return <img className="avatar" style={circle} src={user.picture} alt="" referrerPolicy="no-referrer"/>;
  const source = name.trim() || user.email?.trim() || "";
  return <span className="avatar" style={{ ...circle, background: toneOf(user.id), fontSize: Math.round(size / 2) }} aria-hidden>
    {[...source][0]?.toLocaleUpperCase() ?? "?"}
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

interface TooltipPosition {
  trigger: HTMLElement;
  left: number;
  top: number;
  ready: boolean;
}

/**
 * The account entry at the end of every header, and behind it who is using the workspace (AccountPanel.tsx).
 * When a signed-in person has a personal display name, it renders as a compact pill (`Name + Avatar`) and
 * collapses back to a bare avatar when unset or on narrow screens. Hovering or keyboard-focusing shows a
 * structured dark tooltip with organization, name & role, department/title, and email; the directory metadata
 * is silently prefetched after sign-in so hover and panel opening show it with zero latency.
 */
export function AccountMenu({ organization = true }: { organization?: boolean } = {}) {
  const t = useT();
  const who = useSession();
  const tooltipId = useId();
  const [menuOpen, setMenuOpen] = useState(false);
  const [tip, setTip] = useState<TooltipPosition | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | undefined>(undefined);

  const withAccounts = hasWorkspaceAccounts(who);
  const user: User = who?.principal?.user ?? { id: "local-user", name: "Local user" };
  // The local person's name is a description, so it is said in the reader's language. A real name is not.
  const name = accountDisplayName(user, withAccounts, t);
  const pillName = accountPillName(who);
  const current = who?.principal?.workspace;
  const roleKey = workspaceRoleMessage(current?.role);
  const roleLabel = roleKey ? t(roleKey) : undefined;
  const selfIdentity = useSelfIdentity(who);
  const detailLine = formatIdentityDetails(selfIdentity);
  const orgLine = withAccounts && current?.name ? current.name : t("workspace.account");
  const personLine = withAccounts && roleLabel ? `${name} · ${roleLabel}` : name;

  const hideTooltip = useCallback(() => {
    window.clearTimeout(timerRef.current);
    timerRef.current = undefined;
    setTip(null);
  }, []);

  const scheduleTooltip = useCallback((trigger: HTMLElement, immediate: boolean) => {
    if (menuOpen) return;
    window.clearTimeout(timerRef.current);
    const open = () => {
      if (!trigger.isConnected || trigger.getAttribute("aria-expanded") === "true") return;
      const rect = trigger.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;
      setTip({ trigger, left: rect.right, top: rect.bottom + TOOLTIP_GAP_PX, ready: false });
    };
    if (immediate) open();
    else timerRef.current = window.setTimeout(open, TOOLTIP_DELAY_MS);
  }, [menuOpen]);

  useEffect(() => () => {
    window.clearTimeout(timerRef.current);
  }, []);

  useEffect(() => {
    if (!tip) return;
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") hideTooltip(); };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", hideTooltip, true);
    window.addEventListener("resize", hideTooltip);
    window.addEventListener("hashchange", hideTooltip);
    window.addEventListener("blur", hideTooltip);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", hideTooltip, true);
      window.removeEventListener("resize", hideTooltip);
      window.removeEventListener("hashchange", hideTooltip);
      window.removeEventListener("blur", hideTooltip);
    };
  }, [tip, hideTooltip]);

  useLayoutEffect(() => {
    if (!tip || !tipRef.current) return;
    if (!tip.trigger.isConnected) { setTip(null); return; }
    const trigger = tip.trigger.getBoundingClientRect();
    const box = tipRef.current.getBoundingClientRect();
    const rtl = getComputedStyle(tip.trigger).direction === "rtl";
    const idealLeft = rtl ? trigger.left : trigger.right - box.width;
    const maxLeft = Math.max(VIEWPORT_MARGIN_PX, window.innerWidth - box.width - VIEWPORT_MARGIN_PX);
    const left = Math.round(Math.min(maxLeft, Math.max(VIEWPORT_MARGIN_PX, idealLeft)));
    let top = Math.round(trigger.bottom + TOOLTIP_GAP_PX);
    if (top + box.height > window.innerHeight - VIEWPORT_MARGIN_PX) {
      top = Math.round(Math.max(VIEWPORT_MARGIN_PX, trigger.top - box.height - TOOLTIP_GAP_PX));
    }
    if (tip.ready && tip.left === left && tip.top === top) return;
    setTip((prev) => prev && prev.trigger === tip.trigger ? { ...prev, left, top, ready: true } : prev);
  }, [tip, orgLine, personLine, detailLine, user.email]);

  const tooltip = tip && !menuOpen ? (
    <div
      ref={tipRef}
      id={tooltipId}
      className="account-tooltip"
      role="tooltip"
      style={{ left: tip.left, top: tip.top, opacity: tip.ready ? 1 : 0 }}
    >
      <span className="account-tooltip-org"><UserText>{orgLine}</UserText></span>
      <span className="account-tooltip-person"><UserText>{personLine}</UserText></span>
      {detailLine && <span className="account-tooltip-line"><UserText>{detailLine}</UserText></span>}
      {user.email && <span className="account-tooltip-line"><UserText>{user.email}</UserText></span>}
    </div>
  ) : null;

  const triggerIcon = pillName
    ? <><span className="account-trigger-name"><UserText>{pillName}</UserText></span><Avatar user={user} name={name} size={32}/></>
    : <Avatar user={user} name={name} size={32}/>;

  return <>{organization && <OrganizationMark/>}<Popover
    className={pillName ? "account account-named" : "account"}
    label={`${t("workspace.account")}: ${name}${user.email ? ` (${user.email})` : ""}`}
    icon={triggerIcon}
    customTooltip
    tooltip={tooltip}
    describedBy={tooltip ? tooltipId : undefined}
    onOpenChange={(open) => { setMenuOpen(open); if (open) hideTooltip(); }}
    onTriggerPointerEnter={(event) => { if (event.pointerType !== "touch") scheduleTooltip(event.currentTarget, false); }}
    onTriggerPointerLeave={hideTooltip}
    onTriggerPointerDown={hideTooltip}
    onTriggerFocus={(event) => {
      let keyboardFocus = false;
      try { keyboardFocus = event.currentTarget.matches(":focus-visible"); } catch { keyboardFocus = false; }
      if (keyboardFocus) scheduleTooltip(event.currentTarget, true);
    }}
    onTriggerBlur={hideTooltip}
    offset={10}
    inset={0}
  >
    <Suspense fallback={<div className="account-panel" role="status"/>}><AccountPanel/></Suspense>
  </Popover></>;
}
