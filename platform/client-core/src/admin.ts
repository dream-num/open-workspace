import type { AdministeredGroup } from "@open-workspace/core/group-administration";
import type { ComponentType } from "react";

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
export interface AdminPageProps { route: string; delegatedGroup?: AdministeredGroup }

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
  /** For routes with their own task bar. The title is a message id; backRoute is relative to this Admin page. */
  fullPage?: (route: string) => { title: string; backRoute: string } | undefined;
  Page: ComponentType<AdminPageProps>;
}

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
