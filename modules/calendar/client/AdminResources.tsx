import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Building, Monitor, Plus, Trash2 } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { calendarApi, type BuildingView, type ResourceKind, type ResourceView } from "./api";
import "./calendar.css";

/*
 * Admin › Apps › Calendar resources (BP34; CAL-BP-001):
 * Manage organization buildings, conference rooms and bookable equipment.
 */
export default function AdminResources() {
  const t = useT();
  const [buildings, setBuildings] = useState<BuildingView[]>([]);
  const [resources, setResources] = useState<ResourceView[]>();
  const [problem, setProblem] = useState<string>();
  const [notice, setNotice] = useState<string>();

  // Building form state
  const [buildingName, setBuildingName] = useState("");
  const [buildingFloors, setBuildingFloors] = useState("");
  const [buildingAddress, setBuildingAddress] = useState("");

  // Resource form state
  const [resKind, setResKind] = useState<ResourceKind>("room");
  const [resName, setResName] = useState("");
  const [resBuilding, setResBuilding] = useState("");
  const [resFloor, setResFloor] = useState("");
  const [resCapacity, setResCapacity] = useState("8");
  const [resFeatures, setResFeatures] = useState("");

  const load = useCallback(async () => {
    try {
      const [b, r] = await Promise.all([calendarApi.buildings(), calendarApi.resources({ includeInactive: true })]);
      setBuildings(b);
      setResources(r);
      setProblem(undefined);
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const addBuilding = async (e: FormEvent) => {
    e.preventDefault();
    setProblem(undefined);
    setNotice(undefined);
    try {
      const floors = buildingFloors.split(",").map((f) => f.trim()).filter(Boolean);
      await calendarApi.createBuilding({
        name: buildingName.trim(),
        ...(floors.length ? { floors } : {}),
        ...(buildingAddress.trim() ? { address: buildingAddress.trim() } : {}),
      });
      setBuildingName("");
      setBuildingFloors("");
      setBuildingAddress("");
      setNotice(t("calendar.admin.buildingCreated"));
      await load();
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    }
  };

  const removeBuilding = async (id: string) => {
    setProblem(undefined);
    try {
      await calendarApi.deleteBuilding(id);
      setNotice(t("calendar.admin.buildingDeleted"));
      await load();
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    }
  };

  const addResource = async (e: FormEvent) => {
    e.preventDefault();
    setProblem(undefined);
    setNotice(undefined);
    try {
      const features = resFeatures.split(",").map((f) => f.trim()).filter(Boolean);
      const cap = resKind === "room" && resCapacity.trim() ? Number(resCapacity) : undefined;
      await calendarApi.createResource({
        kind: resKind,
        name: resName.trim(),
        ...(resBuilding ? { buildingId: resBuilding } : {}),
        ...(resFloor.trim() ? { floor: resFloor.trim() } : {}),
        ...(cap && Number.isFinite(cap) && cap > 0 ? { capacity: cap } : {}),
        ...(features.length ? { features } : {}),
      });
      setResName("");
      setResFloor("");
      setResFeatures("");
      setNotice(t("calendar.admin.resourceCreated"));
      await load();
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    }
  };

  const toggleActive = async (item: ResourceView) => {
    setProblem(undefined);
    try {
      await calendarApi.updateResource({ id: item.id, expectedVersion: item.version, active: !item.active });
      await load();
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    }
  };

  const removeResource = async (id: string) => {
    setProblem(undefined);
    try {
      await calendarApi.deleteResource(id);
      setNotice(t("calendar.admin.resourceDeleted"));
      await load();
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    }
  };

  return <section className="cal-admin-page" aria-label={t("calendar.admin.resourcesTitle")}>
    <header className="cal-admin-header">
      <h1>{t("calendar.admin.resourcesTitle")}</h1>
      <p className="cal-muted">{t("calendar.admin.resourcesSubtitle")}</p>
    </header>
    {!resources && !problem && <LoadingBar/>}
    {problem && <p className="cal-problem" role="alert">{problem}</p>}
    {notice && <p className="cal-admin-notice" role="status">{notice}</p>}

    <div className="cal-admin-grid">
      <section className="cal-admin-card" aria-label={t("calendar.admin.buildings")}>
        <h2><Building size={20} aria-hidden/> {t("calendar.admin.buildings")}</h2>
        <form className="cal-admin-form" onSubmit={(e) => void addBuilding(e)}>
          <label>
            <span>{t("calendar.admin.buildingName")}</span>
            <input value={buildingName} required onChange={(e) => setBuildingName(e.target.value)} placeholder={t("calendar.admin.buildingNamePlaceholder")}/>
          </label>
          <label>
            <span>{t("calendar.admin.floors")}</span>
            <input value={buildingFloors} onChange={(e) => setBuildingFloors(e.target.value)} placeholder={t("calendar.admin.floorsPlaceholder")}/>
          </label>
          <label>
            <span>{t("calendar.admin.address")}</span>
            <input value={buildingAddress} onChange={(e) => setBuildingAddress(e.target.value)} placeholder={t("calendar.admin.addressPlaceholder")}/>
          </label>
          <button type="submit" className="cal-filled" disabled={!buildingName.trim()}><Plus size={16} aria-hidden/> {t("calendar.admin.addBuilding")}</button>
        </form>
        {!resources ? null : buildings.length === 0 ? <p className="cal-muted">{t("calendar.admin.noBuildings")}</p> : (
          <ul className="cal-admin-list" aria-label={t("calendar.admin.buildings")}>
            {buildings.map((b) => <li key={b.id} className="cal-admin-item">
              <div className="cal-admin-item-info">
                <strong>{b.name}</strong>
                <span className="cal-muted">
                  {[b.floors.length ? t("calendar.admin.floorList", { floors: b.floors.join(", ") }) : "", b.address ?? ""].filter(Boolean).join(" · ")}
                </span>
              </div>
              <button type="button" className="cal-round small" aria-label={t("calendar.admin.deleteBuildingNamed", { name: b.name })} onClick={() => void removeBuilding(b.id)}><Trash2 size={16}/></button>
            </li>)}
          </ul>
        )}
      </section>

      <section className="cal-admin-card" aria-label={t("calendar.admin.roomsAndEquipment")}>
        <h2><Monitor size={20} aria-hidden/> {t("calendar.admin.roomsAndEquipment")}</h2>
        <form className="cal-admin-form" onSubmit={(e) => void addResource(e)}>
          <div className="cal-admin-row">
            <label>
              <span>{t("calendar.admin.resourceKind")}</span>
              <SelectControl value={resKind} onChange={(e) => setResKind(e.target.value as ResourceKind)}>
                <option value="room">{t("calendar.resource.kind.room")}</option>
                <option value="equipment">{t("calendar.resource.kind.equipment")}</option>
              </SelectControl>
            </label>
            <label>
              <span>{t("calendar.admin.resourceName")}</span>
              <input value={resName} required onChange={(e) => setResName(e.target.value)} placeholder={t("calendar.admin.resourceNamePlaceholder")}/>
            </label>
          </div>
          <div className="cal-admin-row">
            <label>
              <span>{t("calendar.admin.building")}</span>
              <SelectControl value={resBuilding} onChange={(e) => setResBuilding(e.target.value)}>
                <option value="">{t("calendar.admin.noBuildingOption")}</option>
                {buildings.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </SelectControl>
            </label>
            <label>
              <span>{t("calendar.admin.floor")}</span>
              <input value={resFloor} onChange={(e) => setResFloor(e.target.value)} placeholder={t("calendar.admin.floorPlaceholder")}/>
            </label>
            {resKind === "room" && <label>
              <span>{t("calendar.admin.capacity")}</span>
              <input type="number" min={1} max={10000} value={resCapacity} onChange={(e) => setResCapacity(e.target.value)}/>
            </label>}
          </div>
          <label>
            <span>{t("calendar.admin.features")}</span>
            <input value={resFeatures} onChange={(e) => setResFeatures(e.target.value)} placeholder={t("calendar.admin.featuresPlaceholder")}/>
          </label>
          <button type="submit" className="cal-filled" disabled={!resName.trim()}><Plus size={16} aria-hidden/> {t("calendar.admin.addResource")}</button>
        </form>
        {!resources ? null : resources.length === 0 ? <p className="cal-muted">{t("calendar.admin.noResources")}</p> : (
          <ul className="cal-admin-list" aria-label={t("calendar.admin.roomsAndEquipment")}>
            {resources.map((r) => <li key={r.id} className="cal-admin-item">
              <div className="cal-admin-item-info">
                <div className="cal-admin-item-title">
                  <strong>{r.name}</strong>
                  <span className="cal-pill">{t(`calendar.resource.kind.${r.kind}`)}</span>
                  {!r.active && <span className="cal-pill cal-pill-muted">{t("calendar.admin.inactive")}</span>}
                </div>
                <span className="cal-muted">
                  {[
                    r.buildingName,
                    r.floor,
                    r.capacity !== undefined ? t("calendar.resource.capacity", { count: r.capacity }) : "",
                    r.features.join(", "),
                  ].filter(Boolean).join(" · ")}
                </span>
              </div>
              <div className="cal-admin-item-actions">
                <button type="button" className="cal-text-button" onClick={() => void toggleActive(r)}>
                  {r.active ? t("calendar.admin.deactivate") : t("calendar.admin.activate")}
                </button>
                <button type="button" className="cal-round small" aria-label={t("calendar.admin.deleteResourceNamed", { name: r.name })} onClick={() => void removeResource(r.id)}><Trash2 size={16}/></button>
              </div>
            </li>)}
          </ul>
        )}
      </section>
    </div>
  </section>;
}
