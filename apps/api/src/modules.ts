// Written by scripts/modules.mjs from the `openWorkspace` field of each module's package.json; `pnpm modules` writes
// it again. A module is added by saying so in its own package.json, not here.
import type { ServerModule } from "@open-workspace/server-core/module";
import { admin } from "@open-workspace/admin-server";
import { authorization } from "@open-workspace/authorization-server";
import { automation } from "@open-workspace/automation-server";
import { calendar } from "@open-workspace/calendar-server";
import { chat } from "@open-workspace/chat-server";
import { contacts } from "@open-workspace/contacts-server";
import { copilot } from "@open-workspace/copilot-server";
import { files } from "@open-workspace/drive-server";
import { localization } from "@open-workspace/localization-server";
import { mail } from "@open-workspace/mail-server";
import { media } from "@open-workspace/media-server";
import { meet } from "@open-workspace/meet-server";
import { covers } from "@open-workspace/office-server/covers";
import { exchange } from "@open-workspace/office-server/exchange";
import { office } from "@open-workspace/office-server/tools";
import { organization } from "@open-workspace/organization-server";
import { region } from "@open-workspace/region-server";
import { sites } from "@open-workspace/sites-server";

/** The modules this server has, in the order they start and report. WORKSPACE_MODULES chooses which a deployment loads. */
export const installed: ServerModule[] = [exchange, covers, files, office, admin, organization, authorization, region, localization, media, mail, calendar, chat, meet, contacts, sites, automation, copilot];
