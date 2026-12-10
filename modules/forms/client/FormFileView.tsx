import type { FileViewProps } from "@open-workspace/client-core/apps";
import { FormWorkspace } from "./FormsApp";

export default function FormFileView({ file, back }: FileViewProps) {
  return <FormWorkspace key={file.id} formId={file.id} backHref={back || "#/forms"} />;
}
