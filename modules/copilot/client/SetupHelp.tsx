import { useT } from "@open-workspace/client-core/i18n";
import { Conversation } from "./Conversation";
import { SetupModelConsent } from "./SetupModelConsent";
import { createConversationStore } from "./store";
import "./copilot.css";

/** The same administrator can leave the tab and return from Admin while their run continues. */
let current: { scope: string; store: ReturnType<typeof createConversationStore> } | undefined;
function storeFor(scope: string) {
  if (current?.scope !== scope) current = { scope, store: createConversationStore("setup") };
  return current.store;
}

export default function SetupHelp() {
  const t = useT();
  return <section className="setup-step cp-setup-help">
    <h1>{t("copilot.admin.copilot.setup.name")}</h1>
    <SetupModelConsent>{scope => <Conversation setupStore={storeFor(scope)}/>}</SetupModelConsent>
  </section>;
}
