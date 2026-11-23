import { UniverPdfsMobilePrintPlugin } from "@univerjs-pro/pdfs-print";
import { UniverPdfsMobileUIPlugin } from "@univerjs-pro/pdfs-ui";
import { UniverDocsMobileUIPlugin } from "@univerjs/docs-ui";
import { phonePlugins } from "./phone";
import { workbench } from "./phone.shared";

export default phonePlugins([UniverDocsMobileUIPlugin, UniverPdfsMobileUIPlugin, UniverPdfsMobilePrintPlugin], workbench);
