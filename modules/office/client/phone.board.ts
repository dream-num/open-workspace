import { UniverBoardsChartMobileUIPlugin } from "@univerjs-pro/boards-chart-ui";
import { UniverBoardsMindMobileUIPlugin } from "@univerjs-pro/boards-mind-ui";
import { UniverBoardsResourcesMobileUIPlugin } from "@univerjs-pro/boards-resources-ui";
import { UniverBoardsTableMobileUIPlugin } from "@univerjs-pro/boards-table-ui";
import { UniverBoardsThreadCommentMobileUIPlugin } from "@univerjs-pro/boards-thread-comment-ui";
import { UniverBoardsMobileUIPlugin } from "@univerjs-pro/boards-ui";
import { UniverDocsLatexMobileUIPlugin } from "@univerjs-pro/docs-latex-ui";
import { phonePlugins } from "./phone";
import { sharedPhonePlugins, workbench } from "./phone.shared";

// Whiteboards on a phone.
export default phonePlugins([
  ...sharedPhonePlugins, UniverBoardsMobileUIPlugin, UniverBoardsChartMobileUIPlugin, UniverBoardsMindMobileUIPlugin,
  UniverBoardsResourcesMobileUIPlugin, UniverBoardsTableMobileUIPlugin, UniverBoardsThreadCommentMobileUIPlugin,
  UniverDocsLatexMobileUIPlugin,
], workbench);
