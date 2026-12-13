import { useCallback, useEffect, useState } from "react";
import type { ConfigLayer } from "@open-workspace/core/configuration";
import type { EffectiveInterface, InstalledInterfaceMeta } from "@open-workspace/core/interface";
import { useSession } from "@open-workspace/client-core/account";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { persistOrgPack } from "@open-workspace/client-core/boot";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { applyPalette, installedPackDescriptors } from "@open-workspace/client-core/interface";
import { errorText } from "@open-workspace/client-core/shell";
import { Badge } from "@open-workspace/client-core/ui/Badge";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Dialog } from "@open-workspace/client-core/ui/Dialog";
import { Check, Moon, Palette } from "@open-workspace/client-core/ui/icons";
import { Switch } from "@open-workspace/client-core/ui/Switch";
import { InterfacePackHighlights, InterfacePackPreview } from "./InterfacePreview";
import "./interface.css";

interface PartState {
  value: string;
  source: ConfigLayer;
  own: string | null;
  version: number;
  locked?: string | null;
}

interface AdminInterfaceView {
  effective: EffectiveInterface;
  parts: { pack: PartState; palette: PartState };
  installed: readonly InstalledInterfaceMeta[];
}

const sources: Partial<Record<ConfigLayer, string>> = {
  default: "admin.source.default",
  file: "admin.source.file",
  environment: "admin.source.environment",
  installation: "admin.source.default",
  organization: "admin.source.organization",
};

export default function InterfacePage(_props: AdminPageProps) {
  const t = useT();
  const locale = useLocale();
  const workspace = useSession()?.principal?.workspace?.id;
  const [view, setView] = useState<AdminInterfaceView>();
  const [selectedPack, setSelectedPack] = useState("");
  const [selectedPalette, setSelectedPalette] = useState("");
  const [paletteLocked, setPaletteLocked] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [previewDark, setPreviewDark] = useState(() =>
    typeof document !== "undefined" && document.documentElement.dataset.theme === "dark",
  );

  const descriptors = installedPackDescriptors();
  const previewOf = (id: string) => descriptors.find((entry) => entry.id === id)?.preview;

  const hydrate = useCallback((answer: AdminInterfaceView) => {
    setView(answer);
    setSelectedPack(answer.parts.pack.value);
    setSelectedPalette(answer.parts.palette.value);
    setPaletteLocked(Boolean(answer.parts.palette.locked));
    setError(undefined);
  }, []);

  const load = useCallback(() => {
    callCapability<AdminInterfaceView>("admin.interface.get").then(
      (answer) => { hydrate(answer); setFailure(undefined); },
      (refusal: unknown) => setFailure(
        refusal instanceof CapabilityRefusal && (refusal.code === "forbidden" || refusal.code === "unauthenticated")
          ? t("admin.notAdministrator")
          : refusal instanceof CapabilityRefusal && refusal.code === "internal"
            ? t("admin.noServer")
            : errorText(refusal),
      ),
    );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrate]);

  useEffect(load, [load]);

  if (failure) return <><h1>{t("admin.interface.title")}</h1><p className="ad-message" role="alert">{failure}</p></>;
  if (!view) return <><h1>{t("admin.interface.title")}</h1><p className="ad-message" role="status">{t("admin.loading")}</p></>;

  const activePackMeta = view.installed.find((entry) => entry.id === selectedPack) ?? view.installed[0];
  const packChanged = selectedPack !== view.parts.pack.value;
  const paletteChanged = selectedPalette !== view.parts.palette.value || paletteLocked !== Boolean(view.parts.palette.locked);
  const dirty = packChanged || paletteChanged;

  const choosePack = (pack: InstalledInterfaceMeta) => {
    setSelectedPack(pack.id);
    setSaved(false);
    setError(undefined);
    if (!pack.palettes.some((entry) => entry.id === selectedPalette)) {
      setSelectedPalette(pack.defaultPalette);
    }
  };

  const commitSave = async () => {
    setConfirmOpen(false);
    setBusy(true);
    setSaved(false);
    setError(undefined);
    try {
      const payload: Record<string, unknown> = { expectedWorkspace: workspace };
      if (packChanged) {
        payload.pack = { value: selectedPack, expectedVersion: view.parts.pack.version };
      }
      if (paletteChanged || packChanged) {
        const validPalette = activePackMeta?.palettes.some((entry) => entry.id === selectedPalette)
          ? selectedPalette
          : (activePackMeta?.defaultPalette ?? "default");
        payload.palette = {
          value: validPalette,
          lock: paletteLocked ? "Organization default palette policy" : null,
          expectedVersion: view.parts.palette.version,
        };
      }
      const next = await callCapability<AdminInterfaceView>("admin.interface.update", payload);
      hydrate(next);
      setSaved(true);
      if (next.parts.pack.value) persistOrgPack(next.parts.pack.value, workspace);
      if (!packChanged) {
        applyPalette(next.effective.palette, { locked: Boolean(next.effective.paletteLocked) });
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  const onSaveClick = () => {
    if (packChanged) setConfirmOpen(true);
    else void commitSave();
  };

  const localizedText = (pack: InstalledInterfaceMeta, field: "name" | "description") =>
    pack.translations?.[locale]?.[field] ?? pack[field];

  return (
    <div className="ad-interface">
      <h1>{t("admin.interface.title")}</h1>
      <p className="ad-lead">{t("admin.interface.lead")}</p>

      <section className="ad-interface-section" aria-labelledby="ad-interface-pack-heading">
        <div className="ad-interface-section-head">
          <div>
            <h2 id="ad-interface-pack-heading">{t("admin.interface.packHeading")}</h2>
            <p className="ad-hint">{t("admin.interface.packHint")}</p>
          </div>
          <div className="ad-interface-head-controls">
            <div className="ad-interface-mode-toggle" role="group" aria-label={t("admin.interface.previewMode")}>
              <button
                type="button"
                className={!previewDark ? "active" : undefined}
                aria-pressed={!previewDark}
                onClick={() => setPreviewDark(false)}
              >
                <Palette size={14}/><span>{t("admin.interface.previewLight")}</span>
              </button>
              <button
                type="button"
                className={previewDark ? "active" : undefined}
                aria-pressed={previewDark}
                onClick={() => setPreviewDark(true)}
              >
                <Moon size={14}/><span>{t("admin.interface.previewDark")}</span>
              </button>
            </div>
            {sources[view.parts.pack.source] && (
              <span className="ad-source">{t(sources[view.parts.pack.source]!)}</span>
            )}
          </div>
        </div>

        <div className="ad-interface-grid" role="radiogroup" aria-labelledby="ad-interface-pack-heading">
          {view.installed.map((pack) => {
            const isSelected = pack.id === selectedPack;
            const isActive = pack.id === view.parts.pack.value;
            const preview = previewOf(pack.id);
            const cardPalette = isSelected ? selectedPalette : pack.defaultPalette;
            return (
              <button
                key={pack.id}
                type="button"
                role="radio"
                aria-checked={isSelected}
                data-testid={`interface-pack-card-${pack.id}`}
                className={`ad-interface-card ${isSelected ? "selected" : ""}`}
                disabled={busy}
                onClick={() => choosePack(pack)}
              >
                <div className="ad-interface-preview">
                  <InterfacePackPreview
                    packId={pack.id}
                    packName={pack.name}
                    paletteId={cardPalette}
                    dark={previewDark}
                    fallbackUrl={preview}
                  />
                  {isSelected && (
                    <span className="ad-interface-check" aria-hidden>
                      <Check size={14}/>
                    </span>
                  )}
                </div>
                <div className="ad-interface-card-body">
                  <div className="ad-interface-card-head">
                    <strong>{localizedText(pack, "name")}</strong>
                    {isActive && <Badge tone="primary">{t("admin.interface.active")}</Badge>}
                  </div>
                  <p className="ad-hint">{localizedText(pack, "description")}</p>
                  <InterfacePackHighlights packId={pack.id}/>
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {activePackMeta && activePackMeta.palettes.length > 1 && (
        <section className="ad-interface-section" aria-labelledby="ad-interface-palette-heading">
          <div className="ad-interface-section-head">
            <div>
              <h2 id="ad-interface-palette-heading">{t("admin.interface.paletteHeading")}</h2>
              <p className="ad-hint">{t("admin.interface.paletteHint")}</p>
            </div>
          </div>

          <div className="ad-interface-palettes" role="radiogroup" aria-labelledby="ad-interface-palette-heading">
            {activePackMeta.palettes.map((palette) => {
              const isSelected = palette.id === selectedPalette;
              return (
                <button
                  key={palette.id}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  data-testid={`interface-palette-${palette.id}`}
                  className={`ad-interface-palette ${isSelected ? "selected" : ""}`}
                  disabled={busy}
                  onClick={() => { setSelectedPalette(palette.id); setSaved(false); }}
                >
                  <span className="ad-interface-swatch" style={{ background: palette.swatch }} aria-hidden/>
                  <span>{palette.label}</span>
                </button>
              );
            })}
          </div>

          <div className="ad-interface-lock">
            <Switch
              checked={paletteLocked}
              disabled={busy}
              onCheckedChange={(next) => { setPaletteLocked(next); setSaved(false); }}
              label={t("admin.interface.lockPalette")}
              data-testid="interface-palette-lock"
            />
            <p className="ad-hint">{t("admin.interface.lockPaletteHint")}</p>
          </div>
        </section>
      )}

      {error && <p className="ad-error" role="alert">{error}</p>}
      {saved && (
        <div className="ad-interface-saved" role="status">
          <span>{t("admin.interface.saved")}</span>
          {view.parts.pack.value !== descriptors.find((entry) => entry.id === view.effective.pack)?.id || saved ? (
            <Button variant="outlined" size="sm" onClick={() => location.reload()}>{t("admin.interface.reloadNow")}</Button>
          ) : null}
        </div>
      )}

      <div className="ad-actions ad-interface-actions">
        {dirty && (
          <Button variant="text" disabled={busy} onClick={() => { hydrate(view); setSaved(false); }}>
            {t("admin.brand.discard")}
          </Button>
        )}
        <Button variant="filled" disabled={busy || !dirty} onClick={onSaveClick} data-testid="interface-save">
          {t("admin.save")}
        </Button>
      </div>

      <Dialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={t("admin.interface.confirmTitle")}
        description={t("admin.interface.confirmBody", { pack: activePackMeta ? localizedText(activePackMeta, "name") : selectedPack })}
        closeLabel={t("admin.cancel")}
        actions={(
          <>
            <Button variant="text" onClick={() => setConfirmOpen(false)}>{t("admin.cancel")}</Button>
            <Button variant="filled" onClick={() => void commitSave()} data-testid="interface-confirm-save">
              {t("admin.interface.confirmApply")}
            </Button>
          </>
        )}
      >
        <p className="ad-hint">{t("admin.interface.confirmReloadNote")}</p>
      </Dialog>
    </div>
  );
}
