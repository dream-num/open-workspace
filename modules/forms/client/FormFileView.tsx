import type { FileViewProps } from "@open-workspace/client-core/apps";
import { FormWorkspace } from "./FormsApp";

export default function FormFileView({ file, back }: FileViewProps) {
  return <FormWorkspace formId={file.id} backHref={back || "#/forms"} />;
}
