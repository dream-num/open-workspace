import { UniverSlidesChartMobileUIPlugin } from "@univerjs-pro/slides-chart-ui";
import { UniverSlidesPrintMobileUIPlugin } from "@univerjs-pro/slides-print";
import { UniverSlidesTableMobileUIPlugin } from "@univerjs-pro/slides-table-ui";
import { UniverSlidesThreadCommentMobileUIPlugin } from "@univerjs-pro/slides-thread-comment-ui";
import { UniverSlidesMobileUIPlugin } from "@univerjs-pro/slides-ui";
import { phonePlugins } from "./phone";
import { sharedPhonePlugins, workbench } from "./phone.shared";

// Slides on a phone.
export default phonePlugins([
  ...sharedPhonePlugins, UniverSlidesMobileUIPlugin, UniverSlidesChartMobileUIPlugin, UniverSlidesTableMobileUIPlugin,
  UniverSlidesThreadCommentMobileUIPlugin, UniverSlidesPrintMobileUIPlugin,
], workbench);
