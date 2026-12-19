import { useState } from "react";
import { useT } from "../i18n";
import { LoadingBar } from "./LoadingBar";

interface PreviewMediaProps {
  kind: "image" | "pdf" | "video" | "audio";
  src: string;
  name: string;
  autoPlay?: boolean;
  onError?: () => void;
}

/** A positioned stage owns the bar. Keep the native viewer mounted while it decodes the attachment. */
export function PreviewMedia({ kind, src, name, autoPlay, onError }: PreviewMediaProps) {
  const t = useT();
  const [settled, setSettled] = useState<string>();
  const ready = () => setSettled(src);
  function failed() {
    ready();
    onError?.();
  }
  return <>
    {settled !== src && <LoadingBar placement="overlay" label={t("workspace.resourceCard.loading")}/>}
    {kind === "image" && <img src={src} alt={name} onLoad={ready} onError={failed}/>}
    {kind === "pdf" && <iframe src={src} title={name} onLoad={ready} onError={failed}/>}
    {kind === "video" && <video src={src} controls playsInline autoPlay={autoPlay} onLoadedMetadata={ready} onError={failed}/>}
    {kind === "audio" && <audio src={src} controls autoPlay={autoPlay} onLoadedMetadata={ready} onError={failed}/>}
  </>;
}
