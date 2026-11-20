// Written by scripts/modules.mjs from the `openWorkspace` field of each module's package.json; `pnpm modules` writes
// it again. A module is added by saying so in its own package.json, not here.
import type { AppManifest } from "@open-workspace/client-core/apps";
import { admin } from "@open-workspace/admin-client";
import { calendar } from "@open-workspace/calendar-client";
import { chat } from "@open-workspace/chat-client";
import { contacts } from "@open-workspace/contacts-client";
import { drive } from "@open-workspace/drive-client";
import { mail } from "@open-workspace/mail-client";
import { meet } from "@open-workspace/meet-client";
import { office } from "@open-workspace/office-client";
import { sites } from "@open-workspace/sites-client";

/** The apps of this workspace, in the order the launcher shows them. */
export const installedApps: AppManifest[] = [mail, meet, chat, contacts, drive, calendar, ...office, sites, admin];
