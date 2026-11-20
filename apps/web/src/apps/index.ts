import { install } from "@open-workspace/client-core/apps";
import { setStarterFiles } from "@open-workspace/client-core/storage";
import { installedApps } from "./modules";
import { starterFiles } from "./samples";

/*
 * The apps of this workspace, in the order the launcher shows them. Each module's client says it is one in its
 * package.json, and `pnpm modules` writes the list (modules.ts); platform/client-core/src/apps.ts says what a
 * manifest holds. Modules do not import each other; what two of them both need belongs in platform/client-core/src.
 */
install(installedApps);
setStarterFiles(starterFiles);
