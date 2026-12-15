import { useEffect, useId, useState, type ReactNode } from "react";
import { OWN_ACCOUNTS } from "@open-workspace/core/accounts";
import type { User } from "@open-workspace/core/api";
import { useSession } from "./account";
import { groupAccountApps, useAccountApps } from "./account-apps";
import { Avatar } from "./AccountMenu";
import type { AppManifest } from "./apps";
import { InsideAccountShell } from "./home/ProductBar";
import { PageSurface } from "./frames/PageSurface";
import { useT } from "./i18n";
import { accountDisplayName } from "./self-identity";
import { AppDisplayName, appPath, Modal, ProductIcon } from "./shell";
import { filesPlace } from "./storage";
import { ArrowLeft, ListChecks, Menu, X } from "./ui/icons";

function NavIcon({ app }: { app: AppManifest }) {
  if (app.Mark) {
    return <span className="account-app-mark" style={{ width: 20, height: 20 }} aria-hidden><app.Mark size={20}/></span>;
  }
  return <ProductIcon kind={app.id} size={20}/>;
}

/**
 * Shared navigation shell for every personal configuration page (`AppManifest.account`): renders the full-width top
 * `ProductBar` above a persistent left navigation rail (collapsing into a slide-over drawer on narrow viewports) so
 * people can move directly between Personal setup, Settings, Signing in and security, Notifications, their Workspace
 * Agent, My agents, Connect an AI assistant, Connections, and Learning privacy without reopening the top-right menu.
 */
export default function AccountShell({ app, children }: { app: AppManifest; children: ReactNode }) {
  const t = useT();
  const drawerTitleId = useId();
  const who = useSession();
  const accountApps = useAccountApps();
  const [drawerOpen, setDrawerOpen] = useState(false);

  useEffect(() => {
    setDrawerOpen(false);
  }, [app.id]);

  const withAccounts = Boolean(who?.methods.some((method) => method.start || method.id === OWN_ACCOUNTS));
  const user: User = who?.principal?.user ?? { id: "local-user", name: "Local user" };
  const name = accountDisplayName(user, withAccounts, t);
  const currentWorkspace = who?.principal?.workspace;
  const groups = groupAccountApps(accountApps);

  // Order "account" first in the left navigation rail (with Personal setup at top), then "agents", then "more".
  const accountGroup = groups.find((group) => group.id === "account");
  const agentsGroup = groups.find((group) => group.id === "agents");
  const moreGroup = groups.find((group) => group.id === "more");
  const orderedGroups = [accountGroup, agentsGroup, moreGroup].filter((group): group is NonNullable<typeof group> => Boolean(group));
  const showOnboarding = withAccounts && Boolean(currentWorkspace);

  const navContent = (onPick?: () => void) => (
    <nav className="ac-nav" aria-label={t("workspace.account.nav")}>
      <div className="ac-nav-head">
        <Avatar user={user} name={name} size={36}/>
        <div>
          <strong>{name}</strong>
          <span>{user.email ?? t(filesPlace().name)}</span>
        </div>
      </div>

      {showOnboarding && !accountGroup && (
        <div className="ac-nav-section">
          <h2 className="ac-nav-label">{t("workspace.account.section.account")}</h2>
          <a className="ac-nav-link" href="#/onboarding" onClick={onPick}>
            <ListChecks size={20}/>
            <span>{t("workspace.onboarding.menuEntry")}</span>
          </a>
        </div>
      )}

      {orderedGroups.map((group) => (
        <div key={group.id} className="ac-nav-section">
          <h2 className="ac-nav-label">{t(`workspace.account.section.${group.id}`)}</h2>
          {group.id === "account" && showOnboarding && (
            <a className="ac-nav-link" href="#/onboarding" onClick={onPick}>
              <ListChecks size={20}/>
              <span>{t("workspace.onboarding.menuEntry")}</span>
            </a>
          )}
          {group.apps.map((entry) => (
            <a
              key={entry.id}
              className="ac-nav-link"
              href={appPath(entry)}
              aria-current={entry.id === app.id ? "page" : undefined}
              onClick={onPick}
            >
              <NavIcon app={entry}/>
              <span><AppDisplayName app={entry}/></span>
            </a>
          ))}
        </div>
      ))}

      <div className="ac-nav-foot">
        <a className="ac-nav-link" href="#/files" onClick={onPick}>
          <ArrowLeft size={20} className="ow-mirror"/>
          <span>{t("workspace.account.backToWorkspace")}</span>
        </a>
      </div>
    </nav>
  );

  const drawerButton = (
    <button
      type="button"
      className="ph-menu-button ac-drawer-toggle"
      aria-label={t("workspace.account.menu")}
      aria-expanded={drawerOpen}
      onClick={() => setDrawerOpen(true)}
    >
      <Menu size={24}/>
    </button>
  );

  return (
    <PageSurface
      mode="workspace"
      app={app}
      className="ph ac-shell"
      barLeading={drawerButton}
      sidebar={<aside className="ac-rail">{navContent()}</aside>}
      chrome={{ bodyClassName: "ac-body" }}
      overlays={drawerOpen && (
        <Modal className="phone-drawer ac-drawer" labelledBy={drawerTitleId} onClose={() => setDrawerOpen(false)}>
          <div className="phone-drawer-head">
            <span id={drawerTitleId}>{t("workspace.account.nav")}</span>
            <button type="button" className="icon-button" aria-label={t("workspace.close")} onClick={() => setDrawerOpen(false)}>
              <X size={20}/>
            </button>
          </div>
          {navContent(() => setDrawerOpen(false))}
        </Modal>
      )}
    >
      <div className="ac-content">
        <InsideAccountShell.Provider value={true}>
          {children}
        </InsideAccountShell.Provider>
      </div>
    </PageSurface>
  );
}
