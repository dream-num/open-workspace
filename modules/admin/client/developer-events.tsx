import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { developerCapabilities, type CatalogEvent } from "@open-workspace/core/developer";

export function DeveloperEvents() {
  const t = useT();
  const [events, setEvents] = useState<CatalogEvent[]>();
  const [failure, setFailure] = useState<string>();
  const [opened, setOpened] = useState<string>();
  useEffect(() => {
    let current = true;
    void callCapability<CatalogEvent[]>(developerCapabilities.events.id, {}).then(rows => { if (current) setEvents(rows); })
      .catch(error => { if (current) setFailure(errorText(error)); });
    return () => { current = false; };
  }, []);
  return <section className="ad-section">
    <h2>{t("admin.developer.events")}</h2>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {!events && !failure && <LoadingBar label={t("admin.loading")}/>}
    {events && (events.length ? <div className="ad-developer-scroll">
      <table className="ad-table ad-records ad-developer-catalog" aria-label={t("admin.developer.events")}>
        <thead><tr><th>{t("admin.developer.eventType")}</th><th>{t("admin.developer.availability")}</th></tr></thead>
        <tbody>{events.map(event => <tr key={event.type}>
          <td><details open={opened === event.type}><summary onClick={click => { click.preventDefault(); setOpened(current => current === event.type ? undefined : event.type); }}><code>{event.type}</code></summary>
            {opened === event.type && <div className="ad-developer-details">
              <p>{t("admin.developer.eventVersion", { module: event.module, version: event.version })}</p>
              {event.resource && <p>{t("admin.developer.resource", { resource: event.resource })}</p>}
              <h3>{t("admin.developer.eventSchema")}</h3>
              <pre tabIndex={0} aria-label={t("admin.developer.eventSchema")}>{JSON.stringify(event.data, null, 2)}</pre>
            </div>}
          </details><p className="ad-hint">{event.description}</p></td>
          <td><span className={event.on ? "ad-status" : "ad-status not_loaded"}>{t(event.on ? "admin.developer.state.ready" : "admin.developer.state.not_enabled")}</span></td>
        </tr>)}</tbody>
      </table>
    </div> : <p>{t("admin.developer.noEvents")}</p>)}
  </section>;
}
