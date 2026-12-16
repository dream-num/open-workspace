import { useState } from "react";
import { dataConnectionKinds, isSqlService, type DataConnectionConfig, type DataConnectionKind } from "@open-workspace/automation-contracts/data-sync";
import { useT } from "@open-workspace/client-core/i18n";
import { SelectControl } from "@open-workspace/client-core/ui/Select";

/** Both creation dialogs describe the same endpoints. Switching provider clears credentials and provider-specific fields. */
export function useDataTarget(personal: boolean, write = false, sqlOnly = false) {
  const t = useT();
  const [kind, setKind] = useState<DataConnectionKind>(sqlOnly ? "postgres" : personal ? "http" : "sqlite");
  const [values, setValues] = useState<Record<string, string>>({});
  const get = (key: string) => values[key]?.trim() ?? "";
  const secret = get("secret");
  const native = kind === "postgres" || kind === "mysql";
  const cloud = kind === "databricks" || kind === "snowflake";
  const service = isSqlService(kind);
  const defaults: Record<string, string> = {
    port: kind === "mysql" ? "3306" : "5432", authHeader: "X-API-Key",
  };
  const field = (key: string, label: string, type = "text", placeholder?: string) =>
    <label className="fl-conn-field">{label}
      <input type={type} value={values[key] ?? defaults[key] ?? ""} placeholder={placeholder} autoComplete="off"
        min={type === "number" ? 1 : undefined} max={type === "number" ? 65535 : undefined}
        onChange={e => setValues({ ...values, [key]: e.target.value })}/>
    </label>;
  const port = Number(get("port") || defaults.port);
  const auth = (values.authKind ?? "none") as NonNullable<DataConnectionConfig["authKind"]>;
  const config: DataConnectionConfig = {};
  let address = get("address");
  if (kind === "sqlite") config.sqlitePath = address;
  else if (native) {
    address = get("host") + ":" + port + "/" + get("database");
    Object.assign(config, { host: get("host"), database: get("database"), port, ssl: kind === "mysql" || values.tls === "yes" });
  } else if (kind === "http") {
    config.authKind = auth;
    if (auth === "header") config.headerName = get("authHeader") || defaults.authHeader;
    if (auth === "basic") config.username = get("username");
  }
  for (const key of ["database", "warehouse", "schema", "user"] as const) {
    if (get(key)) config[key] = get(key);
  }
  const valid = Boolean(address && (kind !== "http" || auth === "none" || (secret && (auth !== "basic" || config.username)))
    && (!native || (config.host && config.database && port >= 1 && port <= 65535 && Number.isInteger(port)))
    && (!(service || kind === "mysql") || ((secret || kind === "clickhouse") && (cloud ? config.warehouse : config.user))));
  const credentialLabel = cloud || kind === "http" && auth === "bearer" ? "flows.hub.token"
    : kind === "http" && auth === "header" ? "flows.hub.key"
    : kind === "clickhouse" || kind === "postgres" ? "flows.hub.optionalPassword" : "flows.hub.password";
  const picker = <label className="fl-conn-field">{t("flows.datasync.kindLabel")}
    <SelectControl value={kind} onChange={event => { setValues({}); setKind(event.target.value as DataConnectionKind); }}>
      {dataConnectionKinds.filter(value => (!sqlOnly || value !== "http") && (!personal || value !== "sqlite") && (!write || !isSqlService(value))).map(value =>
        <option key={value} value={value}>{t(`flows.datasync.kind.${value}`)}</option>)}
    </SelectControl>
  </label>;
  const fields = <>
    {kind === "sqlite" ? field("address", t("flows.datasync.sqlitePath"), "text", t("flows.datasync.placeholder.sqlitePath"))
      : native ? <div className="fl-conn-fields">
        {field("host", t("flows.datasync.pgHost"))}
        {field("port", t("flows.datasync.pgPort"), "number")}
      </div> : field("address", t("flows.datasync.baseUrl"), "url", t("flows.datasync.placeholder.baseUrl"))}
    {service && <p className="fl-conn-hint">{t(`flows.hub.hint.${kind}`)}</p>}
    {(native || service) && <div className="fl-conn-fields">
      {kind !== "oracle" && field("database", t(kind === "databricks" ? "flows.hub.catalog" : "flows.datasync.pgDatabase"))}
      {cloud ? <>
        {field("schema", t("flows.hub.schema"))}
        {field("warehouse", t(kind === "databricks" ? "flows.hub.warehouseId" : "flows.hub.warehouse"))}
      </> : field("user", t("flows.datasync.pgUser"))}
    </div>}
    {kind === "mysql" && <p className="fl-conn-hint">{t("flows.hub.mysqlTls")}</p>}
    {kind === "postgres" && <label className="fl-conn-check">
      <input type="checkbox" checked={values.tls === "yes"} onChange={e => setValues({ ...values, tls: e.target.checked ? "yes" : "no" })}/>
      {t("flows.hub.tls")}
    </label>}
    {kind === "http" && <div className="fl-conn-fields">
      <label className="fl-conn-field">{t("flows.datasync.authScheme")}
        <SelectControl value={auth} onChange={event => setValues({ ...values, authKind: event.target.value, secret: "" })}>
          {["none", "bearer", "basic", "header"].map(value => <option key={value} value={value}>{t(`flows.hub.auth.${value}`)}</option>)}
        </SelectControl>
      </label>
      {auth === "header" && field("authHeader", t("flows.datasync.authHeader"))}
      {auth === "basic" && field("username", t("flows.datasync.pgUser"))}
    </div>}
    {kind !== "sqlite" && (kind !== "http" || auth !== "none") && field("secret", t(credentialLabel), "password")}
  </>;
  return { fields, picker, valid, kind, readOnly: service, target: { kind, address, config, ...(secret ? { secret } : {}) } };
}
