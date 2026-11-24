import { UniverBaseDashboardMobileUIPlugin } from "@univerjs-pro/bases-dashboard-ui";
import { UniverBasesMobileUIPlugin } from "@univerjs-pro/bases-ui";
import { phonePlugins } from "./phone.ts";
import { sharedPhonePlugins, workbench } from "./phone.shared.ts";

// Smart tables on a phone.
export default phonePlugins([...sharedPhonePlugins, UniverBasesMobileUIPlugin, UniverBaseDashboardMobileUIPlugin], workbench);
