import { createContext, useContext } from "react";
import { pageSurfaceFrame } from "./own";
import type { PageSurfaceProps } from "./places";
import { useRegisterPageSurface } from "./shell-store";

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
  const active = props.mode !== "outside";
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
  const Frame = pageSurfaceFrame();
  return (
    <InsidePageSurface.Provider value={true}>
      <Frame {...props}/>
    </InsidePageSurface.Provider>
  );
}
