import { createContext, useContext, useRef } from "react";
import { useT } from "../i18n";
import { Search, X } from "../ui/icons";
import { pageSurfaceFrame } from "./own";
import type { PageSurfaceProps } from "./places";
import { useRegisterPageSurface } from "./shell-store";

/** Standard search input used in `PageSurface` `barSearch` places (renders as `.ph-search` in inline bars and lifts cleanly to topBar in persistent shells). */
export function SurfaceSearchBox({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  const t = useT();
  const field = useRef<HTMLInputElement>(null);
  return (
    <form className="ph-search" role="search" onSubmit={(event) => { event.preventDefault(); field.current?.focus(); }}>
      <button type="submit" aria-label={t("workspace.search")} title={t("workspace.search")}><Search size={22}/></button>
      <input
        ref={field}
        type="search"
        placeholder={label}
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {value && (
        <button
          type="button"
          aria-label={t("workspace.clearSearch")}
          title={t("workspace.clearSearch")}
          onClick={() => { onChange(""); field.current?.focus(); }}
        >
          <X size={22}/>
        </button>
      )}
    </form>
  );
}

/**
 * Indicates that the current subtree is already rendered inside a `<PageSurface>` so nested legacy components
 * (such as an inner `ProductBar` inside an account page) do not duplicate the workspace bar.
 */
export const InsidePageSurface = createContext(false);

export const useInsidePageSurface = () => useContext(InsidePageSurface);

/**
 * Declarative page regions (U6, docs/design/interface-packs.md, section 4.2). Every signed-in workspace or file page
 * renders `<PageSurface>` and names its semantic regions (`mode`, `sidebar`, `barSearch`, `barNavigation`,
 * `barActions`, `helpExtras`, `accountItems`, `children`). The active interface pack decides where each region stands.
 */
export function PageSurface(props: PageSurfaceProps) {
  const nested = useInsidePageSurface();
  const active = !nested && props.mode !== "outside";
  useRegisterPageSurface(
    active,
    {
      mode: props.mode === "outside" ? "workspace" : props.mode,
      hasSidebar: Boolean(props.sidebar),
      appId: props.app?.id,
    },
    {
      barSearch: props.barSearch,
      helpExtras: props.helpExtras,
      accountStatus: props.accountStatus,
      accountItems: props.accountItems,
      accountOrganization: props.accountOrganization,
      title: props.title,
    },
  );
  if (nested) {
    // Nested inside an enclosing PageSurface (such as AccountShell wrapping Notifications): avoid a duplicate outer bar/sheet.
    const Tag = props.chrome?.as ?? "div";
    if (!props.className && !props.sidebar && !props.aside && !props.overlays && !props.rootRef && !props.style) {
      return <>{props.children}</>;
    }
    return (
      <Tag ref={props.rootRef as never} className={props.className} style={props.style}>
        {props.sidebar}
        {props.children}
        {props.aside}
        {props.overlays}
      </Tag>
    );
  }
  const Frame = pageSurfaceFrame();
  return (
    <InsidePageSurface.Provider value={true}>
      <Frame {...props}/>
    </InsidePageSurface.Provider>
  );
}
