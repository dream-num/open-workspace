import { appName, messagesOf, type AppPageProps } from "../apps";
import { translateText, useLocale, useT } from "../i18n";
import { ProductIcon } from "../shell";
import { ProductBar } from "./ProductBar";
import "./home.css";

/**
 * The page of an app that is planned and not built yet (`state: "planned"` in its manifest): the product bar every
 * app has, and what the app will do. Its place in the workspace is made, so that building it changes the page and
 * nothing around it.
 */
export default function PlannedApp({ app }: AppPageProps) {
  const t = useT();
  const locale = useLocale();
  const description = app.description ? translateText(`${messagesOf(app)}.app.${app.id}.description`, app.description, locale) : "";
  return <main className="ph ph-planned">
    <ProductBar app={app}/>
    <section className="ph-planned-body">
      <ProductIcon kind={app.id} size={96}/>
      <h1>{t("workspace.planned.title", { app: appName(app, locale) })}</h1>
      {description && <p>{description}</p>}
      <p className="ph-planned-note">{t("workspace.planned.note")}</p>
    </section>
  </main>;
}
