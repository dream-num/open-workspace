import React, { lazy, Suspense, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { loadLocale } from "@open-workspace/client-core/i18n";
import "../../interfaces/google/tokens.css";

const VoiceInput = lazy(() => import("@open-workspace/client-core/voice"));
function Composer() {
  const editor = useRef<HTMLTextAreaElement>(null);
  const [value, setValue] = useState("");
  const [messages, setMessages] = useState<string[]>([]);
  return <>
    <label>Message<textarea ref={editor} value={value} onChange={event => setValue(event.target.value)} /></label>
    <Suspense><VoiceInput use="modelsfixture.voice" editor={editor} onText={(text, ending) => {
      if (ending === "review") setValue(text);
      else { setMessages(previous => [...previous, text]); setValue(""); }
    }} /></Suspense>
    <ul aria-label="Sent messages">{messages.map((message, index) => <li key={index}>{message}</li>)}</ul>
  </>;
}
await loadLocale();
createRoot(document.getElementById("root")!).render(<Composer />);
