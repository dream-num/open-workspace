import { useEffect, useState } from "react";
import type { ConfigLayer } from "@open-workspace/core/configuration";
import type { EffectiveInterface, InstalledInterfaceMeta } from "@open-workspace/core/interface";
import { useSession } from "@open-workspace/client-core/account";
import type { SetupStepProps } from "@open-workspace/client-core/admin";
import { persistOrgPack } from "@open-workspace/client-core/boot";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { applyPalette, currentPack, installedPackDescriptors } from "@open-workspace/client-core/interface";
import { errorText } from "@open-workspace/client-core/shell";
import { Badge } from "@open-workspace/client-core/ui/Badge";
import { Check, Moon, Palette } from "@open-workspace/client-core/ui/icons";
import { InterfacePackHighlights, InterfacePackPreview } from "./InterfacePreview";
import "./interface.css";

interface AdminInterfaceView {
  effective: EffectiveInterface;
  parts: {
    pack: { value: string; source: ConfigLayer; own: string | null; version: number };
    palette: { value: string; source: ConfigLayer; own: string | null; version: number; locked?: string | null };
  };
  installed: readonly InstalledInterfaceMeta[];
}

/**
 * First-run Setup wizard step for choosing the organization's workspace layout (platformSteps.interface, shown
 * automatically when two or more interface packs are installed). Offers realistic interactive previews with live
 * Light/Dark and palette switching for an immediate first-run "aha moment".
 */
export default function SetupInterface({ done, later }: SetupStepProps) {
  const t = useT();
  const locale = useLocale();
  const workspace = useSession()?.principal?.workspace?.id;
  const [view, setView] = useState<AdminInterfaceView>();
  const [selectedPack, setSelectedPack] = useState("");
  const [selectedPalette, setSelectedPalette] = useState("");
  const [previewDark, setPreviewDark] = useState(() =>
    typeof document !== "undefined" && document.documentElement.dataset.theme === "dark",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const descriptors = installedPackDescriptors();
  const previewOf = (id: string) => descriptors.find((entry) => entry.id === id)?.preview;

  useEffect(() => {
    let live = true;
    callCapability<AdminInterfaceView>("admin.interface.get").then(
      (answer) => {
        if (!live) return;
        setView(answer);
        setSelectedPack(answer.parts.pack.value);
        setSelectedPalette(answer.parts.palette.value);
      },
      (refusal) => { if (live) setError(errorText(refusal)); },
    );
    return () => { live = false; };
  }, []);

  const activePackMeta = view?.installed.find((entry) => entry.id === selectedPack) ?? view?.installed[0];
  const localizedText = (pack: InstalledInterfaceMeta, field: "name" | "description") =>
    pack.translations?.[locale]?.[field] ?? pack[field];

  const choosePack = (pack: InstalledInterfaceMeta) => {
    setSelectedPack(pack.id);
    setError(undefined);
    if (!pack.palettes.some((entry) => entry.id === selectedPalette)) {
      setSelectedPalette(pack.defaultPalette);
    }
  };

  const applyChoice = async () => {
    if (!view || !activePackMeta) return;
    setBusy(true);
    setError(undefined);
    try {
      const validPalette = activePackMeta.palettes.some((entry) => entry.id === selectedPalette)
        ? selectedPalette
        : activePackMeta.defaultPalette;
      const next = await callCapability<AdminInterfaceView>("admin.interface.update", {
        expectedWorkspace: workspace,
        pack: { value: activePackMeta.id, expectedVersion: view.parts.pack.version },
        palette: { value: validPalette, expectedVersion: view.parts.palette.version },
      });
      if (next.parts.pack.value) persistOrgPack(next.parts.pack.value, workspace);
      if (next.effective.pack === currentPack()?.id) {
        applyPalette(next.effective.palette, { locked: Boolean(next.effective.paletteLocked) });
      }
      done();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  const primaryLabel = activePackMeta
    ? t("admin.setup.interface.apply", { pack: localizedText(activePackMeta, "name") })
    : t("admin.save");

  return (
    <div className="setup-step ad-interface-setup">
      <div className="ad-interface-setup-top">
        <span className="setup-scope">{t("admin.setup.interface.scopeBadge")}</span>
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
      </div>

      <h1>{t("admin.setup.interface.title")}</h1>
      <p className="setup-lead">{t("admin.setup.interface.description")}</p>

      {!view && !error && <p className="ad-message" role="status">{t("admin.loading")}</p>}

      {view && (
        <>
          <div className="ad-interface-grid ad-interface-setup-grid" role="radiogroup" aria-label={t("admin.interface.packHeading")}>
            {view.installed.map((pack) => {
              const isSelected = pack.id === selectedPack;
              const isCurrent = pack.id === view.parts.pack.value;
              const cardPalette = isSelected ? selectedPalette : pack.defaultPalette;
              return (
                <button
                  key={pack.id}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  data-testid={`setup-interface-pack-${pack.id}`}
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
                      fallbackUrl={previewOf(pack.id)}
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
                      {isCurrent && <Badge tone="primary">{t("admin.interface.active")}</Badge>}
                    </div>
                    <p className="ad-hint">{localizedText(pack, "description")}</p>
                    <InterfacePackHighlights packId={pack.id}/>
                  </div>
                </button>
              );
            })}
          </div>

          {activePackMeta && activePackMeta.palettes.length > 1 && (
            <div className="ad-interface-setup-palettes">
              <span className="ad-interface-setup-palette-label">{t("admin.interface.paletteHeading")}</span>
              <div className="ad-interface-palettes" role="radiogroup" aria-label={t("admin.interface.paletteHeading")}>
                {activePackMeta.palettes.map((palette) => {
                  const isSelected = palette.id === selectedPalette;
                  return (
                    <button
                      key={palette.id}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      data-testid={`setup-interface-palette-${palette.id}`}
                      className={`ad-interface-palette ${isSelected ? "selected" : ""}`}
                      disabled={busy}
                      onClick={() => setSelectedPalette(palette.id)}
                    >
                      <span className="ad-interface-swatch" style={{ background: previewDark && palette.darkSwatch ? palette.darkSwatch : palette.swatch }} aria-hidden/>
                      <span>{palette.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </>
      )}

      {error && <p className="setup-error" role="alert">{error}</p>}

      <div className="setup-actions">
        {later && (
          <button type="button" className="setup-later" disabled={busy} onClick={later}>
            {t("workspace.setup.later")}
          </button>
        )}
        <button
          type="button"
          className="primary"
          disabled={busy || !activePackMeta}
          onClick={() => void applyChoice()}
          data-testid="setup-interface-continue"
        >
          {busy ? t("admin.setup.interface.saving") : primaryLabel}
        </button>
      </div>
    </div>
  );
}
