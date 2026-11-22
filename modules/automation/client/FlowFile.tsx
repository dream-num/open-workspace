import { useSession } from "@open-workspace/client-core/account";
import { appById, type FileViewProps } from "@open-workspace/client-core/apps";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { FlowEditor } from "./Editor";
import "./flows.css";

/** A flow opened from Drive, as a file of kind flow: the same editor, with the way back to the list it came from. */
export default function FlowFile({ file, back }: FileViewProps) {
  const me = useSession()?.principal?.user.id;
  const app = appById("flows")!;
  return <div className="ph fl-shell"><ProductBar app={app}/><FlowEditor id={file.id} back={back} me={me}/></div>;
}
