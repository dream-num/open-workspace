import { appById, type FileViewProps } from "@open-workspace/client-core/apps";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { useT } from "@open-workspace/client-core/i18n";
import { SkillEditor } from "./Skills";
import "./copilot.css";

/**
 * A skill opened from Drive (WA6), where it is a file of the kind skill: the same editor as Copilot's Skills tab, with
 * the way back to the list it came from. Shared with the person, it is read and copied; their own, changed and turned on.
 */
export default function SkillFile({ file, back }: FileViewProps) {
  const t = useT();
  const app = appById("copilot")!;
  return <div className="ph cp-page">
    <ProductBar app={app}/>
    <main className="cp-skill-file" aria-label={file.name}>
      <a className="cp-link" href={`#${back}`}>{t("copilot.back")}</a>
      <SkillEditor id={file.id}/>
    </main>
  </div>;
}
