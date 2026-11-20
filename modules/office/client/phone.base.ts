import { UniverBaseDashboardMobileUIPlugin } from "@univerjs-pro/bases-dashboard-ui";
import { UniverBasesMobileUIPlugin } from "@univerjs-pro/bases-ui";
import { phonePlugins } from "./phone";
import { sharedPhonePlugins, workbench } from "./phone.shared";

// Smart tables on a phone.
export default phonePlugins([...sharedPhonePlugins, UniverBasesMobileUIPlugin, UniverBaseDashboardMobileUIPlugin], workbench);
