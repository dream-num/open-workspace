import { useCallback, useEffect, useRef, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { Globe, RefreshCw, ShieldCheck } from "@open-workspace/client-core/ui/icons";
import {
  evaluateNetworkCheck,
  gatherBrowserIce,
  type NetworkCheckReport,
  type NetworkCheckServerResponse,
} from "./call/network-check";

export interface LobbyNetworkCheckProps {
  relayOnly: boolean;
  onRelayOnlyChange(next: boolean): void;
}

/**
 * In-page network check for the Meet lobby (BP43; TRN-002).
 * Fetches bounded short-lived per-device ICE credentials from `rtc.network.check`, gathers browser ICE candidates
 * without requesting camera/microphone capture, and offers a relay-only mode toggle for 443-only corporate networks.
 */
export function LobbyNetworkCheck({ relayOnly, onRelayOnlyChange }: LobbyNetworkCheckProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [report, setReport] = useState<NetworkCheckReport>();
  const requestSeq = useRef(0);
  const abortRef = useRef<AbortController | undefined>(undefined);

  useEffect(() => () => {
    requestSeq.current += 1;
    abortRef.current?.abort();
  }, []);

  const runCheck = useCallback(async (forceRelay: boolean) => {
    const seq = ++requestSeq.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const server = await callCapability<NetworkCheckServerResponse>("rtc.network.check", {
        policy: forceRelay ? "relay" : "all",
      });
      if (seq !== requestSeq.current) return;
      const browser = await gatherBrowserIce(server.iceServers, {
        iceTransportPolicy: server.iceTransportPolicy,
        timeoutMs: 1800,
        signal: controller.signal,
      });
      if (seq !== requestSeq.current) return;
      const evaluated = evaluateNetworkCheck(server, browser);
      setReport(evaluated);
      if (!evaluated.canForceRelay && forceRelay) onRelayOnlyChange(false);
    } catch (reason) {
      if (seq !== requestSeq.current) return;
      setError(errorText(reason));
    } finally {
      if (seq === requestSeq.current) setBusy(false);
    }
  }, [onRelayOnlyChange]);

  const toggleOpen = () => {
    const next = !open;
    setOpen(next);
    if (!next) {
      requestSeq.current += 1;
      abortRef.current?.abort();
      setBusy(false);
    } else if (!report && !busy) {
      void runCheck(relayOnly);
    }
  };

  return <div className="mg-net">
    <button
      type="button"
      className="mg-net-trigger"
      data-testid="meet-network-check-button"
      aria-expanded={open}
      onClick={toggleOpen}
    >
      <Globe size={18}/>
      <span>{t("meet.network.checkButton")}</span>
    </button>

    {open && <section
      className="mg-net-panel"
      role="region"
      aria-label={t("meet.network.title")}
      data-testid="meet-network-check-panel"
    >
      <div className="mg-net-head">
        <h2><ShieldCheck size={18}/>{t("meet.network.title")}</h2>
        <button
          type="button"
          className="mg-net-rerun"
          data-testid="meet-network-check-rerun"
          disabled={busy}
          onClick={() => void runCheck(relayOnly)}
        >
          <RefreshCw size={16}/>
          <span>{busy ? t("meet.network.running") : t("meet.network.rerun")}</span>
        </button>
      </div>

      {busy && !report && <p className="mg-net-status" role="status">{t("meet.network.running")}</p>}
      {error && <p className="mg-net-error" role="alert">{error}</p>}

      {report && <>
        <ul className="mg-net-list">
          {report.items.map((item) => <li key={item.id} className="mg-net-item" data-testid={`meet-network-item-${item.id}`}>
            <div className="mg-net-item-row">
              <strong>{t(`meet.network.item.${item.id}`)}</strong>
              <span className={`mg-net-badge mg-net-${item.state}`}>{t(`meet.network.state.${item.state}`)}</span>
            </div>
            <p className="mg-net-detail">{item.detail ?? t(`meet.network.code.${item.code}`)}</p>
          </li>)}
        </ul>

        <p className="mg-net-meta" data-testid="meet-network-candidates">
          {t("meet.network.candidates", {
            host: report.browser.summary.host,
            srflx: report.browser.summary.srflx,
            relay: report.browser.summary.relay,
            durationMs: report.browser.durationMs,
          })}
        </p>

        <label
          className="mg-net-relay-toggle"
          title={report.canForceRelay ? undefined : t("meet.network.relayOnlyDisabled")}
        >
          <input
            type="checkbox"
            data-testid="meet-relay-only-toggle"
            checked={relayOnly && report.canForceRelay}
            disabled={busy || !report.canForceRelay}
            onChange={(event) => {
              const checked = event.target.checked;
              onRelayOnlyChange(checked);
              void runCheck(checked);
            }}
          />
          <span>{t("meet.network.relayOnlyLabel")}</span>
        </label>
        {!report.canForceRelay && <p className="mg-net-hint">{t("meet.network.relayOnlyDisabled")}</p>}
      </>}
    </section>}
  </div>;
}
