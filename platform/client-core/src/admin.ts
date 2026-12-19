import { createContext, useContext, useEffect, useState, type ComponentType } from "react";
import { SUPER_ADMIN_ROLE_ID, type AdminPrivilegeId } from "@open-workspace/core/admin-privileges";
import type { AdminRoleAssignment } from "@open-workspace/core/admin-roles";
import type { AdminScope } from "@open-workspace/core/departments";
import type { FeatureSuiteId } from "@open-workspace/core/feature-suites";
import type { SetupStepView } from "@open-workspace/core/setup";
import { callCapability } from "./capabilities";

/*
 * What modules add to the Admin console (ADM-02). The console is laid out as Google's: Home, then Directory, Devices,
 * Apps, Security, Reporting, Billing and Account, each a group of pages, with Connections after Apps for what the
 * workspace connects to outside it (the owner, 2026-11-28), which Google's console has no section for. A module contributes a page to a section by
 * saying so in its package.json (`"openWorkspace": { "admin": [...] }`, scripts/modules.mjs), and the console shows
 * it without being edited. The console itself keeps the pages Google's has and nothing here has built yet, greyed,
 * each naming the work package that brings it; a contributed page with the same id takes such a page's place.
 * Every module's settings are pages too, under Apps, drawn by the console from their definitions.
 */

export type AdminSection = "directory" | "devices" | "apps" | "connections" | "security" | "reporting" | "billing" | "account";
export const adminSections: readonly AdminSection[] = ["directory", "devices", "apps", "connections", "security", "reporting", "billing", "account"];

/** What an Admin page is given: the address after `#/admin/p/<id>`, if any. */
export interface AdminPageProps { route: string; panel?: string; settingsRevision?: number; delegatedScopes?: AdminScope[]; roleAssignments?: AdminRoleAssignment[] }

/** Resolves the signed-in member's active delegated department admin scopes and BP57 admin role assignments. */
export function useDelegatedAdminScopes(identity?: string, route = "") {
  const [result, setResult] = useState<{ identity: string; route: string; scopes: AdminScope[]; roleAssignments: AdminRoleAssignment[] }>();
  useEffect(() => {
    if (!identity) return;
    let current = true;
    let version = 0;
    const read = () => {
      const pass = ++version;
      void Promise.all([
        callCapability<{ scopes: AdminScope[] }>("organization.adminscope.list", { mine: true }).then((a) => a.scopes ?? [], () => [] as AdminScope[]),
        callCapability<{ assignments: AdminRoleAssignment[] }>("admin.role.assignment.list", { mine: true }).then((a) => a.assignments ?? [], () => [] as AdminRoleAssignment[]),
      ]).then(([scopes, roleAssignments]) => {
        if (current && pass === version) setResult({ identity, route, scopes, roleAssignments });
      });
    };
    read();
    window.addEventListener("focus", read);
    return () => { current = false; window.removeEventListener("focus", read); };
  }, [identity, route]);
  return result?.identity === identity && result?.route === route ? result : undefined;
}

/** What a member who is neither the organization's owner nor its administrator was given: department scopes and admin roles. */
export interface AdminGrants { scopes: AdminScope[]; roleAssignments: AdminRoleAssignment[] }

/** The grants of the person the console is drawn for; absent for the organization's owners and administrators. */
export const AdminGrantsContext = createContext<AdminGrants | undefined>(undefined);
export const useAdminGrants = () => useContext(AdminGrantsContext);

const organizationWide = (grants: AdminGrants | undefined) => (grants?.roleAssignments ?? []).filter((assignment) => assignment.scopeKind === "organization");
/** Whether any of the grants reaches the whole organization. */
export const administersOrganization = (grants: AdminGrants | undefined) => organizationWide(grants).length > 0;
/** Whether an admin role gives the whole organization's administration, as the server's isUnrestrictedAdmin has it. */
export const isSuperAdministrator = (grants: AdminGrants | undefined) => organizationWide(grants).some((assignment) => assignment.roleId === SUPER_ADMIN_ROLE_ID);
/** Whether the grants give one of the privileges over the whole organization. */
export const holdsPrivilege = (grants: AdminGrants | undefined, ...privileges: readonly AdminPrivilegeId[]) =>
  organizationWide(grants).some((assignment) => privileges.some((privilege) => assignment.effectivePrivileges?.includes(privilege)));
/** Whether the grants give one of the privileges over at least one department, or over the whole organization. */
export const holdsPrivilegeSomewhere = (grants: AdminGrants | undefined, ...privileges: readonly AdminPrivilegeId[]) =>
  [...(grants?.roleAssignments ?? []).map((assignment) => assignment.effectivePrivileges ?? []), ...(grants?.scopes ?? []).map((scope) => scope.privileges)]
    .some((held: readonly string[]) => privileges.some((privilege) => held.includes(privilege)));

/** Whether a page is offered to someone with these grants (AdminPage.privileges). The server decides what each call may do. */
export function mayOpenAdminPage(page: Pick<AdminPage, "deployment" | "privileges">, grants: AdminGrants) {
  if (page.deployment || !page.privileges) return false;
  if (page.privileges === "any") return grants.scopes.length > 0 || grants.roleAssignments.length > 0;
  return holdsPrivilege(grants, ...page.privileges.organization ?? []) || holdsPrivilegeSomewhere(grants, ...page.privileges.department ?? []);
}

export interface AdminPage {
  /** `<module>.<page>`, such as organization.users. The page's address is `#/admin/p/<id>`. */
  id: string;
  section: AdminSection;
  /** English; translated under `<messages>.admin.<id>.name` and `.description`, `messages` being the module's namespace. */
  name: string;
  description?: string;
  messages: string;
  /** Its place in the section. */
  order: number;
  /** For the deployment's administrators alone: the console does not offer it to an organization's. */
  deployment?: boolean;
  /**
   * Who opens the page besides the organization's owners and administrators (BP57): whoever holds one of these
   * privileges over the whole organization, or one of `department` over any department; "any" is everyone who
   * administers something. Without it the page is the owners' and administrators' alone, so a page whose capabilities
   * ask for that membership leaves it out.
   */
  privileges?: "any" | { organization?: readonly AdminPrivilegeId[]; department?: readonly AdminPrivilegeId[] };
  /** Accept authorized bookmarks, but omit the page from navigation, Home, and search. */
  unlisted?: boolean;
  /** Hidden from Admin navigation when the organization has no configured AI model (BP70 / Part P.3). */
  requiresModel?: boolean;
  /** Hidden from Admin navigation and routes when this workspace Feature Suite is disabled (BP93). */
  requiresSuite?: FeatureSuiteId;
  /** Setting keys this page draws itself, omitted from its automatically generated module form. */
  managedSettings?: readonly string[];
  /** Each panel has its own address. The module groups its registered settings alongside its own controls. */
  panels?: {
    title: string;
    items: readonly {
      id: string; label: string; help: string;
      /** Optional picker for mutually independent groups of credentials. Ungrouped settings stay visible. */
      picker?: { label: string; options: Record<string, string>; group: (key: string) => string | undefined };
    }[];
    setting: (key: string) => string;
  };
  /** For routes with their own task bar. The title is a message id; backRoute is relative to this Admin page. */
  fullPage?: (route: string) => { title: string; backRoute: string } | undefined;
  Page: ComponentType<AdminPageProps>;
  /**
   * The steps of the first set-up this module draws (FR1), each by the server's step id: the set-up pages show the
   * component for the step, and a step no page draws shows what it decides and the capabilities that do it.
   */
  setup?: SetupStepPage[];
  /** This Admin page also offers help beside the first-run steps once a model has answered. */
  setupHelp?: true;
  /** An installed module's own contribution to the completed setup page. */
  setupCompletion?: ComponentType<{ servicesOff?: readonly string[] }>;
}

/** What a set-up step's page is handed by the frame (platform/client-core/src/setup). */
export interface SetupStepProps {
  step: SetupStepView;
  /** The step is done: the frame reads the list again and turns to the next step. */
  done(): void;
  /** "Later": the frame records it and turns to the next step. Absent for a required step. */
  later?(): void;
  /** Something answered for the first time, as a model does: the still page comes alive (SET-027). */
  alive(): void;
}
export interface SetupStepPage {
  /** `<module>.<name>`, as the module's server declares it. */
  step: string;
  Step: ComponentType<SetupStepProps>;
}

/** The set-up's step pages every installed module draws, by step id. */
export const setupStepPages = () => new Map(installed.flatMap((page) => page.setup ?? []).map((entry) => [entry.step, entry.Step]));

let installed: AdminPage[] = [];

/** Sets the pages modules contribute. Called once, before the first page, beside the apps. */
export function installAdminPages(pages: AdminPage[]) {
  const ids = new Set<string>();
  for (const page of pages) {
    if (ids.has(page.id)) throw new Error(`Two Admin pages have the id ${page.id}.`);
    if (!adminSections.includes(page.section)) throw new Error(`The Admin page ${page.id} names the section ${page.section}, which the console does not have.`);
    ids.add(page.id);
  }
  installed = [...pages];
}

export const adminPages = () => installed;

/** Keep cross-links to organization settings in sync with the target page's grants. */
export function useOrganizationAdminLink(href: `#/admin/p/${string}`) {
  const grants = useAdminGrants();
  return adminPages().some(page => `#/admin/p/${page.id}` === href && !page.deployment && (!grants || mayOpenAdminPage(page, grants))) ? href : undefined;
}
